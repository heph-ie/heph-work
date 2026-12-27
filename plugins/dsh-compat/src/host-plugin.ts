import { existsSync, readFileSync } from "node:fs"
import type { IncomingMessage } from "node:http"
import path from "node:path"
import { fileURLToPath, pathToFileURL } from "node:url"
import type { HostContext, HttpRouteResponse } from "@heph/kernel"
import type { Component, Context } from "cordis"
import { z } from "zod"
import {
  type DshSessionsConfig,
  DshSessionsService,
} from "./host-sessions-shim.js"
import { createDshWebServerShim } from "./host-webserver-shim.js"
import { loadDshPluginManifest } from "./manifest-loader.js"

const CLIENT_CONTENT_TYPES: Record<string, string> = {
  ".js": "text/javascript; charset=utf-8",
  ".mjs": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".svg": "image/svg+xml",
  ".html": "text/html; charset=utf-8",
  ".json": "application/json",
}

/**
 * Serves the plugin's browser module files (BF-4): auth is inherited
 * from the daemon gate; paths are resolved strictly inside the plugin
 * dir. Reachable as `/api/client-plugins/<pluginId>/<file>`.
 */
function registerClientFileRoute(
  ctx: Context,
  pluginId: string,
  pluginDir: string,
): void {
  const prefix = `/api/client-plugins/${pluginId}/`
  ctx.http.register({
    match: "prefix",
    path: prefix,
    handler: (req: IncomingMessage) => {
      const url = new URL(req.url ?? "/", "http://localhost")
      const relative = decodeURIComponent(url.pathname.slice(prefix.length))
      const resolved = path.resolve(pluginDir, relative)
      if (
        !resolved.startsWith(path.resolve(pluginDir) + path.sep) ||
        !existsSync(resolved)
      ) {
        return { status: 404, headers: {}, body: "not found" }
      }
      const type =
        CLIENT_CONTENT_TYPES[path.extname(resolved).toLowerCase()] ??
        "application/octet-stream"
      return {
        status: 200,
        headers: { "content-type": type },
        body: readFileSync(resolved),
      }
    },
  })
}

/**
 * Serves the prebuilt browser bootstrap (`dist/client-runtime.js`, a
 * dependency-free ESM file compiled next to this module).
 */
function registerClientRuntime(ctx: Context): void {
  const bootstrapPath = fileURLToPath(
    new URL("./client-runtime.js", import.meta.url),
  )
  ctx.http.register({
    method: "GET",
    path: "/api/client-plugins/bootstrap.js",
    handler: (): HttpRouteResponse => ({
      status: 200,
      headers: { "content-type": "text/javascript; charset=utf-8" },
      body: readFileSync(bootstrapPath),
    }),
  })
}

/**
 * `@core/dsh-compat` host plugin: provides the DSH host services
 * (`ctx.webServer`, `ctx.sessions`) on the daemon context, bridges them
 * to the kernel route registry and the canonical store, and mounts any
 * configured DSH plugin host entries as child plugin fibers.
 *
 * Everything registered here is fiber-bound: `ctx.provide` and the
 * sessions subscription unwind when this fiber is disposed, and each
 * loaded DSH plugin runs in its own child fiber (cordis resolves its
 * declared `inject` against the provided services and tears the fiber
 * down with the parent). This is the ONLY place `@deepseek-ai/*`-shaped
 * contracts are mounted — the kernel, daemon, and every other package
 * stay DSH-agnostic (boundary red line #1).
 */

export interface DshCompatPluginEntry {
  id: string
  /** Directory holding the installed DSH plugin package. */
  dir: string
}

export interface DshCompatPluginConfig extends DshSessionsConfig {
  dshPlugins?: DshCompatPluginEntry[]
  adoptedPlugins?: DshCompatPluginEntry[]
}

export function canAdoptPlugin(pluginDir: string): boolean {
  try {
    const raw = JSON.parse(
      readFileSync(path.join(pluginDir, "package.json"), "utf8"),
    )
    return typeof raw.dsh === "object" && raw.dsh !== null
  } catch {
    return false
  }
}

/** Reduce a loaded DSH host module to a cordis component. Exported for
 * generic resolver wiring (a DSH plugin may also mount as its own patch
 * tree entry via `resolvePlugin`). */
export function normalizeDshComponent(
  mod: Record<string, unknown>,
  pluginId: string,
): Component {
  const raw = mod.default ?? mod.apply ?? mod
  const inject =
    mod.inject ??
    (typeof raw === "object" && raw !== null
      ? (raw as Record<string, unknown>).inject
      : undefined)
  const apply =
    typeof raw === "function"
      ? (raw as (ctx: Context, config: unknown) => unknown)
      : typeof (raw as { apply?: unknown }).apply === "function"
        ? (
            raw as { apply: (ctx: Context, config: unknown) => unknown }
          ).apply.bind(raw)
        : undefined
  if (apply === undefined) {
    throw new Error(
      `DSH plugin ${pluginId} exposes neither a function export nor { apply }`,
    )
  }
  const component: Component = {
    name: pluginId,
    ...(Array.isArray(inject) && inject.length > 0 ? { inject } : {}),
    // Injected services become available after the parent fiber starts.
    // Report delayed activation failures here and let Cordis unwind the child.
    async apply(ctx: Context, config: unknown) {
      try {
        return await apply(ctx, config)
      } catch (error) {
        ctx.logger(`Failed to activate DSH plugin ${pluginId}`, error)
        throw error
      }
    },
  }
  return component
}

