import path from "node:path"
import { fileURLToPath } from "node:url"
import type { HephHostContext, PluginStorage } from "@heph/plugin-sdk/host"
import type { InstalledPluginMetadata } from "@heph/plugin-sdk/schema"
import type { PluginRuntimeHealth } from "@heph/protocol"
import type { HephStore } from "@heph/store"
import type { Component, Fiber } from "cordis"
import { Context } from "cordis"
import { GitTransportService } from "./git-transport.js"
import {
  loadPatchTree,
  type PatchHelpers,
  type PluginEntry,
  type ResolvedPluginTree,
} from "./patch-loader.js"
import {
  AgentToolRegistryService,
  ArtifactService,
  ClientPluginRegistryService,
  CommandRegistryService,
  defaultLogger,
  EffectRegistryService,
  GateRegistryService,
  GitCredentialRegistryService,
  HttpRouteRegistryService,
  type Logger,
  McpRegistryService,
  RpcRegistryService,
} from "./seams.js"
import { createPluginStorage } from "./storage.js"
import { PathWriteLock } from "./write-lock.js"

export interface DaemonEndpointInfo {
  readonly daemonUrl: string
  readonly daemonToken: string
  readonly mintCollabToken?: (session: {
    threadId: string
    agentProfileId: string
    isSubagent: boolean
    handleId: string
  }) => string
}

export function initialPluginHealth(): PluginRuntimeHealth {
  return {
    host: "pending",
    client: "absent",
    missingServices: [],
    capabilityGaps: [],
    contributions: [],
  }
}

export interface HostPluginInfo extends InstalledPluginMetadata {
  id: string
  enabled: boolean
  bundled?: boolean
  status: "active" | "disabled" | "error" | "blocked"
  health: PluginRuntimeHealth
  error?: string
  dir?: string
  source?: string
}

export interface HostPluginMeta {
  component?: Component
  error?: string
  bundled?: boolean
  dir?: string
  config?: Record<string, unknown>
}

export interface HostContext extends Context {
  /**
   * Daemon home directory (uploads, profiles overlay, plugin state).
   * Exposed readonly so plugins can derive their own storage roots
   * (e.g. `<homeDir>/attachments`) without touching `process.env`.
   */
  readonly homeDir?: string
  storageFor(pluginId: string): PluginStorage
  /**
   * Local loopback URL and bearer token populated by `startDaemon()` once
   * the HTTP server binds, before plugin fibers start. Read lazily by
   * plugins that spawn stdio MCP bridges back into this daemon.
   */
  daemonEndpoint?: DaemonEndpointInfo
  /** True only during dispatch of the exact request admitted by the daemon. */
  readonly isAuthenticatedRequest: (request: object) => boolean
  /** Resolved host plugins from the layered patch tree. */
  readonly plugins?: readonly HostPluginInfo[]
  reportPluginHealth(
    pluginId: string,
    update: Partial<PluginRuntimeHealth>,
  ): void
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
  isAuthenticatedRequest?: HostContext["isAuthenticatedRequest"]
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
  resolvePluginMeta?: (id: string) => HostPluginMeta | undefined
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
  Object.defineProperty(ctx, "isAuthenticatedRequest", {
    value: opts.isAuthenticatedRequest ?? (() => false),
  })
  ctx.storageFor = (id) => createPluginStorage(opts.homeDir, id)
  ctx.provide("store", opts.store)
  ctx.provide("locks", new PathWriteLock())
  // Generic `logger` service: plugins — including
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
  new EffectRegistryService(ctx)
  new RpcRegistryService(ctx)
  new CommandRegistryService(ctx)
  new AgentToolRegistryService(ctx)
  new GitCredentialRegistryService(ctx)
  ctx.provide("gitTransport", new GitTransportService(ctx.gitCredentials))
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
  const baseline = new Set(Object.keys(opts.baselinePlugins ?? {}))
  const pluginList: HostPluginInfo[] = Object.entries(tree.plugins).map(
    ([id, entry]) => {
      const enabled = entry.enabled !== false
      const info: HostPluginInfo = {
        id,
        enabled,
        health: initialPluginHealth(),
        status: enabled ? "active" : "disabled",
      }
      if (baseline.has(id)) info.bundled = true
      for (const key of ["dir", "source", "version"] as const) {
        if (typeof entry[key] === "string") info[key] = entry[key]
      }
      return info
    },
  )
  Object.defineProperty(ctx, "plugins", {
    value: Object.freeze(pluginList),
    enumerable: true,
    writable: false,
  })
  function fail(info: HostPluginInfo, error: unknown) {
    if (baseline.has(info.id)) throw error
    info.status = "error"
    info.error = error instanceof Error ? error.message : String(error)
    info.health = { ...info.health, host: "failed", error: info.error }
    logger(`plugin "${info.id}" failed to start`, error)
  }

