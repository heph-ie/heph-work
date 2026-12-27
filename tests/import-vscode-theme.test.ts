import { execFileSync } from "node:child_process"
import {
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { expect, it } from "vitest"

// The workspace root has no SDK dependency. Use the same schema source
// when running from a clean checkout without a linked package.
const sdk = "@heph/plugin-sdk/schema"
const {
  ALLOWED_THEME_CSS_TOKENS,
  ALLOWED_TERMINAL_THEME_KEYS,
  HephCatalogSchema,
  HephPluginManifestSchema,
  HephThemeFileSchema,
}: typeof import("../packages/plugin-sdk/src/schema.js") = await import(
  sdk
).catch((error) => {
  if (error.code !== "ERR_MODULE_NOT_FOUND" && error.code !== "ERR_LOAD_URL")
    throw error
  return import("../packages/plugin-sdk/src/schema.js")
})
const script = "scripts/import-vscode-theme.mjs"
const { convertVsCodeTheme } = await import(
  join(import.meta.dirname, "..", script)
)
const read = (file: string): unknown => JSON.parse(readFileSync(file, "utf8"))

it("ships a complete paired default and standalone dimmed theme", () => {
  const catalog = HephCatalogSchema.parse(read("catalog/heph-catalog.json"))
  const entry = catalog.plugins.find((p) => p.id === "heph.github-vscode-theme")
  expect(entry?.path).toBe("plugins/github-vscode-theme")
  const dir = `catalog/${entry?.path}`
  const plugin = HephPluginManifestSchema.parse(
    read(join(dir, "heph-plugin.json")),
  )
  expect(plugin).toMatchObject({
    id: entry?.id,
    version: entry?.version,
    kind: "theme",
  })
  const themes = plugin.themes ?? []
  expect(themes.map((t) => [t.id, t.pairId])).toEqual([
    ["github-light-default", "github-default"],
    ["github-dark-default", "github-default"],
    ["github-dark-dimmed", undefined],
  ])
  expect(readdirSync(join(dir, "themes")).sort()).toEqual(
    themes.map((t) => `${t.id}.json`).sort(),
  )
  for (const { id, appearance, path } of themes) {
    const theme = HephThemeFileSchema.parse(read(join(dir, path)))
    expect(theme).toMatchObject({ id, appearance })
    expect(Object.keys(theme.tokens).sort()).toEqual(
      [...ALLOWED_THEME_CSS_TOKENS].sort(),
    )
    expect(Object.keys(theme.terminal ?? {}).sort()).toEqual(
      [...ALLOWED_TERMINAL_THEME_KEYS].sort(),
    )
  }
})

it.each(["light", "dark"])(
  "maps %s editor, diff and terminal colors",
  (type) => {
    const bg = type === "light" ? "#fff" : "#101010"
    const colors = {
      "editor.background": bg,
      "sideBar.background": "#abc",
      "editor.foreground": "#123",
      descriptionForeground: "#456",
      "panel.border": "#789",
      "button.background": "#123abc",
      "textLink.foreground": "#abcdef",
      "terminal.ansiBrightRed": "#ff1111",
      "diffEditor.insertedTextBackground": "#00ff0022",
      "diffEditor.removedLineBackground": "#f003",
    }
    const theme = HephThemeFileSchema.parse(
      convertVsCodeTheme({ type, colors }, { id: "sample" }),
    )
    expect(theme).toMatchObject({
      id: "sample",
      appearance: type,
      tokens: {
        "--bg-surface": bg,
        "--bg-canvas": "#abc",
        "--ink-primary": "#123",
        "--ink-secondary": "#456",
        "--border-hairline": "#789",
        "--accent-bg": "#123abc",
        "--accent-text": "#abcdef",
        "--diff-add-bg": "#00ff0022",
        "--diff-del-bg": "#f003",
      },
      terminal: { background: bg, brightRed: "#ff1111" },
    })
  },
)

it("rejects invalid identifiers and unsafe terminal values", () => {
  const colors = { "editor.background": "#fff" }
  expect(() => convertVsCodeTheme({ colors }, { id: "../theme" })).toThrow(/id/)
  expect(() =>
    convertVsCodeTheme({
      colors: { ...colors, "terminal.ansiBlue": "url(x)" },
    }),
  ).toThrow(/ansiBlue/)
})

it("writes a loadable scaffold and infers appearance", () => {
  const dir = mkdtempSync(join(tmpdir(), "theme-"))
  try {
    const input = join(dir, "input.json")
    writeFileSync(
      input,
      JSON.stringify({
        name: "Winter Night",
        colors: { "editor.background": "#123" },
      }),
    )
    execFileSync(process.execPath, [script, input, dir])
    const manifest = HephPluginManifestSchema.parse(
      read(join(dir, "heph-plugin.json")),
    )
    const declaration = manifest.themes?.[0]
    expect(declaration).toMatchObject({
      id: "winter-night",
      appearance: "dark",
    })
    expect(
      HephThemeFileSchema.parse(read(join(dir, declaration?.path ?? ""))),
    ).toMatchObject({ id: declaration?.id, appearance: "dark" })
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

it("keeps attribution limited to the upstream palette and Heph", () => {
  const forbidden = ["or", "ca"].join("")
  const files = readdirSync("catalog", { recursive: true, withFileTypes: true })
    .filter((f) => f.isFile())
    .map((f) => join(f.parentPath, f.name))
  for (const file of [...files, script])
    expect(readFileSync(file, "utf8").toLowerCase(), file).not.toContain(
      forbidden,
    )
})
