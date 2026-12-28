import { execFileSync } from "node:child_process"
import { mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { expect, it } from "vitest"

it("does not publish a theme when the manifest already exists", () => {
  const dir = mkdtempSync(join(tmpdir(), "theme-collision-"))
  try {
    const input = join(dir, "input.json")
    writeFileSync(
      input,
      JSON.stringify({
        name: "Night",
        colors: { "editor.background": "#123" },
      }),
    )
    writeFileSync(join(dir, "heph-plugin.json"), "previous")
    expect(() =>
      execFileSync(
        process.execPath,
        ["scripts/import-vscode-theme.mjs", input, dir],
        { stdio: "pipe" },
      ),
    ).toThrow(/EEXIST/)
    expect(readdirSync(dir).sort()).toEqual(["heph-plugin.json", "input.json"])
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

it("collects type, export, require and dynamic import specifiers once", async () => {
  const { extractSpecifiers } = await import("./lib/ts-import-scanner.mjs")
  expect(
    extractSpecifiers({
      filePath: "sample.ts",
      text: `type T = import("type").T
 export * from "export"
 import x = require("external")
 require("require")
 import("dynamic")
 // import("comment")
 `,
    }),
  ).toEqual(["type", "export", "external", "require", "dynamic"])
})
