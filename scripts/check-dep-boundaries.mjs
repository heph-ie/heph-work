import { existsSync, readdirSync, readFileSync } from "node:fs"
import path from "node:path"
import { pathToFileURL } from "node:url"

const COMPAT_DIR = "plugins/dsh-compat"
const COMPAT_PKG = "@core/dsh-compat"
const DEP_FIELDS = [
  "dependencies",
  "devDependencies",
  "peerDependencies",
  "optionalDependencies",
]
const SOURCE_EXTENSIONS = new Set([
  ".ts",
  ".tsx",
  ".mts",
  ".cts",
  ".js",
  ".jsx",
  ".mjs",
  ".cjs",
])
const SKIPPED_DIRS = new Set([
  "node_modules",
  "dist",
  "build",
  "out",
  "coverage",
])

function toPosix(p) {
  return p.split(path.sep).join("/")
}

function normalizeRel(p) {
  const posix = toPosix(p)
  return posix.startsWith("./") ? posix.slice(2) : posix
}

function isUnderCompatDir(p) {
  const rel = normalizeRel(p)
  return rel === COMPAT_DIR || rel.startsWith(`${COMPAT_DIR}/`)
}

function isForbiddenDependency(name) {
  return (
    name === COMPAT_PKG ||
    name.startsWith(`${COMPAT_PKG}/`) ||
    name.startsWith("@deepseek-ai/")
  )
}

function isProtectedConsumer(name) {
  return name.startsWith("@heph/") || name.startsWith("@core/")
}

/**
 * Checks workspace package manifests against the DSH isolation boundary:
 * `packages/*` and every non-compat `@core/*` plugin must not depend on
 * `@core/dsh-compat` or `@deepseek-ai/*`. Manifests without a usable name
 * fail closed. When `path` is present, the `@core/dsh-compat` exemption
 * requires the manifest to actually live in `plugins/dsh-compat`.
 */
export function checkDependencyBoundaries(manifests) {
  const violations = []
  for (const manifest of manifests ?? []) {
    const id =
      typeof manifest.path === "string" && manifest.path !== ""
        ? manifest.path
        : "<unnamed manifest>"
    if (typeof manifest.error === "string") {
      violations.push(`${id}: invalid package.json: ${manifest.error}`)
      continue
    }
    const name = typeof manifest.name === "string" ? manifest.name.trim() : ""
    if (name === "") {
      violations.push(`${id}: manifest missing package name`)
      continue
    }
    const hasPath = typeof manifest.path === "string" && manifest.path !== ""
    if (hasPath) {
      const inCompatDir = isUnderCompatDir(manifest.path)
      if (name === COMPAT_PKG && !inCompatDir) {
        violations.push(
          `${name}: misplaced manifest (must live in ${COMPAT_DIR}, found ${normalizeRel(manifest.path)})`,
        )
        continue
      }
      if (name !== COMPAT_PKG && inCompatDir) {
        violations.push(`${name}: ${COMPAT_DIR} is reserved for ${COMPAT_PKG}`)
        continue
      }
    }
    const exempt =
      name === COMPAT_PKG && (!hasPath || isUnderCompatDir(manifest.path))
    if (exempt || !isProtectedConsumer(name)) continue
    for (const field of DEP_FIELDS) {
      const deps = manifest[field]
      if (deps === null || typeof deps !== "object") continue
      for (const dep of Object.keys(deps)) {
        if (isForbiddenDependency(dep)) violations.push(`${name} -> ${dep}`)
      }
    }
  }
  return violations
}

