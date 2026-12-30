import { existsSync, readFileSync } from "node:fs"
import path from "node:path"
import { parse } from "yaml"

/**
 * Functions injectable into patch files through the generic `!helper`
 * YAML tag: `!helper [fnName, ...args]`. Callers own the helper names
 * (a domain plugin may inject its own path helpers); the kernel stays
 * agnostic and ships none.
 */
export type PatchHelpers = Record<string, (...args: unknown[]) => unknown>

export type PluginEntry = Record<string, unknown> & { enabled?: boolean }

export interface ResolvedPluginTree {
  plugins: Record<string, PluginEntry>
}

export interface LoadPatchTreeOptions {
  /**
   * When set, the user-home overlay `<homeDir>/profiles/<basename>` is
   * merged on top of the bundled profile patch (if it exists), before
   * any `extraPatches`.
   */
  homeDir?: string
  /**
   * Programmatic base layer merged BELOW every patch file (bundled
   * profile → user-home overlay → extras). The daemon CLI uses it to
   * enable the bundled core plugins without shipping them inside the
   * pristine default profiles, keeping direct `startDaemon` callers
   * (unit tests, embedders) on empty-profile behavior.
   */
  baselinePlugins?: Record<string, PluginEntry>
}

const HELPER_TAG = "!helper"

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return (
    typeof value === "object" &&
    value !== null &&
    !Array.isArray(value) &&
    !(value instanceof Date)
  )
}

/** Parse one patch document, resolving `!helper` tags against `helpers`. */
export function parsePatch(
  source: string,
  helpers: PatchHelpers = {},
): Record<string, unknown> {
  const parsed = parse(source, {
    customTags: [
      {
        tag: HELPER_TAG,
        collection: "seq",
        resolve: (value, onError) => {
          // yaml hands the raw YAMLSeq node to collection tag resolvers;
          // toJSON() yields the plain [fnName, ...args] array.
          const node = value as { toJSON?: () => unknown }
          const call = (
            Array.isArray(value) ? value : (node.toJSON?.() ?? [])
          ) as unknown[]
          const [name, ...args] = call
          const fn = helpers[String(name)]
          if (typeof fn !== "function") {
            return onError(`unknown helper "${String(name)}" in patch`)
          }
          return fn(...args)
        },
      },
    ],
  })
  return isPlainObject(parsed) ? parsed : {}
}

/** Structural parse for tooling that edits patches without helpers. */
export function parsePatchRaw(source: string): Record<string, unknown> {
  const parsed = parse(source, {
    customTags: [{ tag: HELPER_TAG, collection: "seq", resolve: (v) => v }],
  })
  return isPlainObject(parsed) ? parsed : {}
}

export function deepMerge(base: unknown, override: unknown): unknown {
  if (!isPlainObject(base) || !isPlainObject(override)) {
    return override === undefined ? base : override
  }
  const merged: Record<string, unknown> = { ...base }
  for (const [key, value] of Object.entries(override)) {
    merged[key] = key in merged ? deepMerge(merged[key], value) : value
  }
  return merged
}

/**
 * Merge patch layers deterministically, in order:
 * bundled profile patch → user-home overlay → `extraPatches`.
 */
export function loadPatchTree(
  profilePath: string,
  extraPatches: string[] = [],
  helpers: PatchHelpers = {},
  opts: LoadPatchTreeOptions = {},
): ResolvedPluginTree {
  if (!existsSync(profilePath)) {
    throw new Error(`profile patch not found: ${profilePath}`)
  }
  const layers = [profilePath]
  if (opts.homeDir !== undefined) {
    const overlay = overlayPatchPath(profilePath, opts.homeDir)
    if (existsSync(overlay)) {
      layers.push(overlay)
    }
  }
  for (const extra of extraPatches) {
    if (!existsSync(extra)) {
      throw new Error(`patch file not found: ${extra}`)
    }
    layers.push(extra)
  }
  let merged: Record<string, unknown> =
    opts.baselinePlugins === undefined
      ? {}
      : { plugins: { ...opts.baselinePlugins } }
  for (const layer of layers) {
    merged = deepMerge(
      merged,
      parsePatch(readFileSync(layer, "utf8"), helpers),
    ) as Record<string, unknown>
  }
  return normalizeTree(merged)
}

/** The user-home overlay path for a bundled profile patch file. */
export function overlayPatchPath(profilePath: string, homeDir: string): string {
  return path.join(homeDir, "profiles", path.basename(profilePath))
}

export function normalizeTree(
  value: Record<string, unknown>,
): ResolvedPluginTree {
  const plugins = isPlainObject(value.plugins) ? value.plugins : {}
  return { plugins: plugins as Record<string, PluginEntry> }
}

function sortKeys(value: unknown): unknown {
  if (Array.isArray(value)) {
    return value.map(sortKeys)
  }
  if (isPlainObject(value)) {
    const sorted: Record<string, unknown> = {}
    for (const key of Object.keys(value).sort()) {
      sorted[key] = sortKeys(value[key])
    }
    return sorted
  }
  return value
}

/** Stable, key-sorted JSON rendering used by `heph-workd --dump-config`. */
export function dumpConfig(tree: ResolvedPluginTree): string {
  return JSON.stringify(sortKeys(tree), null, 2)
}
