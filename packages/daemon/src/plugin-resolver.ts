import {
  existsSync,
  readdirSync,
  readFileSync,
  realpathSync,
  statSync,
} from "node:fs"
import path from "node:path"
import { fileURLToPath, pathToFileURL } from "node:url"
import {
  createSandboxedHostContext,
  type HostContext,
  type HostPluginMeta,
  type HttpRequestHandler,
  isPureTheme,
  type PluginEntry,
  readNativeManifest,
  rootContext,
} from "@heph/kernel"
import {
  openVerifiedRegularFile,
  resolveContainedPath,
} from "@heph/node-kit/fs"
import type { HephHostContext, HephHostPlugin } from "@heph/plugin-sdk/host"
import type { HephPluginManifest } from "@heph/plugin-sdk/schema"
import type { Component, Context } from "cordis"
import mime from "mime-types"
import { registerSdkLoaderHook } from "./sdk-loader-hook.js"

export const CORE_PLUGIN_IDS = Object.freeze([
  "@core/worktree",
  "@core/acp-runtime",
  "@core/channel-bus",
])

/** The workspace `plugins/` dir, resolved relative to this build output. */
export function workspacePluginsDir(from: string = import.meta.url): string {
  return fileURLToPath(new URL("../../../plugins/", from))
}

function isComponentLike(value: unknown): value is Component {
  if (typeof value === "function") {
    return true
  }
  return (
    typeof value === "object" &&
    value !== null &&
    typeof (value as { apply?: unknown }).apply === "function"
  )
}

/**
 * Reduce a plugin module namespace to its Cordis component. Preference:
 * `default` export → named exports matching `/Plugin$/` → bare `apply`
 * export. A raw module namespace object is NEVER accepted as a
 * component.
 */
export function resolveExport(
  mod: Record<string, unknown>,
  pluginId: string,
): Component {
  const candidate = mod.default
  if (isComponentLike(candidate)) {
    return candidate
  }
  for (const [name, value] of Object.entries(mod)) {
    if (name.endsWith("Plugin") && isComponentLike(value)) {
      return value
    }
  }
  if (isComponentLike(mod.apply)) {
    return mod.apply as Component
  }
  throw new Error(
    `plugin "${pluginId}" exposes no default export, "*Plugin" export, or apply()`,
  )
}

export interface PluginResolverOptions {
  homeDir: string
  workspaceDir?: string
  dir?: string
}

export function packageDirs(root: string): string[] {
  if (!statSync(root, { throwIfNoEntry: false })?.isDirectory()) return []
  return (
    readdirSync(root, { withFileTypes: true })
      // Managed revisions are private to profiles referencing their exact dir.
      .filter((entry) => !/^\.(?:install|revision)-/.test(entry.name))
      .filter((entry) => entry.isDirectory() || entry.isSymbolicLink())
      .map((entry) => path.resolve(root, entry.name))
  )
}

export function resolvePluginDir(id: string, opts: PluginResolverOptions) {
  if (opts.dir) return path.resolve(opts.dir)
  const basename = path.basename(id)
  if (!basename || basename === "." || basename === "..") return
  const installed = path.join(opts.homeDir, "plugins")
  for (const root of [opts.workspaceDir ?? workspacePluginsDir(), installed]) {
    const direct = path.resolve(root, basename)
    if (statSync(direct, { throwIfNoEntry: false })?.isDirectory())
      return direct
    const match = packageDirs(root).find((dir) => {
      if (root !== installed && !existsSync(path.join(dir, "heph-plugin.json")))
        return false
      try {
        return readNativeManifest(dir).id === id
      } catch {
        return false
      }
    })
    if (match) return match
  }
}

// Resolve symlinks too, including links in intermediate path components.
function pluginFile(root: string, relative: string): string | undefined {
  try {
    const file = resolveContainedPath(
      root,
      relative,
      "workspace_existing_target",
    )
    if (statSync(file).isFile()) return file
  } catch {
    return undefined
  }
}

export function resolveNativeClientEntry(
  pluginDir: string,
  manifest = readNativeManifest(pluginDir),
): { clientFile: string } | undefined {
  if (!manifest.client) return
  const clientFile = pluginFile(realpathSync(pluginDir), manifest.client)
  if (!clientFile) throw new Error(`Invalid client entry ${manifest.client}`)
  return { clientFile }
}