  const reportedHosts = new Set<string>()
  ctx.reportPluginHealth = (pluginId, update) => {
    const info = pluginList.find((item) => item.id === pluginId)
    if (!info?.enabled || info.status === "error") return
    if (update.host) reportedHosts.add(pluginId)
    info.health = { ...info.health, ...update }
    if (info.health.host === "failed") {
      fail(info, info.health.error ?? "Host failed to start")
    } else {
      info.status = info.health.host === "blocked" ? "blocked" : "active"
    }
  }

  const fibers: Array<{ info: HostPluginInfo; fiber: Fiber }> = []
  for (const info of pluginList) {
    const { id } = info
    try {
      const meta = opts.resolvePluginMeta?.(id)
      if (meta?.bundled) info.bundled = true
      if (meta?.dir) info.dir = meta.dir
      if (!info.enabled) continue
      if (meta?.error !== undefined) throw new Error(meta.error)
      const component = meta?.component ?? opts.resolvePlugin?.(id)
      if (!component) {
        throw new Error(
          `plugin "${id}" is enabled in the patch tree but not resolvable at host startup`,
        )
      }
      const {
        enabled: _enabled,
        dir: _dir,
        source: _source,
        version: _version,
        ...config
      } = { ...tree.plugins[id], ...meta?.config }
      const scope = ctx.extend({
        pluginId: id,
        storage: ctx.storageFor(id),
        reportHealth: (update: Partial<PluginRuntimeHealth>) =>
          ctx.reportPluginHealth(id, update),
      })
      fibers.push({ info, fiber: scope.plugin(component, config) })
    } catch (error) {
      fail(info, error)
    }
  }
  ctx.start = async () => {
    await Promise.all(
      fibers.map(async ({ info, fiber }) => {
        try {
          const result = await fiber.settle()
          if (result.state === "FAILED") throw result.reason
          if (result.state === "DISPOSED")
            throw new Error("Plugin disposed during startup")
          if (result.state === "PENDING") {
            if (baseline.has(info.id))
              throw new Error(`Missing services: ${result.missing.join(", ")}`)
            ctx.reportPluginHealth(info.id, {
              host: "blocked",
              missingServices: result.missing,
              capabilityGaps: result.missing.map((capability) => ({
                side: "host",
                capability,
              })),
            })
          }
        } catch (error) {
          fail(info, error)
        }
      }),
    )
    for (const info of pluginList) {
      if (
        info.enabled &&
        !reportedHosts.has(info.id) &&
        info.health.host === "pending"
      ) {
        info.health.host = "active"
      }
    }
  }
  ctx.dispose = async () => {
    await Promise.all(fibers.map(({ fiber }) => fiber.dispose()))
  }
  return ctx
}

const readOnlyCoreMethods = new Set([
  "workspace.resolveRoot",
  "workspace.list",
  "channel.list",
  "thread.list",
  "thread.listExternalSessions",
  "worktree.listByWorkspace",
  "daemon.info",
  "daemon.health",
  "theme.list",
  "settings.get",
])

