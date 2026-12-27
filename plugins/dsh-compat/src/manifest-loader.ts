import { readFileSync, realpathSync, statSync } from "node:fs"
import path from "node:path"
import { isCollection, parseDocument, visit } from "yaml"
import {
  checkDshPluginCompatibility,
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

function patchDocument(source: string) {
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
  return doc
}

export function patchPackages(source: string) {
  const doc = patchDocument(source)
  if (!isCollection(doc.contents))
    throw new Error("Expected a patch collection")
  const packages = new Set<string>()
  // Walk scalar keys and values without evaluating helpers or expanding aliases.
  visit(doc, {
    Scalar(_, node) {
      if (typeof node.value !== "string") return
      for (const [name] of node.value.matchAll(
        /@deepseek-ai\/dsh-[a-z0-9._-]+/gi,
      ))
        packages.add(name)
    },
  })
  return packages
}

function parseDshPatch(source: string, homeDir: string): unknown {
  return resolveDshJsValues(patchDocument(source).toJS(), homeDir)
}

function target(
  value: string | Record<string, string> | undefined,
  browser = false,
) {
  if (typeof value === "string") return value
  if (!value) return
  return (
    (browser ? value.browser : undefined) ??
    value.import ??
    value.default ??
    value.require
  )
}

export function pluginFile(dir: string, relative: string) {
  const file = path.resolve(dir, relative)
  if (
    !file.startsWith(dir + path.sep) ||
    !statSync(file, { throwIfNoEntry: false })?.isFile()
  )
    return
  if (realpathSync(file).startsWith(realpathSync(dir) + path.sep)) return file
}

export interface LoadedDshPlugin {
  pluginId: string
  pluginDir: string
  clientEntry: string | undefined
  patchPath: string | undefined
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

  if (!manifest.dsh)
    throw new Error("Expected a DSH declaration (dsh.bundle.patch is optional)")
  const patchDecl = manifest.dsh.bundle?.patch
  let patchPath: string | undefined
  let patch: unknown
  if (patchDecl) {
    patchPath = pluginFile(resolvedDir, patchDecl)
    if (!patchPath)
      throw new Error(`unable to read DSH bundle patch ${patchDecl}`)
    patch = parseDshPatch(readFileSync(patchPath, "utf8"), homeDir)
  }
  const exports = manifest.exports
  const root =
    typeof exports === "string"
      ? exports
      : (exports?.["."] ??
        exports?.import ??
        exports?.default ??
        exports?.require)
  let hostEntry: string | undefined
  for (const entry of new Set([manifest.main, target(root)])) {
    if (entry === undefined) continue
    hostEntry = pluginFile(resolvedDir, entry)
    if (!hostEntry)
      throw new Error(
        `DSH plugin ${manifest.name} host entry not found: ${entry}`,
      )
  }
  if (root !== undefined && target(root) === undefined)
    throw new Error("Invalid DSH host entry")
  const declaredClient =
    target(
      typeof exports === "object" ? exports["./client"] : undefined,
      true,
    ) ?? manifest.dsh.client?.entry
  const client = declaredClient ?? "client.js"
  const relative = path.relative(resolvedDir, path.resolve(resolvedDir, client))
  if (
    path.isAbsolute(client) ||
    path.isAbsolute(relative) ||
    relative === ".." ||
    relative.startsWith(`..${path.sep}`)
  )
    throw new Error("Invalid DSH client entry")
  const clientEntry = pluginFile(resolvedDir, client)
    ? relative.split(path.sep).join("/")
    : undefined
  if (declaredClient !== undefined && !clientEntry)
    throw new Error(
      `DSH plugin ${manifest.name} client entry not found: ${client}`,
    )
  return {
    pluginId: manifest.name,
    pluginDir: resolvedDir,
    clientEntry,
    patchPath,
    patch,
    hostEntry,
    clientInject: manifest.dsh?.client?.inject ?? [],
    clientPlatform: manifest.dsh?.client?.platform,
    clientImmediately: manifest.dsh?.client?.immediately,
  }
}