const clientExtensions = new Set([
  ".js",
  ".mjs",
  ".css",
  ".json",
  ".svg",
  ".wasm",
  ".png",
])

function clientType(file: string) {
  const type =
    clientExtensions.has(path.extname(file).toLowerCase()) && mime.lookup(file)
  if (!type) return "application/octet-stream"
  return type.startsWith("text/") ? `${type}; charset=utf-8` : type
}

function withClient(
  id: string,
  root: string,
  clientFile: string,
  { styles, permissions }: HephPluginManifest,
) {
  const prefix = `/api/client-plugins/${encodeURIComponent(id)}/`
  const assetUrl = (file: string) =>
    prefix +
    path.relative(root, file).split(path.sep).map(encodeURIComponent).join("/")
  const url = assetUrl(clientFile)
  const styleUrls = styles?.map((relative) => {
    const file = pluginFile(root, relative)
    if (!file) throw new Error(`Invalid stylesheet entry ${relative}`)
    return assetUrl(file)
  })
  const handler: HttpRequestHandler = async (req) => {
    try {
      const { pathname } = new URL(req.url ?? "/", "http://localhost")
      const relative = decodeURIComponent(pathname.slice(prefix.length))
      const file = pluginFile(root, relative)
      if (file)
        return {
          status: 200,
          headers: {
            "content-type": clientType(file),
            "x-content-type-options": "nosniff",
            ...(path.extname(file).toLowerCase() === ".svg" && {
              "content-security-policy": "sandbox",
            }),
          },
          fileHandle: (
            await openVerifiedRegularFile(root, path.relative(root, file))
          ).file,
        }
    } catch {
      // Malformed escapes and assets removed after lookup are unavailable.
    }
    return { status: 404, body: "not found" }
  }
  return (ctx: Context) => {
    ctx.http.register({
      method: "GET",
      match: "prefix",
      path: prefix,
      handler,
    })
    ctx.clientPlugins.register({ id, url, styles: styleUrls, permissions })
  }
}

// A manifest ID alone cannot grant access to another plugin's persistence.
function persistenceMethods(
  manifest: HephPluginManifest,
  root: string,
  workspaceDir: string,
): ReadonlySet<string> | undefined {
  if (!manifest.permissions?.includes("rpc")) return
  if (!["heph.automations", "heph.todos", "heph.usage"].includes(manifest.id))
    return
  if (
    !existsSync(workspaceDir) ||
    root !==
      path.join(realpathSync(workspaceDir), manifest.id.slice("heph.".length))
  )
    return
  if (manifest.id === "heph.usage") return new Set(["usage.aggregate"])
  const launch = [
    "workspace.list",
    "agent.list",
    "channel.create",
    "thread.create",
    "worktree.create",
    "worktree.remove",
    "thread.delete",
    "channel.delete",
    "channels.postHumanMessage",
    "delivery.list",
    "turn.listByThread",
  ]
  if (manifest.id === "heph.todos")
    return new Set([
      ...launch,
      "todos.store.listNotes",
      "todos.store.addNote",
      "todos.store.list",
      "todos.store.get",
      "todos.store.create",
      "todos.store.update",
      "todos.store.delete",
      "todos.store.findRunningByThread",
    ])
  return new Set([
    ...launch,
    "todos.create",
    "automations.store.list",
    "automations.store.get",
    "automations.store.create",
    "automations.store.update",
    "automations.store.delete",
    "automations.store.listRuns",
    "automations.store.claimScheduledRun",
    "automations.store.createRun",
    "automations.store.updateRun",
    "automations.store.findRunningByThread",
  ])
}

