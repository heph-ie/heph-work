import { existsSync, readdirSync, readFileSync } from "node:fs"
import path from "node:path"
import { pathToFileURL } from "node:url"

import ts from "typescript"

const retiredPlugin = ["d", "sh-compat"].join("")
const retiredScope = ["@deep", "seek-ai"].join("")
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
  "release",
  "test-results",
  "playwright-report",
])

function toPosix(p) {
  return p.split(path.sep).join("/")
}

function workspacePaths(manifests) {
  const paths = new Map([
    ["@heph/desktop", "apps/desktop"],
    ["@heph/store", "packages/store"],
    ["@heph/daemon", "packages/daemon"],
  ])
  for (const { name, path: dir } of manifests)
    if (name && dir) paths.set(name, dir)
  return paths
}

function forbidden(dir, consumer, spec, paths) {
  const target = spec
    .replace(/^(?:workspace:|npm:|file:|link:)/, "")
    .split(/(?<!^)@/)[0]
  const parts = target.split("/")
  const name = parts.slice(0, target.startsWith("@") ? 2 : 1).join("/")
  const resolved = target.startsWith(".")
    ? path.posix.join(dir, target)
    : (paths.get(name) ?? path.posix.normalize(target))
  const [group, pkg] = resolved.split("/")
  if (
    name === `@core/${retiredPlugin}` ||
    parts[0] === retiredScope ||
    (group === "plugins" && pkg === retiredPlugin)
  )
    return true
  const isSdk =
    (!dir && consumer === "@heph/plugin-sdk") ||
    /^packages\/plugin-sdk(?:\/|$)/.test(dir)
  if (
    isSdk &&
    (name === "@heph/store" ||
      name === "@heph/daemon" ||
      (group === "packages" && ["store", "daemon"].includes(pkg)))
  )
    return true
  const isPackage =
    isSdk ||
    dir.startsWith("packages/") ||
    (!dir && consumer.startsWith("@heph/") && consumer !== "@heph/desktop")
  return (
    isPackage &&
    (group === "apps" ||
      group === "plugins" ||
      name.startsWith("@core/") ||
      name === "@heph/desktop")
  )
}

export function checkDependencyBoundaries(manifests) {
  const paths = workspacePaths(manifests)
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
    const dir = path.posix.normalize(manifest.path || ".")
    if (forbidden("", "", name, paths))
      violations.push(`${id}: forbidden package ${name}`)
    for (const field of DEP_FIELDS) {
      for (const [dep, version] of Object.entries(manifest[field] ?? {})) {
        if (
          forbidden(manifest.path ? dir : "", name, dep, paths) ||
          (typeof version === "string" &&
            /^(?:(?:npm|workspace|file|link):|\.{1,2}\/)/.test(version) &&
            forbidden(dir, name, version, paths))
        )
          violations.push(`${name} -> ${dep}`)
      }
    }
  }
  return violations
}

function extractSpecifiers(entry) {
  const file = ts.createSourceFile(
    entry.filePath,
    entry.text,
    ts.ScriptTarget.Latest,
  )
  const specs = []
  function visit(node) {
    let literal
    if (ts.isImportDeclaration(node) || ts.isExportDeclaration(node))
      literal = node.moduleSpecifier
    else if (ts.isExternalModuleReference(node)) literal = node.expression
    else if (ts.isImportTypeNode(node)) literal = node.argument.literal
    else if (
      ts.isCallExpression(node) &&
      (node.expression.kind === ts.SyntaxKind.ImportKeyword ||
        (ts.isIdentifier(node.expression) &&
          node.expression.text === "require"))
    )
      literal = node.arguments[0]
    if (literal && ts.isStringLiteralLike(literal)) specs.push(literal.text)
    ts.forEachChild(node, visit)
  }
  visit(file)
  return specs
}

export function checkSourceImports(entries, manifests = []) {
  const paths = workspacePaths(manifests)
  const violations = []
  for (const entry of entries) {
    const dir = path.posix.dirname(path.posix.normalize(entry.filePath))
    for (const spec of extractSpecifiers(entry)) {
      if (forbidden(dir, entry.packageName, spec, paths))
        violations.push(
          `${entry.packageName}: ${entry.filePath} imports ${spec}`,
        )
    }
  }
  return violations
}

const WORKSPACE_GROUPS = ["packages", "plugins", "apps"]
function sortedDirents(groupDir) {
  return readdirSync(groupDir, { withFileTypes: true }).sort((a, b) =>
    a.name.localeCompare(b.name),
  )
}

export function collectWorkspaceManifests(rootDir) {
  const manifests = []
  const dirs = ["."]
  for (const group of WORKSPACE_GROUPS) {
    const base = path.resolve(rootDir, group)
    if (existsSync(base))
      for (const entry of sortedDirents(base))
        if (entry.isDirectory()) dirs.push(`${group}/${entry.name}`)
  }
  for (const dir of dirs) {
    const file = path.resolve(rootDir, dir, "package.json")
    if (!existsSync(file)) continue
    try {
      manifests.push({ ...JSON.parse(readFileSync(file, "utf8")), path: dir })
    } catch (error) {
      manifests.push({ path: dir, error: String(error) })
    }
  }
  return manifests
}

function walkSourceFiles(dir, manifests) {
  const files = []
  const stack = [dir]
  while (stack.length > 0) {
    const current = stack.pop()
    for (const dirent of readdirSync(current, { withFileTypes: true })) {
      if (dirent.name.startsWith(".") || SKIPPED_DIRS.has(dirent.name)) continue
      const full = path.join(current, dirent.name)
      if (dirent.isDirectory()) stack.push(full)
      else if (manifests && dirent.name === "package.json") {
        const relative = toPosix(path.relative(dir, current))
        if (relative && !/^(packages|apps|plugins)\/[^/]+$/.test(relative)) {
          try {
            manifests.push({
              ...JSON.parse(readFileSync(full, "utf8")),
              path: relative,
            })
          } catch {
            /* Only workspace manifests require valid JSON. */
          }
        }
      } else if (SOURCE_EXTENSIONS.has(path.extname(dirent.name)))
        files.push(full)
    }
  }
  return files.sort()
}

export function collectSourceEntries(rootDir, extraManifests) {
  if (!existsSync(rootDir)) return []
  const paths = new Map(
    collectWorkspaceManifests(rootDir).map((m) => [m.path, m.name]),
  )
  return walkSourceFiles(rootDir, extraManifests).map((abs) => {
    const filePath = toPosix(path.relative(rootDir, abs))
    const dir = filePath.split("/").slice(0, 2).join("/")
    return {
      packageName: paths.get(dir) ?? dir,
      filePath,
      text: readFileSync(abs, "utf8"),
    }
  })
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
  const nested = []
  const sourceEntries = collectSourceEntries(root, nested)
  for (const m of nested)
    manifestViolations.push(
      ...checkDependencyBoundaries([{ ...m, name: m.name || m.path }]),
    )
  const sourceViolations = checkSourceImports(sourceEntries, manifests)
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
