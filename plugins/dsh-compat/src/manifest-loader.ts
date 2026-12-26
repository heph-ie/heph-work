import { existsSync, readFileSync } from "node:fs"
import path from "node:path"
import { parseDocument } from "yaml"
import {
  checkDshPluginCompatibility,
  type DshPackageManifest,
  DshPackageManifestSchema,
} from "./incompat-check.js"

export type {
  DshCompatibilityResult,
  DshPackageManifest,
} from "./incompat-check.js"
export { checkDshPluginCompatibility } from "./incompat-check.js"

const DSH_JS_TAG = "tag:yaml.org,2002:js"

const dshJsExpr = Symbol("@core/dsh-compat:dshJsExpr")

type DshJsSentinel = { readonly [dshJsExpr]: string }

const DSH_HOME_PATH_CALL = /^dshHomePath\(\s*(['"])([^'"]+)\1\s*\)$/

export class UnsupportedDshJsTagError extends Error {
  readonly expression: string
  constructor(expression: string, detail?: string) {
    const suffix = detail === undefined ? "" : ` (${detail})`
    super(
      `Unsupported !!js expression in DSH bundle patch — only dshHomePath('...') is allowed${suffix}: ${expression}`,
    )
    this.name = "UnsupportedDshJsTagError"
    this.expression = expression
  }
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return (
    typeof value === "object" &&
    value !== null &&
    !Array.isArray(value) &&
    !(value instanceof Date)
  )
}

/**
 * DSH patches carry helper calls as YAML scalars tagged `!!js`
 * (e.g. `dataFile: !!js dshHomePath('synapse/workspaces.json')`).
 * The explicit custom tag turns every `!!js` node into a sentinel and
 * the whitelist below resolves the only helper this workbench supports;
 * anything else fails with a structured error instead of passing raw
 * unresolved JS strings through.
 */
function evaluateDshHomePath(expression: string, homeDir: string): string {
  const match = DSH_HOME_PATH_CALL.exec(expression)
  if (match === null) {
    throw new UnsupportedDshJsTagError(expression)
  }
  return path.join(homeDir, match[2])
}

function resolveDshJsValues(value: unknown, homeDir: string): unknown {
  if (Array.isArray(value)) {
    return value.map((item) => resolveDshJsValues(item, homeDir))
  }
  if (!isPlainObject(value)) return value
  if (dshJsExpr in value) {
    const expression = (value as unknown as DshJsSentinel)[dshJsExpr]
    return evaluateDshHomePath(expression, homeDir)
  }
  const resolved: Record<string, unknown> = {}
  for (const [key, item] of Object.entries(value)) {
    resolved[key] = resolveDshJsValues(item, homeDir)
  }
  return resolved
}

function parseDshPatch(source: string, homeDir: string): unknown {
  const doc = parseDocument(source, {
    customTags: [
      {
        tag: DSH_JS_TAG,
        resolve: (value: string) => ({ [dshJsExpr]: value }),
      },
    ],
  })
  if (doc.errors.length > 0) {
    throw new Error(`invalid DSH bundle patch YAML: ${doc.errors[0]?.message}`)
  }
  for (const warning of doc.warnings) {
    if (warning.code === "TAG_RESOLVE_FAILED") {
      const tag = /Unresolved tag: (\S+)/.exec(warning.message)?.[1]
      throw new UnsupportedDshJsTagError(
        tag ?? warning.message,
        "unresolved tag",
      )
    }
  }
  return resolveDshJsValues(doc.toJS(), homeDir)
}

function resolveEntryTarget(manifest: DshPackageManifest): string | undefined {
  const exports = manifest.exports
  if (typeof exports === "string") return exports
  if (isPlainObject(exports)) {
    const dot = exports["."]
    if (typeof dot === "string") return dot
    if (isPlainObject(dot)) {
      const importTarget = dot.import
      if (typeof importTarget === "string") return importTarget
      const defaultTarget = dot.default
      if (typeof defaultTarget === "string") return defaultTarget
    }
  }
  if (typeof manifest.main === "string" && manifest.main !== "") {
    return manifest.main
  }
  return undefined
}

export interface LoadedDshPlugin {
  pluginId: string
  pluginDir: string
  patchPath: string
  patch: unknown
  hostEntry: string | undefined
  clientInject: string[]
  clientPlatform: string | undefined
  clientImmediately: boolean | undefined
}

/**
 * Loads a DSH plugin's manifest: parses `package.json`, fails fast on
 * unsupported services BEFORE touching any host entry, then parses the
 * `dsh.bundle.patch` cordis patch with `dshHomePath(...)` resolved
 * against `homeDir`, and resolves the host entry target.
 */
export function loadDshPluginManifest(
  pluginDir: string,
  homeDir: string,
): LoadedDshPlugin {
  const resolvedDir = path.resolve(pluginDir)
  const manifestPath = path.join(resolvedDir, "package.json")
  let raw: unknown
  try {
    raw = JSON.parse(readFileSync(manifestPath, "utf8"))
  } catch (cause) {
    const message = cause instanceof Error ? cause.message : String(cause)
    throw new Error(
      `unable to read DSH plugin manifest ${manifestPath}: ${message}`,
    )
  }
  const parsed = DshPackageManifestSchema.safeParse(raw)
  if (!parsed.success) {
    throw new Error(
      `invalid DSH plugin manifest ${manifestPath}: ${parsed.error.message}`,
    )
  }
  const manifest = parsed.data

  const compat = checkDshPluginCompatibility(manifest)
  if (!compat.compatible) throw compat.error

  const patchDecl = manifest.dsh?.bundle?.patch
  if (typeof patchDecl !== "string" || patchDecl === "") {
    throw new Error(
      `DSH plugin ${manifest.name} declares no dsh.bundle.patch — not a loadable DSH plugin`,
    )
  }
  const patchPath = path.resolve(resolvedDir, patchDecl)
  let patchSource: string
  try {
    patchSource = readFileSync(patchPath, "utf8")
  } catch (cause) {
    const message = cause instanceof Error ? cause.message : String(cause)
    throw new Error(`unable to read DSH bundle patch ${patchPath}: ${message}`)
  }
  const patch = parseDshPatch(patchSource, homeDir)

  const entryTarget = resolveEntryTarget(manifest)
  let hostEntry: string | undefined
  if (entryTarget !== undefined) {
    hostEntry = path.resolve(resolvedDir, entryTarget)
    if (!existsSync(hostEntry)) {
      throw new Error(
        `DSH plugin ${manifest.name} host entry not found: ${hostEntry}`,
      )
    }
  }

  return {
    pluginId: manifest.name,
    pluginDir: resolvedDir,
    patchPath,
    patch,
    hostEntry,
    clientInject: manifest.dsh?.client?.inject ?? [],
    clientPlatform: manifest.dsh?.client?.platform,
    clientImmediately: manifest.dsh?.client?.immediately,
  }
}