export async function resolvePluginComponent(
  pluginId: string,
  opts: PluginResolverOptions,
): Promise<Component | undefined> {
  const dir = resolvePluginDir(pluginId, opts)
  if (!dir) return
  const root = realpathSync(dir)
  let manifest: HephPluginManifest | undefined
  let declared: string | undefined
  if (
    CORE_PLUGIN_IDS.includes(pluginId) &&
    root ===
      path.join(
        realpathSync(opts.workspaceDir ?? workspacePluginsDir()),
        path.basename(pluginId),
      ) &&
    !existsSync(path.join(root, "heph-plugin.json"))
  ) {
    const pkg = JSON.parse(
      readFileSync(path.join(root, "package.json"), "utf8"),
    )
    const target = pkg.exports?.["."]
    declared =
      typeof target === "string"
        ? target
        : (target?.import ?? target?.default ?? pkg.main)
  } else {
    manifest = readNativeManifest(root)
    if (manifest.id !== pluginId) throw new Error("Plugin manifest id mismatch")
    if (isPureTheme(manifest)) return () => {}
    declared = manifest.host
  }
  let host: Component | undefined
  if (declared) {
    const entry = pluginFile(root, declared)
    if (!entry)
      throw new Error(
        `plugin "${pluginId}" host entry "${declared}" is unavailable — build the plugin or install a published package`,
      )
    registerSdkLoaderHook()
    host = resolveExport(await import(pathToFileURL(entry).href), pluginId)
  }
  if (!manifest) return host
  const client = resolveNativeClientEntry(dir, manifest)
  const registerClient =
    client && withClient(pluginId, root, client.clientFile, manifest)
  const workspaceDir = opts.workspaceDir ?? workspacePluginsDir()
  const permissions = new Set(manifest.permissions ?? [])
  if (
    existsSync(workspaceDir) &&
    path.dirname(root) === realpathSync(workspaceDir)
  )
    permissions.add("agentTools")
  const options = {
    pluginId,
    permissions,
    additionalRpcMethods: persistenceMethods(manifest, root, workspaceDir),
    hasClient: Boolean(client),
  }
  const trustedGitDiff =
    pluginId === "heph.git-diff" &&
    existsSync(workspaceDir) &&
    root === path.join(realpathSync(workspaceDir), "git-diff")
  const plugin = host as HephHostPlugin | undefined
  const apply = async (ctx: Context, config: unknown) => {
    registerClient?.(ctx)
    if (!plugin) return
    const sandbox = createSandboxedHostContext(ctx as HostContext, options)
    if (options.additionalRpcMethods?.has("turn.listByThread")) {
      sandbox.subscribeExecutionChanges = (listener) =>
        ctx.store.events.subscribe((event) => {
          switch (event.type) {
            case "turn.completed":
            case "turn.updated":
              return listener(event.payload.turn.threadId)
            case "gate.raised":
            case "gate.resolved":
              return listener(event.payload.gate.threadId)
            case "delivery.updated":
              return listener(event.payload.delivery.threadId)
          }
        })
    }
    if (trustedGitDiff) {
      sandbox.textGeneration = {
        async generate(input) {
          const runtime = (
            rootContext(ctx) as Context & {
              acp?: { textGeneration?: HephHostContext["textGeneration"] }
            }
          ).acp
          if (!runtime?.textGeneration)
            throw new Error("ACP drafting unavailable")
          return runtime.textGeneration.generate(input)
        },
      }
      sandbox.gitTransport = { run: (...args) => ctx.gitTransport.run(...args) }
    }
    // The SDK has no discovery API. Expose only this optional integration.
    if (options.additionalRpcMethods?.has("todos.create")) {
      Object.assign(sandbox.rpc, {
        has: (method: string) =>
          method === "todos.create" && ctx.rpc.has(method),
      })
    }
    const cleanup =
      typeof plugin === "function"
        ? await plugin(sandbox, config)
        : await plugin.apply(sandbox, config)
    if (typeof cleanup === "function") ctx.effect(() => cleanup)
  }
  // Let Cordis check service dependencies before mounting the sandbox.
  return host && "inject" in host
    ? Object.assign(apply, { inject: host.inject })
    : apply
}

export async function resolvePluginTree(
  entries: Record<string, PluginEntry>,
  homeDir: string,
  pluginsDir?: string,
) {
  const workspaceDir = path.resolve(pluginsDir ?? workspacePluginsDir())
  const plugins = new Map<string, HostPluginMeta>()
  for (const [id, entry] of Object.entries(entries)) {
    const explicit = typeof entry.dir === "string" ? entry.dir : undefined
    const info: HostPluginMeta = {}
    plugins.set(id, info)
    try {
      const dir = resolvePluginDir(id, { homeDir, workspaceDir, dir: explicit })
      if (!dir) continue
      info.bundled = path.dirname(dir) === workspaceDir
      info.dir = dir
      if (entry.enabled === false) continue
      info.component = await resolvePluginComponent(id, {
        homeDir,
        workspaceDir,
        dir,
      })
    } catch (error) {
      info.error = error instanceof Error ? error.message : String(error)
    }
  }
  return {
    resolvePluginMeta: (id: string) => plugins.get(id),
  }
}
