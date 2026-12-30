import { readFileSync } from "node:fs"
import path from "node:path"
import ts from "typescript"
import { extractSpecifiers, walkSourceFiles } from "./lib/ts-import-scanner.mjs"

const ui = "packages/ui"
const forbidden =
  /^(?:@heph\/(?:protocol|store|kernel|daemon)(?:\/|$)|@(?:core|xterm|agentclientprotocol)\/|electron(?:\/|$))/
const violations = []
const metrics = {
  windowConfirm: 0,
  rawSelect: 0,
  modalBackdrop: 0,
  pixelText: 0,
  pixelRadius: 0,
}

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
  for (const file of walkSourceFiles(dir, {
    skip: (name) => ["dist", "node_modules", "coverage"].includes(name),
    include: (name) => /\.(?:[cm]?[jt]sx?|css)$/.test(name),
  })) {
    const source = readFileSync(file, "utf8")
    const test = /(?:^|[/\\])__tests__[/\\]|\.(?:test|spec)\./.test(file)
    if (!test) {
      for (const [metric, pattern] of [
        ["pixelText", /text-\[(?:\d*\.)?\d+px\]/g],
        ["pixelRadius", /rounded(?:-[a-z]{1,2})?-\[(?:\d*\.)?\d+px\]/g],
      ]) {
        for (const match of source.matchAll(pattern)) {
          metrics[metric]++
          violations.push(`${file}: use a design token for ${match[0]}`)
        }
      }
    }
    if (file.endsWith(".css")) {
      if (shared)
        for (const match of source.matchAll(
          /@import\s+(?:url\()?["']([^"']+)/g,
        ))
          checkImport(file, match[1])
      continue
    }
    const imports = extractSpecifiers(
      { filePath: file, text: source },
      (node, tree) => {
        if (
          shared &&
          (ts.isJsxOpeningElement(node) || ts.isJsxSelfClosingElement(node)) &&
          node.tagName.getText(tree) === "select"
        )
          violations.push(`${file}: raw <select>`)
        if (test || !ts.isCallExpression(node)) return
        const callee = node.expression
        if (
          ts.isPropertyAccessExpression(callee) &&
          callee.name.text === "confirm" &&
          ts.isIdentifier(callee.expression) &&
          ["window", "globalThis"].includes(callee.expression.text)
        ) {
          metrics.windowConfirm++
          violations.push(`${file}: forbidden ${callee.getText(tree)}()`)
        }
      },
    )
    if (shared) {
      for (const name of imports) checkImport(file, name)
    } else if (!test) {
      metrics.rawSelect += source.match(/<select\b/g)?.length ?? 0
      metrics.modalBackdrop +=
        source.match(/fixed\s+inset-0[^"'\n]*bg-black\//g)?.length ?? 0
    }
  }
}
scan(ui, true)
scan("plugins", false)
console.log("Workbench UI drift", metrics)
if (violations.length) {
  console.error(violations.join("\n"))
  process.exitCode = 1
}
