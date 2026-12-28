import {
  linkSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmdirSync,
  rmSync,
  unlinkSync,
} from "node:fs"
import { join } from "node:path"

import { writeFileAtomicSync } from "../packages/node-kit/src/fs.ts"
import {
  HephPluginManifestSchema,
  HephThemeFileSchema,
} from "../packages/plugin-sdk/src/schema.ts"

const mappings = {
  "--bg-surface": ["editor.background"],
  "--bg-canvas": ["sideBar.background"],
  "--bg-tray": ["panel.background", "editorWidget.background"],
  "--bg-hover": ["list.hoverBackground"],
  "--bg-active": ["list.activeSelectionBackground"],
  "--ink-primary": ["editor.foreground", "foreground"],
  "--ink-secondary": ["descriptionForeground"],
  "--ink-muted": ["descriptionForeground", "disabledForeground"],
  "--ink-placeholder": ["input.placeholderForeground"],
  "--border-hairline": ["panel.border", "sideBar.border"],
  "--border-strong": ["input.border"],
  "--accent-bg": ["button.background"],
  "--accent-fg": ["button.foreground"],
  "--accent-hover": ["button.hoverBackground"],
  "--accent-text": ["textLink.foreground"],
  "--focus-ring": ["focusBorder"],
  "--diff-add-bg": [
    "diffEditor.insertedLineBackground",
    "diffEditor.insertedTextBackground",
  ],
  "--diff-del-bg": [
    "diffEditor.removedLineBackground",
    "diffEditor.removedTextBackground",
  ],
  "--diff-add-fg": ["gitDecoration.addedResourceForeground"],
  "--diff-del-fg": ["gitDecoration.deletedResourceForeground"],
}

const terminalMappings = {
  background: ["terminal.background", "editor.background"],
  foreground: ["terminal.foreground", "editor.foreground"],
  cursor: ["terminalCursor.foreground"],
  cursorAccent: ["terminalCursor.background"],
  selectionBackground: ["terminal.selectionBackground"],
  selectionForeground: ["terminal.selectionForeground"],
}
for (const prefix of ["", "Bright"]) {
  for (const color of [
    "Black",
    "Red",
    "Green",
    "Yellow",
    "Blue",
    "Magenta",
    "Cyan",
    "White",
  ]) {
    const suffix = prefix + color
    terminalMappings[suffix[0].toLowerCase() + suffix.slice(1)] = [
      `terminal.ansi${suffix}`,
    ]
  }
}

function mapColors(colors, mapping) {
  const result = {}
  for (const [target, sources] of Object.entries(mapping)) {
    const source = sources.find((key) => Object.hasOwn(colors, key))
    if (!source) continue
    const value = colors[source]
    if (
      typeof value !== "string" ||
      !/^#(?:[a-f\d]{3,4}|[a-f\d]{6}|[a-f\d]{8})$/i.test(value)
    ) {
      throw new Error(`Invalid hex color for ${source}`)
    }
    result[target] = value
  }
  return result
}

function inferAppearance(background) {
  if (!background) throw new Error("Provide a theme type or editor.background")
  const hex =
    background.length <= 5
      ? [...background.slice(1)].map((c) => c + c).join("")
      : background.slice(1)
  const [r, g, b] = hex.match(/../g).map((c) => Number.parseInt(c, 16))
  return 0.2126 * r + 0.7152 * g + 0.0722 * b >= 128 ? "light" : "dark"
}

export function convertVsCodeTheme(rawTheme, opts = {}) {
  const { colors, name, type } = rawTheme
  if (!colors || typeof colors !== "object" || Array.isArray(colors))
    throw new Error("Expected a colors object")
  const slug =
    typeof name === "string"
      ? name
          .toLowerCase()
          .replace(/[^a-z0-9]+/g, "-")
          .replace(/^-|-$/g, "")
          .slice(0, 64)
      : ""
  const id = opts.id ?? (slug.length >= 2 ? slug : "imported-theme")
  if (
    typeof id !== "string" ||
    !/^(?!.*\.\.)[a-z0-9][a-z0-9._-]{1,63}$/.test(id)
  )
    throw new Error("Invalid theme id")
  const tokens = mapColors(colors, mappings)
  const terminal = mapColors(colors, terminalMappings)
  if (!Object.keys(tokens).length && !Object.keys(terminal).length)
    throw new Error("No supported colors")
  const appearance =
    opts.appearance ?? type ?? inferAppearance(tokens["--bg-surface"])
  if (appearance !== "light" && appearance !== "dark")
    throw new Error("Invalid theme appearance")
  return HephThemeFileSchema.parse({
    schemaVersion: 1,
    id,
    appearance,
    tokens,
    terminal,
  })
}

if (import.meta.main) {
  const [input, output] = process.argv.slice(2)
  if (!input || !output)
    throw new Error(
      "Usage: node scripts/import-vscode-theme.mjs <vscode-theme.json> <out-dir>",
    )
  const raw = JSON.parse(readFileSync(input, "utf8"))
  const theme = convertVsCodeTheme(raw)
  const { id, appearance } = theme
  const name = typeof raw.name === "string" && raw.name.trim() ? raw.name : id
  const path = `./themes/${id}.json`
  const manifest = HephPluginManifestSchema.parse({
    apiVersion: 1,
    id,
    name,
    version: "1.0.0",
    kind: "theme",
    themes: [{ id, label: name, appearance, path }],
  })
  const created = mkdirSync(output, { recursive: true })
  const stage = mkdtempSync(join(output, ".import-"))
  const themes = join(output, "themes")
  const metadata = "heph-plugin.json"
  let published = false
  let createdThemes
  try {
    for (const [file, data] of [
      [path, theme],
      [metadata, manifest],
    ]) {
      writeFileAtomicSync(
        join(stage, file),
        `${JSON.stringify(data, null, 2)}\n`,
        { mode: 0o644 },
      )
    }
    // Publish without overwriting either file, with the manifest last.
    createdThemes = mkdirSync(themes, { recursive: true })
    linkSync(join(stage, path), join(output, path))
    try {
      linkSync(join(stage, metadata), join(output, metadata))
      published = true
    } catch (error) {
      unlinkSync(join(output, path))
      throw error
    }
  } finally {
    rmSync(stage, { recursive: true, force: true })
    if (!published) {
      if (createdThemes) rmdirSync(themes)
      if (created) rmdirSync(output)
    }
  }
}