/**
 * DSH bundle patches use the cordis `insert:` form; the entry matching
 * the plugin id carries the plugin config (`dshHomePath` already
 * resolved by the manifest loader). Entries may key by the full id, its
 * last path segment, or their `name` field — the real golden plugin
 * inserts `{ id: 'synapse', name: 'dsh-synapse' }`, so matching `name`
 * is load-bearing. The patch document itself may be the plain
 * `{ insert: [...] }` map OR the list form (`- insert: [...]`), which
 * parses as a top-level YAML array.
 */
export function extractPatchConfig(patch: unknown, pluginId: string): unknown {
  if (patch === null || typeof patch !== "object") return undefined
  const containers: unknown[] = Array.isArray(patch) ? patch : [patch]
  for (const container of containers) {
    if (container === null || typeof container !== "object") continue
    const inserts = (container as { insert?: unknown }).insert
    if (!Array.isArray(inserts)) continue
    for (const insert of inserts) {
      if (insert !== null && typeof insert === "object") {
        const entry = insert as {
          id?: unknown
          name?: unknown
          config?: unknown
        }
        if (
          entry.id === pluginId ||
          entry.id === pluginId.split("/").at(-1) ||
          entry.name === pluginId
        ) {
          return entry.config
        }
      }
    }
  }
  return undefined
}

function registerSessionRpcs(ctx: Context, sessions: DshSessionsService): void {
  ctx.rpc.register({
    method: "dsh.sessions.list",
    handler: async () => sessions.snapshots(),
  })
  ctx.rpc.register({
    method: "dsh.sessions.fork",
    inputSchema: z.object({
      sessionId: z.string().min(1),
      atSeq: z.number().int().min(1),
      increaseTitle: z.boolean().optional(),
    }),
    handler: async (params) => {
      const { sessionId, atSeq, increaseTitle } = params as {
        sessionId: string
        atSeq: number
        increaseTitle?: boolean
      }
      return await sessions.fork({
        sessionId,
        atSeq,
        ...(increaseTitle !== undefined ? { increaseTitle } : {}),
      })
    },
  })
  ctx.rpc.register({
    method: "dsh.sessions.create",
    inputSchema: z.object({
      cwd: z.string().min(1).optional(),
      workspaceId: z.string().min(1).optional(),
    }),
    handler: async (params) => {
      const { cwd, workspaceId } = params as {
        cwd?: string
        workspaceId?: string
      }
      return sessions.create({
        ...(cwd !== undefined ? { cwd } : {}),
        ...(workspaceId !== undefined ? { workspaceId } : {}),
      })
    },
  })
}

export const DshCompatPlugin: Component.Object<DshCompatPluginConfig> = {
  name: "@core/dsh-compat",
  async apply(ctx, config) {
    const host = ctx as HostContext
    const store = host.store

    const webServer = createDshWebServerShim(ctx)
    ctx.provide("webServer", webServer)

    const sessions = new DshSessionsService(ctx, store, config)
    ctx.provide("sessions", sessions)

    registerSessionRpcs(ctx, sessions)

    const clientSpecs: Array<{
      id: string
      scriptUrl: string
      immediately?: boolean
    }> = []

    const seen = new Set<string>()
    for (const entry of [
      ...(config?.dshPlugins ?? []),
      ...(config?.adoptedPlugins ?? []),
    ]) {
      if (seen.has(entry.id)) continue
      seen.add(entry.id)
      try {
        const loaded = loadDshPluginManifest(
          entry.dir,
          host.homeDir ?? process.cwd(),
        )
        if (entry.id !== loaded.pluginId) {
          throw new Error(
            `DSH plugin id mismatch: expected "${entry.id}", manifest says "${loaded.pluginId}"`,
          )
        }
        if (loaded.hostEntry === undefined) {
          throw new Error(`DSH plugin ${loaded.pluginId} has no host entry`)
        }
        // Dynamic import stays strictly inside @core/dsh-compat.
        const mod = (await import(
          pathToFileURL(loaded.hostEntry).href
        )) as Record<string, unknown>
        ctx.plugin(
          normalizeDshComponent(mod, loaded.pluginId),
          extractPatchConfig(loaded.patch, loaded.pluginId),
        )
        if (loaded.clientInject.length > 0) {
          registerClientFileRoute(ctx, loaded.pluginId, loaded.pluginDir)
          clientSpecs.push({
            id: loaded.pluginId,
            scriptUrl: `/api/client-plugins/${loaded.pluginId}/client.js`,
            ...(loaded.clientImmediately !== undefined
              ? { immediately: loaded.clientImmediately }
              : {}),
          })
        }
      } catch (error) {
        ;(
          host as { reportPluginError?: (id: string, error: unknown) => void }
        ).reportPluginError?.(entry.id, error)
        host.logger(
          `Failed to mount DSH plugin ${entry.id} from ${entry.dir}`,
          error,
        )
      }
    }

    if (clientSpecs.length > 0) {
      registerClientRuntime(ctx)
      ctx.clientPlugins.register({
        id: "@core/dsh-compat/client",
        url: "/api/client-plugins/bootstrap.js",
        config: { plugins: clientSpecs },
      })
    }
  },
}

export default DshCompatPlugin
