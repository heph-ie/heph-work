import { readdirSync, readFileSync } from "node:fs"
import path from "node:path"
import ts from "typescript"

const ui = "packages/ui"
const forbidden =
  /^(?:@heph\/(?:protocol|store|kernel|daemon)(?:\/|$)|@(?:core|deepseek-ai|xterm|agentclientprotocol)\/|electron(?:\/|$))/
const violations = []
const metrics = { rawSelect: 0, modalBackdrop: 0, pixelText: 0, pixelRadius: 0 }

function checkImport(file, name) {
  const outside =
    name.startsWith(".") &&
    path.relative(ui, path.resolve(path.dirname(file), name)).startsWith("..")
  if (outside || forbidden.test(name))
    violations.push(`${file}: forbidden dependency ${name}`)
}

const manifest = JSON.parse(readFileSync(`${ui}/package.json`, "utf8"))
for (const field of [
  "dependencies",
  "peerDependencies",
  "devDependencies",
  "optionalDependencies",
]) {
  for (const name of Object.keys(manifest[field] ?? {})) checkImport(ui, name)
}

function scan(dir, shared) {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const file = path.join(dir, entry.name)
    if (entry.isDirectory()) {
      if (!["dist", "node_modules", "coverage"].includes(entry.name))
        scan(file, shared)
      continue
    }
    if (!/\.(?:[cm]?[jt]sx?|css)$/.test(file)) continue
    const source = readFileSync(file, "utf8")
    if (shared) {
      if (file.endsWith(".css")) {
        for (const match of source.matchAll(
          /@import\s+(?:url\()?["']([^"']+)/g,
        ))
          checkImport(file, match[1])
        continue
      }
      const tree = ts.createSourceFile(file, source, ts.ScriptTarget.Latest)
      function visit(node) {
        if (ts.isJsxOpeningElement(node) || ts.isJsxSelfClosingElement(node)) {
          if (node.tagName.getText(tree) === "select")
            violations.push(`${file}: raw <select>`)
        }
        if (
          ts.isImportDeclaration(node) ||
          ts.isExportDeclaration(node) ||
          ts.isExternalModuleReference(node) ||
          ts.isImportTypeNode(node) ||
          (ts.isCallExpression(node) &&
            (node.expression.kind === ts.SyntaxKind.ImportKeyword ||
              node.expression.getText(tree) === "require"))
        ) {
          const spec =
            node.moduleSpecifier ??
            node.argument?.literal ??
            node.arguments?.[0] ??
            node.expression
          if (spec && ts.isStringLiteralLike(spec)) checkImport(file, spec.text)
        }
        ts.forEachChild(node, visit)
      }
      visit(tree)
    } else if (!file.includes(".test.")) {
      metrics.rawSelect += source.match(/<select\b/g)?.length ?? 0
      metrics.modalBackdrop +=
        source.match(/fixed\s+inset-0[^"'\n]*bg-black\//g)?.length ?? 0
      metrics.pixelText +=
        source.match(/text-\[\d+(?:\.\d+)?px\]/g)?.length ?? 0
      metrics.pixelRadius +=
        source.match(/rounded-\[\d+(?:\.\d+)?px\]/g)?.length ?? 0
    }
  }
}
scan(ui, true)
scan("plugins/workbench-ui/src", false)
console.log("Workbench UI drift", metrics)
if (violations.length) {
  console.error(violations.join("\n"))
  process.exitCode = 1
}
