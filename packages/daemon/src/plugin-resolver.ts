import {
  existsSync,
  readdirSync,
  readFileSync,
  realpathSync,
  statSync,
} from "node:fs"
import { readFile } from "node:fs/promises"
import path from "node:path"
import { fileURLToPath, pathToFileURL } from "node:url"
import type { HttpRequestHandler } from "@heph/kernel"
import type { Component, Context } from "cordis"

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
    if (
      name !== "canAdoptPlugin" &&
      name.endsWith("Plugin") &&
      isComponentLike(value)
    ) {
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

interface ManifestEntryTarget {
  name?: string
  exports?: unknown
  main?: unknown
  heph?: { client?: string; pluginAdapter?: boolean }
}

function readManifest(dir: string): ManifestEntryTarget | undefined {
  try {
    return JSON.parse(readFileSync(path.join(dir, "package.json"), "utf8"))
  } catch {
    return undefined
  }
}

function exportPath(manifest: ManifestEntryTarget, key: "." | "./client") {
  const targets = manifest.exports
  if (!targets || typeof targets !== "object") {
    return key === "." && typeof targets === "string" ? targets : undefined
  }
  const target = (targets as Record<string, unknown>)[key]
  if (typeof target === "string") return target
  if (target && typeof target === "object") {
    const record = target as Record<string, unknown>
    if (key === "./client" && typeof record.browser === "string")
      return record.browser
    if (typeof record.import === "string") return record.import
    if (typeof record.default === "string") return record.default
  }
}

export function declaredHostEntry(manifest: ManifestEntryTarget) {
  return (
    exportPath(manifest, ".") ??
    (typeof manifest.main === "string" && manifest.main.trim()
      ? manifest.main
      : undefined)
  )
}

export function resolveManifestEntry(manifest: ManifestEntryTarget): string {
  return declaredHostEntry(manifest) ?? "./index.js"
}

export interface PluginResolverOptions {
  homeDir: string
  workspaceDir?: string
  dir?: string
}

function packageDirs(root: string): string[] {
  if (!existsSync(root)) return []
  return readdirSync(root, { withFileTypes: true })
    .filter((entry) => entry.isDirectory() || entry.isSymbolicLink())
    .map((entry) => path.resolve(root, entry.name))
}

export function resolvePluginDir(id: string, opts: PluginResolverOptions) {
  if (opts.dir) return path.resolve(opts.dir)
  const basename = path.basename(id)
  if (!basename || basename === "." || basename === "..") return
  const installed = path.join(opts.homeDir, "plugins")
  for (const root of [opts.workspaceDir ?? workspacePluginsDir(), installed]) {
    const dir = path.resolve(root, basename)
    if (existsSync(path.join(dir, "package.json"))) return dir
  }
  return packageDirs(installed).find((dir) => readManifest(dir)?.name === id)
}

// Resolve symlinks too, including links in intermediate path components.
function clientAsset(root: string, relative: string): string | undefined {
  try {
    const file = realpathSync(path.resolve(root, relative))
    if (file.startsWith(root + path.sep) && statSync(file).isFile()) return file
  } catch {
    return undefined
  }
}

export function resolveNativeClientEntry(
  pluginDir: string,
  manifest = readManifest(pluginDir),
  host?: Component,
): { clientFile: string } | undefined {
  if (!manifest) return
  const relative =
    manifest.heph?.client ??
    (host ? exportPath(manifest, "./client") : undefined)
  if (typeof relative !== "string" || !relative) return
  const clientFile = clientAsset(realpathSync(pluginDir), relative)
  if (clientFile) return { clientFile }
}

const clientTypes: Record<string, string> = {
  ".js": "text/javascript; charset=utf-8",
  ".mjs": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".json": "application/json",
  ".svg": "image/svg+xml",
  ".wasm": "application/wasm",
  ".png": "image/png",
}

function withClient(
  id: string,
  root: string,
  clientFile: string,
  host?: Component,
): Component {
  const prefix = `/api/client-plugins/${encodeURIComponent(id)}/`
  const url =
    prefix +
    path
      .relative(root, clientFile)
      .split(path.sep)
      .map(encodeURIComponent)
      .join("/")
  const handler: HttpRequestHandler = async (req) => {
    try {
      const { pathname } = new URL(req.url ?? "/", "http://localhost")
      const relative = decodeURIComponent(pathname.slice(prefix.length))
      const file = clientAsset(root, relative)
      if (file)
        return {
          status: 200,
          headers: {
            "content-type":
              clientTypes[path.extname(file).toLowerCase()] ??
              "application/octet-stream",
          },
          body: await readFile(file),
        }
    } catch {
      // Malformed escapes and assets removed after lookup are unavailable.
    }
    return { status: 404, body: "not found" }
  }
  return {
    name: id,
    async apply(ctx: Context, config: unknown) {
      if (host) await ctx.plugin(host, config)
      ctx.http.register({
        method: "GET",
        match: "prefix",
        path: prefix,
        handler,
      })
      ctx.clientPlugins.register({ id, url })
    },
  }
}

async function loadModule(dir: string, manifest: ManifestEntryTarget) {
  const entry = path.resolve(dir, resolveManifestEntry(manifest))
  return (await import(pathToFileURL(entry).href)) as Record<string, unknown>
}

export async function resolvePluginComponent(
  pluginId: string,
  opts: PluginResolverOptions,
): Promise<Component | undefined> {
  const dir = resolvePluginDir(pluginId, opts)
  if (!dir) return
  const manifest = readManifest(dir)
  if (!manifest) return
  const declared = declaredHostEntry(manifest)
  const entry = path.resolve(dir, resolveManifestEntry(manifest))
  const hasHostFile = statSync(entry, { throwIfNoEntry: false })?.isFile()
  if (declared !== undefined && !hasHostFile) {
    throw new Error(
      `plugin "${pluginId}" host entry "${declared}" does not exist on disk — build the plugin or install a published package`,
    )
  }
  let client = resolveNativeClientEntry(dir, manifest)
  let host: Component | undefined
  if (hasHostFile && realpathSync(entry) !== client?.clientFile) {
    const mod = await loadModule(dir, manifest)
    host = resolveExport(mod, pluginId)
    client ??= resolveNativeClientEntry(dir, manifest, host)
  }
  return client
    ? withClient(pluginId, realpathSync(dir), client.clientFile, host)
    : host
}

export interface CatalogSourceSpec {
  id: string
  name: string
  url: string
  bundled?: boolean
}

export interface RawCatalogEntry {
  id: string
  name: string
  description?: string
  descriptionZh?: string
  version?: string
  npm?: string
  repo?: string
  homepage?: string
  tags?: string[]
  category?: string
  stars?: number
  downloads?: number
  sourceId?: string
  sourceName?: string
  raw?: Record<string, unknown>
}

export interface PluginCompatibilityAssessment {
  level: "supported" | "partial" | "unsupported" | "unverified"
  verified?: boolean
  reason?: string
  missingCapabilities?: string[]
  recommendedSpec?: string
}

export interface PluginAdapter {
  defaultCatalogSources?: () => CatalogSourceSpec[]
  inspectCatalogEntry?: (
    entry: RawCatalogEntry,
  ) => PluginCompatibilityAssessment | undefined
  remoteCompanionFiles?: (manifest: Record<string, unknown>) => string[]
  inspectManifest?: (
    manifest: Record<string, unknown>,
    context?: { dir?: string; companionFiles?: Record<string, string> },
  ) => PluginCompatibilityAssessment | undefined
  registerRuntimeHooks?: () => void
  id: string
  component: Component
  canAdoptPlugin: (pluginDir: string) => boolean
}

export async function discoverPluginAdapters(
  workspaceDir: string,
): Promise<PluginAdapter[]> {
  const adapters: PluginAdapter[] = []
  for (const dir of packageDirs(workspaceDir)) {
    const manifest = readManifest(dir)
    if (manifest?.heph?.pluginAdapter !== true || !manifest.name) continue
    try {
      const mod = await loadModule(dir, manifest)
      if (typeof mod.canAdoptPlugin !== "function") continue
      const adapter: PluginAdapter = {
        id: manifest.name,
        component: resolveExport(mod, manifest.name),
        canAdoptPlugin: mod.canAdoptPlugin as PluginAdapter["canAdoptPlugin"],
      }
      for (const key of [
        "defaultCatalogSources",
        "inspectCatalogEntry",
        "inspectManifest",
        "registerRuntimeHooks",
      ] as const) {
        if (typeof mod[key] === "function")
          Object.assign(adapter, { [key]: mod[key] })
      }
      const companionHook =
        mod.remoteCompanionFiles ??
        (typeof mod.inspectManifest === "function"
          ? Reflect.get(mod.inspectManifest, "remoteCompanionFiles")
          : undefined)
      if (typeof companionHook === "function")
        adapter.remoteCompanionFiles = companionHook
      adapters.push(adapter)
    } catch (error) {
      console.warn(`Could not load plugin adapter ${manifest.name}`, error)
    }
  }
  return adapters
}
