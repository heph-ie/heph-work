import { readdirSync } from "node:fs"
import path from "node:path"
import ts from "typescript"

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

export function extractSpecifiers(entry, onNode) {
  const file = ts.createSourceFile(
    entry.filePath,
    entry.text,
    ts.ScriptTarget.Latest,
  )
  const specs = []
  function visit(node) {
    onNode?.(node, file)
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

export function walkSourceFiles(
  dir,
  {
    onManifest,
    include = (name) => SOURCE_EXTENSIONS.has(path.extname(name)),
    skip = (name) => name.startsWith(".") || SKIPPED_DIRS.has(name),
  } = {},
) {
  const files = []
  const stack = [dir]
  while (stack.length > 0) {
    const current = stack.pop()
    for (const dirent of readdirSync(current, { withFileTypes: true })) {
      if (skip(dirent.name)) continue
      const full = path.join(current, dirent.name)
      if (dirent.isDirectory()) stack.push(full)
      else if (dirent.name === "package.json") onManifest?.(full, current)
      else if (include(dirent.name)) files.push(full)
    }
  }
  return files.sort()
}