/** Forward through the registering fiber without exposing Cordis services. */
export function createSandboxedHostContext(
  scope: HostContext,
  {
    pluginId,
    permissions,
    additionalRpcMethods,
    hasClient,
  }: {
    pluginId: string
    permissions: ReadonlySet<string>
    additionalRpcMethods?: ReadonlySet<string>
    hasClient?: boolean
  },
): HephHostContext {
  const registeredMethods = new Set<string>()
  function check(permission: string) {
    if (!permissions.has(permission)) {
      throw new Error(
        `Permission "${permission}" required by plugin "${pluginId}"`,
      )
    }
  }
  function mcp() {
    check("mcp")
    return scope.mcpRegistry
  }
  function storage() {
    check("storage")
    return scope.storageFor(pluginId)
  }
  return {
    http: {
      register(spec) {
        const kind = spec.kind === "ws" ? "ws" : "http"
        check(kind)
        scope.http.register({ ...spec, kind })
      },
    },
    rpc: {
      register(spec) {
        check("rpc")
        const registration = { ...spec }
        scope.rpc.register(registration)
        registeredMethods.add(registration.method)
      },
      dispatch(method, params) {
        if (method === "thread.importTranscript") {
          check("import")
        } else if (
          !readOnlyCoreMethods.has(method) &&
          !additionalRpcMethods?.has(method) &&
          !registeredMethods.has(method)
        ) {
          throw new Error(
            `RPC method "${method}" is not permitted for plugin "${pluginId}"`,
          )
        }
        return scope.rpc.dispatch(method, params)
      },
    },
    commands: {
      register(spec) {
        check("commands")
        scope.commands.register(spec)
      },
      execute(name, input) {
        check("commands")
        return scope.commands.execute(name, input)
      },
    },
    gitCredentials: {
      register(provider) {
        check("gitCredentials")
        scope.gitCredentials.register(provider)
      },
    },
    // Raw handlers bypass the collaboration permission pipeline. Only the
    // trusted host can inspect other plugins’ registrations.
    agentTools: {
      register(spec) {
        check("agentTools")
        scope.agentTools.register(spec, pluginId)
      },
      list() {
        check("agentTools")
        return scope.agentTools
          .list()
          .filter((tool) => tool.pluginId === pluginId)
      },
      get(name) {
        check("agentTools")
        const tool = scope.agentTools.get(name)
        return tool?.pluginId === pluginId ? tool : undefined
      },
    },
    mcpRegistry: {
      register: (spec) => mcp().register({ ...spec }, pluginId),
      upsert: (spec) =>
        mcp().upsert({ ...spec }, { scoped: true, owner: pluginId }),
      remove: (id) => mcp().remove(id, { scoped: true, owner: pluginId }),
      listAll: () => mcp().listAll(),
      listForWorkspace: (id) => mcp().listForWorkspace(id),
    },
    artifacts: {
      attach(input) {
        check("artifacts")
        return scope.artifacts.attach(input)
      },
      listByThread(id) {
        check("artifacts")
        return scope.artifacts.listByThread(id)
      },
    },
    gates: {
      registerHook(hook) {
        check("gates")
        return scope.gates.registerHook(hook)
      },
    },
    clientPlugins: {
      register(entry) {
        if (!hasClient) check("ui")
        const { id, url, styles, config } = entry
        scope.clientPlugins.register({
          id,
          url,
          styles,
          config,
          permissions: [...permissions],
        })
      },
    },
    locks: {
      isLocked(targetPath) {
        check("locks")
        return scope.locks.isLocked(targetPath)
      },
      withWriteLocks(targetPaths, ownerId, fn) {
        check("locks")
        return scope.locks.withWriteLocks(targetPaths, ownerId, fn)
      },
      withWriteLock(targetPath, ownerId, fn) {
        check("locks")
        return scope.locks.withWriteLock(targetPath, ownerId, fn)
      },
    },
    storage: {
      get dataDir() {
        return storage().dataDir
      },
      resolvePath: (...segments) => storage().resolvePath(...segments),
      readJson: <T>(key: string) => storage().readJson<T>(key),
      writeJson: (key, value) => storage().writeJson(key, value),
      delete: (key) => storage().delete(key),
    },
    logger: (message, error) => scope.logger(message, error),
    reportHealth: (update) => scope.reportPluginHealth(pluginId, update),
  }
}
