import path from "node:path"
import { fileURLToPath } from "node:url"
import type { HephStore } from "@heph/store"
import type { Component, Fiber } from "cordis"
import { Context } from "cordis"
import {
  loadPatchTree,
  type PatchHelpers,
  type PluginEntry,
  type ResolvedPluginTree,
} from "./patch-loader.js"
import {
  ArtifactService,
  ClientPluginRegistryService,
  defaultLogger,
  GateRegistryService,
  HttpRouteRegistryService,
  type Logger,
  McpRegistryService,
  RpcRegistryService,
} from "./seams.js"

export interface DaemonEndpointInfo {
  readonly daemonUrl: string
  readonly daemonToken: string
}

export interface HostContext extends Context {
  /**
   * Daemon home directory (uploads, profiles overlay, plugin state).
   * Exposed readonly so plugins can derive their own storage roots
   * (e.g. `<homeDir>/attachments`) without touching `process.env`.
   */
  readonly homeDir?: string
  /**
   * Local loopback URL and bearer token populated by `startDaemon()` once
   * the HTTP server binds, before plugin fibers start. Read lazily by
   * plugins that spawn stdio MCP bridges back into this daemon.
   */
  daemonEndpoint?: DaemonEndpointInfo
  /** Resolved host plugins from the layered patch tree (DSH-agnostic). */
  readonly plugins?: ReadonlyArray<{ id: string; enabled: boolean }>
  /**
   * cordis 4 rc auto-loads plugin fibers, so there is nothing to start;
   * this documented helper awaits readiness of the fibers applied from
   * the patch tree so plan samples and plugin tests can uniformly
   * `await ctx.start()`.
   */
  start(): Promise<void>
  /** Dispose every plugin fiber applied from the patch tree. */
  dispose(): Promise<void>
}

export interface CreateHostContextOptions {
  store: HephStore
  profile: string
  homeDir: string
  profilesDir?: string
  extraPatches?: string[]
  helpers?: PatchHelpers
  /**
   * Programmatic base plugin layer merged below every patch file; see
   * `LoadPatchTreeOptions.baselinePlugins`.
   */
  baselinePlugins?: Record<string, PluginEntry>
  /** Resolves enabled plugin ids from the patch tree to components. */
  resolvePlugin?: (id: string) => Component | undefined
  logger?: Logger
}

/** Bundled default profiles dir, resolved relative to this module. */
export function defaultProfilesDir(): string {
  return fileURLToPath(new URL("../../../profiles/", import.meta.url))
}

export interface AppliedPluginTree extends ResolvedPluginTree {}

/**
 * Create the host Cordis context: constructs all standard extension
 * seam services on the root context, loads the layered patch tree
 * (bundled profile → user-home overlay → extras) and applies the
 * enabled plugins.
 */
export function createHostContext(opts: CreateHostContextOptions): HostContext {
  const logger = opts.logger ?? defaultLogger
  const ctx = new Context() as HostContext
  Object.defineProperty(ctx, "homeDir", {
    value: opts.homeDir,
    enumerable: true,
    writable: false,
  })
  ctx.provide("store", opts.store)
  // Generic `logger` service (DSH-agnostic): plugins — including
  // third-party host entries — read `ctx.logger` as a base service; a
  // missing provision throws across fibers and can escape as an
  // unhandled rejection. The service is callable (this codebase's
  // `Logger` shape) AND carries `.warn/.error/.info/.debug` methods
  // (the shape third-party host plugins expect).
  const asText = (message: unknown): string => {
    if (message instanceof Error) {
      return `${message.message}\n${message.stack ?? ""}`
    }
    return String(message)
  }
  const loggerService: Logger & {
    warn: Logger
    error: Logger
    info: Logger
    debug: Logger
  } = Object.assign(
    (message: string, error?: unknown) => {
      logger(asText(message), error)
    },
    {
      warn: (message: string, error?: unknown) =>
        logger(asText(message), error),
      error: (message: string, error?: unknown) =>
        logger(asText(message), error),
      info: (message: string, error?: unknown) =>
        logger(asText(message), error),
      debug: (message: string, error?: unknown) =>
        logger(asText(message), error),
    },
  )
  ctx.provide("logger", loggerService)
  new HttpRouteRegistryService(ctx)
  new RpcRegistryService(ctx)
  new McpRegistryService(ctx)
  new ClientPluginRegistryService(ctx)
  new ArtifactService(ctx, opts.store)
  new GateRegistryService(ctx, opts.store, logger)

  const profilesDir = opts.profilesDir ?? defaultProfilesDir()
  const tree = loadPatchTree(
    path.join(profilesDir, `${opts.profile}.cordis.patch.yml`),
    opts.extraPatches ?? [],
    opts.helpers ?? {},
    { homeDir: opts.homeDir, baselinePlugins: opts.baselinePlugins },
  )
  const pluginList = Object.entries(tree.plugins).map(([id, entry]) => ({
    id,
    enabled: entry.enabled !== false,
  }))
  Object.defineProperty(ctx, "plugins", {
    value: Object.freeze(pluginList),
    enumerable: true,
    writable: false,
  })
  const fibers: Array<Fiber> = []
  for (const [id, entry] of Object.entries(tree.plugins)) {
    if (entry.enabled === false) {
      continue
    }
    const component = opts.resolvePlugin?.(id)
    if (!component) {
      throw new Error(
        `plugin "${id}" is enabled in the patch tree but not resolvable at host startup`,
      )
    }
    // Strip the patch control key: `enabled` is tree wiring, never
    // plugin config — leaking it into components would shadow real
    // config surfaces (preset overrides, dsh plugin lists, ...).
    const { enabled: _enabled, ...config } = entry
    fibers.push(ctx.plugin(component, config))
  }
  ctx.start = async () => {
    await Promise.all(fibers.map((fiber) => fiber))
  }
  ctx.dispose = async () => {
    await Promise.all(fibers.map((fiber) => fiber.dispose()))
  }
  return ctx
}