function stripComments(text) {
  return text
    .replace(/\/\*[\s\S]*?\*\//g, " ")
    .replace(/(^|[^:"'])\/\/[^\n]*/g, "$1")
}

function extractSpecifiers(text) {
  const stripped = stripComments(text)
  const specs = []
  const patterns = [
    /\bfrom\s*["']([^"'\n]+)["']/g,
    /\bimport\s*["']([^"'\n]+)["']/g,
    /\b(?:import|require)\s*\(\s*["']([^"'\n]+)["']/g,
  ]
  for (const pattern of patterns) {
    for (const match of stripped.matchAll(pattern)) specs.push(match[1])
  }
  return specs
}

/**
 * Scans source text of protected packages for imports that bypass the
 * manifest boundary: direct `@core/dsh-compat` / `@deepseek-ai/*`
 * specifiers, or relative specifiers resolving into `plugins/dsh-compat`.
 * Files inside `plugins/dsh-compat` itself are exempt.
 */
export function checkSourceImports(entries) {
  const violations = []
  for (const entry of entries ?? []) {
    if (isUnderCompatDir(entry.filePath)) continue
    for (const spec of extractSpecifiers(entry.text ?? "")) {
      let crossing = false
      if (isForbiddenDependency(spec)) {
        crossing = true
      } else if (spec.startsWith("./") || spec.startsWith("../")) {
        const resolved = path.posix.normalize(
          path.posix.join(
            path.posix.dirname(normalizeRel(entry.filePath)),
            spec,
          ),
        )
        crossing = isUnderCompatDir(resolved)
      }
      if (crossing) {
        violations.push(
          `${entry.packageName}: ${entry.filePath} imports ${spec}`,
        )
      }
    }
  }
  return violations
}

const WORKSPACE_GROUPS = ["packages", "plugins", "apps"]
const SOURCE_GROUPS = ["packages", "plugins"]

function sortedDirents(groupDir) {
  return readdirSync(groupDir, { withFileTypes: true }).sort((a, b) =>
    a.name.localeCompare(b.name),
  )
}

export function collectWorkspaceManifests(rootDir) {
  const manifests = []
  for (const group of WORKSPACE_GROUPS) {
    const groupDir = path.resolve(rootDir, group)
    if (!existsSync(groupDir)) continue
    for (const dirent of sortedDirents(groupDir)) {
      if (!dirent.isDirectory()) continue
      const pkgDir = path.join(groupDir, dirent.name)
      const manifestPath = path.join(pkgDir, "package.json")
      if (!existsSync(manifestPath)) continue
      const relPath = toPosix(path.relative(rootDir, pkgDir))
      try {
        const parsed = JSON.parse(readFileSync(manifestPath, "utf8"))
        manifests.push({ ...parsed, path: relPath })
      } catch (error) {
        manifests.push({
          path: relPath,
          error: error instanceof Error ? error.message : String(error),
        })
      }
    }
  }
  return manifests
}

function walkSourceFiles(dir) {
  const files = []
  const stack = [dir]
  while (stack.length > 0) {
    const current = stack.pop()
    for (const dirent of readdirSync(current, { withFileTypes: true })) {
      if (dirent.name.startsWith(".") || SKIPPED_DIRS.has(dirent.name)) continue
      const full = path.join(current, dirent.name)
      if (dirent.isDirectory()) stack.push(full)
      else if (SOURCE_EXTENSIONS.has(path.extname(dirent.name)))
        files.push(full)
    }
  }
  return files.sort()
}

export function collectSourceEntries(rootDir) {
  const entries = []
  for (const group of SOURCE_GROUPS) {
    const groupDir = path.resolve(rootDir, group)
    if (!existsSync(groupDir)) continue
    for (const dirent of sortedDirents(groupDir)) {
      if (!dirent.isDirectory()) continue
      const pkgDir = path.join(groupDir, dirent.name)
      const relPkgDir = toPosix(path.relative(rootDir, pkgDir))
      if (isUnderCompatDir(relPkgDir)) continue
      let packageName = relPkgDir
      const manifestPath = path.join(pkgDir, "package.json")
      if (existsSync(manifestPath)) {
        try {
          const parsed = JSON.parse(readFileSync(manifestPath, "utf8"))
          const name = typeof parsed.name === "string" ? parsed.name.trim() : ""
          if (name !== "") packageName = name
        } catch {
          // fall back to the directory path as package identity
        }
      }
      for (const abs of walkSourceFiles(pkgDir)) {
        entries.push({
          packageName,
          filePath: toPosix(path.relative(rootDir, abs)),
          text: readFileSync(abs, "utf8"),
        })
      }
    }
  }
  return entries
}

export function runCli(argv = [], rootDir) {
  let root = rootDir ?? path.resolve(import.meta.dirname, "..")
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]
    if (arg === "--root") root = path.resolve(argv[i + 1] ?? "")
    else if (arg.startsWith("--root="))
      root = path.resolve(arg.slice("--root=".length))
  }
  const manifests = collectWorkspaceManifests(root)
  const manifestViolations = checkDependencyBoundaries(manifests)
  const sourceEntries = collectSourceEntries(root)
  const sourceViolations = checkSourceImports(sourceEntries)
  const violations = [...manifestViolations, ...sourceViolations]
  const scanned = `${manifests.length} packages checked, ${sourceEntries.length} source files scanned`
  if (violations.length === 0) {
    return { code: 0, message: `${scanned}, 0 violations` }
  }
  const lines = violations.map((v) => `  x ${v}`)
  return {
    code: 1,
    message: `${scanned}, ${violations.length} violation(s):\n${lines.join("\n")}`,
  }
}

export function main() {
  const { code, message } = runCli(process.argv.slice(2))
  if (code === 0) console.log(message)
  else console.error(message)
  process.exitCode = code
  return code
}

const invokedDirectly =
  process.argv[1] !== undefined &&
  import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href
if (invokedDirectly) main()
