import { lstatSync } from "node:fs"
import { opendir, realpath } from "node:fs/promises"
import { homedir } from "node:os"
import {
  basename,
  dirname,
  isAbsolute,
  join,
  relative,
  resolve,
  sep,
  win32,
} from "node:path"

export type DshHomeCategory = "config" | "data" | "state" | "cache" | "backup"
export interface DshPathLocation {
  category: DshHomeCategory
  dshHome?: string
}
type Env = Record<string, string | undefined>

export const DSH_HOME_DIR_NAME = ".heph"
export const DSH_HOME_ENV = "HEPH_HOME"
export const AGENTS_HOME_DIR_NAME = ".agents"
export const AGENTS_HOME_ENV = "HEPH_AGENTS_HOME"

export function expandHomePath(path: string) {
  if (path === "~") return homedir()
  return /^~[/\\]/.test(path) ? join(homedir(), path.slice(2)) : path
}

function unsupported(): never {
  throw Object.assign(
    new Error("Unsupported DSH path outside plugin storage"),
    {
      code: "UNSUPPORTED_OPERATION",
    },
  )
}

// Helpers return paths only. Reject existing symlinks below the trusted host
// directory, including dangling links whose target might be created later.
function child(base: string, ...parts: string[]) {
  for (const part of parts) {
    if (
      win32.isAbsolute(part) ||
      part.includes("\0") ||
      part.split(/[/\\]/).includes("..")
    )
      unsupported()
  }
  const target = join(base, ...parts)
  const suffix = relative(base, target)
  if (isAbsolute(suffix) || suffix === ".." || suffix.startsWith(`..${sep}`))
    unsupported()
  let current = base
  for (const component of suffix.split(sep)) {
    if (!component) continue
    current = join(current, component)
    const stat = lstatSync(current, { throwIfNoEntry: false })
    if (!stat) break
    if (stat.isSymbolicLink()) unsupported()
  }
  return target
}

function within(base: string, configured?: string) {
  if (!configured) return base
  const path = expandHomePath(configured)
  return child(base, isAbsolute(path) ? relative(base, path) : path)
}

export function createHomePaths(pluginId?: string, homeDir?: string) {
  if (params.has("pluginId")) unsupported()
  return bindPaths(pluginId, homeDir)
}

function bindPaths(pluginId?: string, homeDir?: string) {
  if (
    pluginId !== undefined &&
    (!pluginId || pluginId === "." || pluginId === "..")
  )
    unsupported()
  const scope = pluginId ? ["plugin-data", encodeURIComponent(pluginId)] : []
  const defaultDshHome = () => join(homedir(), DSH_HOME_DIR_NAME, ...scope)
  const defaultAgentsHome = () => join(defaultDshHome(), AGENTS_HOME_DIR_NAME)
  const DEFAULT_DSH_HOME_DISPLAY = ["~", DSH_HOME_DIR_NAME, ...scope].join("/")
  const DEFAULT_AGENTS_HOME_DISPLAY = `${DEFAULT_DSH_HOME_DISPLAY}/${AGENTS_HOME_DIR_NAME}`

  function resolveDshHome(configured?: string, env: Env = process.env) {
    const override =
      homeDir || (pluginId ? process.env : env)[DSH_HOME_ENV]?.trim()
    const root = override
      ? resolve(expandHomePath(override))
      : join(homedir(), DSH_HOME_DIR_NAME)
    return within(child(root, ...scope), configured)
  }

  function resolveAgentsHome(configured?: string, env: Env = process.env) {
    const base = resolveDshHome(undefined, env)
    return within(
      base,
      configured ?? (env[AGENTS_HOME_ENV]?.trim() || AGENTS_HOME_DIR_NAME),
    )
  }

  function dshHomePath(...segments: string[]) {
    return child(resolveDshHome(), ...segments)
  }

  function dshPath(
    location: DshHomeCategory | DshPathLocation,
    ...segments: string[]
  ) {
    const { category, dshHome } =
      typeof location === "string"
        ? { category: location, dshHome: undefined }
        : location
    if (!["config", "data", "state", "cache", "backup"].includes(category))
      unsupported()
    return child(resolveDshHome(dshHome), category, ...segments)
  }

  function dshCachePath(
    options?: { dshHome?: string } | string,
    ...segments: string[]
  ) {
    return typeof options === "string"
      ? dshPath("cache", options, ...segments)
      : dshPath({ category: "cache", dshHome: options?.dshHome }, ...segments)
  }

  async function canonicalizeWatchPath(path: string) {
    let current = within(resolveDshHome(), path)
    const suffix: string[] = []
    while (true) {
      try {
        const canonical = await realpath(current)
        if (suffix.length) {
          const dir = await opendir(canonical)
          await dir.close()
        }
        return join(canonical, ...suffix.reverse())
      } catch (error) {
        if (
          (error as NodeJS.ErrnoException).code !== "ENOENT" ||
          dirname(current) === current
        )
          throw error
        suffix.push(basename(current))
        current = dirname(current)
      }
    }
  }

  return Object.freeze({
    DSH_HOME_DIR_NAME,
    DSH_HOME_ENV,
    AGENTS_HOME_DIR_NAME,
    AGENTS_HOME_ENV,
    DEFAULT_DSH_HOME_DISPLAY,
    DEFAULT_AGENTS_HOME_DISPLAY,
    expandHomePath,
    defaultDshHome,
    defaultAgentsHome,
    resolveDshHome,
    resolveAgentsHome,
    dshHomePath,
    dshPath,
    dshCachePath,
    canonicalizeWatchPath,
    getDshHomeDir: () => resolveDshHome(),
    dshHomeDisplay: (path: string) =>
      path === defaultDshHome() ? DEFAULT_DSH_HOME_DISPLAY : `$${DSH_HOME_ENV}`,
    agentsHomeDisplay: (path: string) =>
      path === defaultAgentsHome()
        ? DEFAULT_AGENTS_HOME_DISPLAY
        : `$${AGENTS_HOME_ENV}`,
  })
}

// Node caches modules by URL. The peer hook supplies a separate URL for
// each adopted package, including scoped npm package names.
const params = new URL(import.meta.url).searchParams
const paths = bindPaths(
  params.get("pluginId") ?? undefined,
  params.get("homeDir") ?? undefined,
)
export const {
  DEFAULT_DSH_HOME_DISPLAY,
  DEFAULT_AGENTS_HOME_DISPLAY,
  defaultDshHome,
  defaultAgentsHome,
  resolveDshHome,
  resolveAgentsHome,
  dshHomePath,
  dshPath,
  dshCachePath,
  canonicalizeWatchPath,
  getDshHomeDir,
  dshHomeDisplay,
  agentsHomeDisplay,
} = paths
export default paths
