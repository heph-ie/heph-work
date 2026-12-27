import { readFileSync } from "node:fs"
import type { IncomingMessage } from "node:http"
import path from "node:path"
import { fileURLToPath, pathToFileURL } from "node:url"
import { extractMentions } from "@core/channel-bus"
import type { HostContext, HttpRouteResponse } from "@heph/kernel"
import type { Component, Context } from "cordis"
import { z } from "zod"
import { DEFAULT_DSH_CATALOG_SOURCES } from "./capabilities/catalog.js"
import {
  type DshSessionsConfig,
  DshSessionsService,
} from "./host-sessions-shim.js"
import { createDshWebServerShim } from "./host-webserver-shim.js"

export {
  inspectDshCatalogEntry as inspectCatalogEntry,
  inspectDshManifest as inspectManifest,
} from "./capabilities/inspect.js"

import { actionCards } from "./host/action-cards-shim.js"
import { commandsShim } from "./host/commands-shim.js"
import { registerDshEsmPeerHook } from "./host/esm-peer-hook.js"
import { readonlyLoader } from "./host/loader-readonly.js"
import { DshMcpManager } from "./host/mcp-shim.js"
import { createHomePaths } from "./host/peers/dsh-home-paths.js"
import { DshSettings } from "./host/settings-shim.js"
import { DshSkills } from "./host/skills-shim.js"
import { DshTools } from "./host/tools-shim.js"
import { loadDshPluginManifest, pluginFile } from "./manifest-loader.js"

declare module "cordis" {
  interface Context {
    homePaths: ReturnType<typeof createHomePaths>
    "@deepseek-ai/dsh-home-paths": ReturnType<typeof createHomePaths>
  }
}

export function defaultCatalogSources() {
  return DEFAULT_DSH_CATALOG_SOURCES
}
export function registerRuntimeHooks() {
  registerDshEsmPeerHook()
}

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
  const prefix = `/api/client-plugins/${encodeURIComponent(pluginId)}/`
  ctx.http.register({
    method: "GET",
    match: "prefix",
    path: prefix,
    handler: (req: IncomingMessage) => {
      const url = new URL(req.url ?? "/", "http://localhost")
      let resolved: string | undefined
      try {
        resolved = pluginFile(
          pluginDir,
          decodeURIComponent(url.pathname.slice(prefix.length)),
        )
      } catch {
        return { status: 404, body: "not found" }
      }
      if (!resolved) {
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
    return (
      typeof raw.dsh === "object" && raw.dsh !== null && !Array.isArray(raw.dsh)
    )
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
        const homePaths = createHomePaths(
          pluginId,
          (ctx as HostContext).homeDir,
        )
        return await apply(
          ctx.extend({
            commands: commandsShim(ctx, pluginId),
            dshPluginId: pluginId,
            homePaths,
            "@deepseek-ai/dsh-home-paths": homePaths,
          }),
          config,
        )
      } catch (error) {
        ;(ctx as HostContext).reportPluginError?.(pluginId, error)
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
  const promptSchema = z.object({
    sessionId: z.string().trim().min(1),
    blocks: z
      .array(
        z.object({
          type: z.literal("text"),
          text: z.string().refine((text) => text.trim().length > 0),
        }),
      )
      .min(1),
    mode: z.enum(["queue", "steer"]).default("queue"),
    trustedUserGesture: z.boolean().optional(),
  })
  ctx.rpc.register({
    method: "dsh.sessions.prompt",
    handler: async (params) => {
      const failure = (code: string, message: string) => ({
        ok: false,
        error: { code, message },
      })
      const parsed = promptSchema.safeParse(params)
      if (!parsed.success)
        return failure(
          "INVALID_PROMPT",
          "Expected a session and non-empty text blocks",
        )
      const { sessionId, blocks, mode } = parsed.data
      if (mode === "steer")
        return failure("UNSUPPORTED_MODE", "steer mode is not supported")
      try {
        const { store } = ctx as HostContext
        const thread = store.threads.get(sessionId)
        if (!thread) return failure("SESSION_NOT_FOUND", "Unknown session")
        const channel = store.channels.get(thread.channelId)
        if (!channel) return failure("CHANNEL_NOT_FOUND", "Unknown channel")
        const body = blocks.map((block) => block.text).join("\n")
        const writers = new Map<string, boolean>()
        for (const id of channel.memberAgentIds) {
          const agent = store.agents.get(id)
          if (agent && agent.archivedAt === undefined)
            writers.set(agent.name, agent.permissionPolicy !== "readonly")
        }
        const mentions = extractMentions(body, new Set(writers.keys()))
        if (mentions.filter((name) => writers.get(name)).length > 1)
          return failure(
            "UNSAFE_MULTI_WRITER",
            "Cannot prompt multiple writers in one session",
          )
        await ctx.rpc.dispatch("channels.postHumanMessage", {
          threadId: thread.id,
          body,
          mode,
        })
        return { ok: true, value: { accepted: true } }
      } catch (error) {
        return failure(
          "PROMPT_FAILED",
          error instanceof Error ? error.message : String(error),
        )
      }
    },
  })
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

    const homePaths = createHomePaths(undefined, host.homeDir)
    ctx.provide("homePaths", homePaths)
    ctx.provide("@deepseek-ai/dsh-home-paths", homePaths)
    new DshSettings(ctx, host.homeDir ?? process.cwd())
    new DshSkills(ctx)
    new DshTools(ctx)
    new DshMcpManager(ctx)
    ctx.provide("loader", readonlyLoader(host))
    ctx.provide("actionCards", actionCards(ctx))
    createDshWebServerShim(ctx)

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
        if (loaded.hostEntry !== undefined) {
          ctx.effect(() =>
            registerDshEsmPeerHook([loaded.pluginDir], {
              pluginId: loaded.pluginId,
              homeDir: host.homeDir,
            }),
          )
          // Dynamic import stays strictly inside @core/dsh-compat.
          const mod = (await import(
            pathToFileURL(loaded.hostEntry).href
          )) as Record<string, unknown>
          ctx.plugin(
            normalizeDshComponent(mod, loaded.pluginId),
            extractPatchConfig(loaded.patch, loaded.pluginId),
          )
        }
        if (loaded.clientEntry) {
          registerClientFileRoute(ctx, loaded.pluginId, loaded.pluginDir)
          clientSpecs.push({
            id: loaded.pluginId,
            scriptUrl: `/api/client-plugins/${encodeURIComponent(loaded.pluginId)}/${loaded.clientEntry.split("/").map(encodeURIComponent).join("/")}`,
            ...(loaded.clientImmediately !== undefined
              ? { immediately: loaded.clientImmediately }
              : {}),
          })
        }
      } catch (error) {
        host.reportPluginError?.(entry.id, error)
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
