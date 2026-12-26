import { existsSync, readFileSync } from "node:fs"
import path from "node:path"
import { fileURLToPath, pathToFileURL } from "node:url"
import type { Component } from "cordis"

/**
 * Generic, DSH-agnostic plugin component resolver for the `heph-workd`
 * CLI (BF-1). The daemon carries NO static workspace dependencies on
 * plugins — every enabled plugin id (bundled core trio, first-party
 * plugins like a compat shim, or third-party installed packages) is
 * resolved through the SAME path: locate the package dir, read its
 * manifest entry, and dynamically import it via absolute file URL.
 *
 * This keeps `@heph/daemon` free of `@core/*` dependency edges (zero
 * workspace cycles: plugins dev-depend on the daemon for tests, never
 * the reverse) and free of any compat-plugin strings (boundary red
 * line #1). Import specifiers are computed, never literal.
 */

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

interface ManifestEntryTarget {
  exports?: unknown
  main?: unknown
}

/** Mirror of the canonical manifest entry resolution for plain packages. */
export function resolveManifestEntry(manifest: ManifestEntryTarget): string {
  const { exports } = manifest
  if (typeof exports === "string") return exports
  if (typeof exports === "object" && exports !== null) {
    const dot = (exports as Record<string, unknown>)["."]
    if (typeof dot === "string") return dot
    if (typeof dot === "object" && dot !== null) {
      const record = dot as Record<string, unknown>
      if (typeof record.import === "string") return record.import
      if (typeof record.default === "string") return record.default
    }
  }
  if (typeof manifest.main === "string" && manifest.main !== "") {
    return manifest.main
  }
  return "./index.js"
}

export interface PluginResolverOptions {
  homeDir: string
  /** Workspace plugins dir override (defaults to the repo checkout). */
  workspaceDir?: string
}

function packageBasename(pluginId: string): string {
  const parts = pluginId.split("/")
  return parts[parts.length - 1] ?? pluginId
}

/**
 * Resolve one enabled plugin id to its Cordis component. Search order:
 * workspace `plugins/<basename>` (repo checkout) → `<homeDir>/plugins/
 * <basename>` (installed by `heph-workd plugin add`). Both package.json
 * presence and the manifest entry file must exist; otherwise the id is
 * unresolvable here and `undefined` is returned (createHostContext
 * reports it against the patch tree).
 */
export async function resolvePluginComponent(
  pluginId: string,
  opts: PluginResolverOptions,
): Promise<Component | undefined> {
  const basename = packageBasename(pluginId)
  const roots = [
    opts.workspaceDir ?? workspacePluginsDir(),
    path.join(opts.homeDir, "plugins"),
  ]
  for (const root of roots) {
    const pluginDir = path.join(root, basename)
    const manifestPath = path.join(pluginDir, "package.json")
    if (!existsSync(manifestPath)) {
      continue
    }
    let manifest: ManifestEntryTarget
    try {
      manifest = JSON.parse(readFileSync(manifestPath, "utf8")) as Record<
        string,
        unknown
      >
    } catch {
      continue
    }
    const entryTarget = resolveManifestEntry(manifest)
    const entryPath = path.resolve(pluginDir, entryTarget)
    if (!existsSync(entryPath)) {
      continue
    }
    const mod = (await import(pathToFileURL(entryPath).href)) as Record<
      string,
      unknown
    >
    return resolveExport(mod, pluginId)
  }
  return undefined
}
