import { HephPluginPermissionSchema } from "@heph/protocol"
import { z } from "zod"
export const ALLOWED_THEME_CSS_TOKENS = [
  "--accent-bg",
  "--accent-fg",
  "--accent-hover",
  "--accent-soft",
  "--accent-text",
  "--bg-active",
  "--bg-backdrop",
  "--bg-bubble",
  "--bg-canvas",
  "--bg-hover",
  "--bg-subtle",
  "--bg-surface",
  "--bg-tray",
  "--border-hairline",
  "--border-strong",
  "--btn-ink-bg",
  "--btn-ink-fg",
  "--btn-ink-hover",
  "--diff-add-bg",
  "--diff-add-fg",
  "--diff-del-bg",
  "--diff-del-fg",
  "--focus-ring",
  "--ink-muted",
  "--ink-placeholder",
  "--ink-primary",
  "--ink-secondary",
  "--status-done-bg",
  "--status-done-dot",
  "--status-done-fg",
  "--status-fail-bg",
  "--status-fail-dot",
  "--status-fail-fg",
  "--status-idle-bg",
  "--status-idle-dot",
  "--status-idle-fg",
  "--status-run-bg",
  "--status-run-dot",
  "--status-run-fg",
  "--status-warn-bg",
  "--status-warn-dot",
  "--status-warn-fg",
  "--switch-thumb",
] as const
export const ALLOWED_TERMINAL_THEME_KEYS = [
  "background",
  "foreground",
  "cursor",
  "cursorAccent",
  "selectionBackground",
  "selectionForeground",
  "black",
  "red",
  "green",
  "yellow",
  "blue",
  "magenta",
  "cyan",
  "white",
  "brightBlack",
  "brightRed",
  "brightGreen",
  "brightYellow",
  "brightBlue",
  "brightMagenta",
  "brightCyan",
  "brightWhite",
] as const

const number = String.raw`[+-]?(?:\d*\.\d+|\d+)`
const channel = `${number}%?`
const hue = `${number}(?:deg|grad|rad|turn)?`
const hex = /^#(?:[a-f\d]{3,4}|[a-f\d]{6}|[a-f\d]{8})$/i
function colorFunction(name: string, components: string[], legacy = true) {
  const modern = `${components.join(" +")}(?: */ *${channel})?`
  const comma = `${components.join(" *, *")}(?: *, *${channel})?`
  return new RegExp(
    `^${name}[(] *(?:${modern}${legacy ? `|${comma}` : ""}) *[)]$`,
    "i",
  )
}
const functions = [
  colorFunction("rgba?", [channel, channel, channel]),
  colorFunction("hsla?", [hue, `${number}%`, `${number}%`]),
  colorFunction("oklch", [channel, channel, hue], false),
]
function simpleColor(value: string) {
  return hex.test(value) || functions.some((pattern) => pattern.test(value))
}
export function isSafeCssTokenValue(value: string): boolean {
  if (/[^a-z0-9#%.,()+ /-]/i.test(value)) return false
  const color = value.trim()
  if (simpleColor(color)) return true
  const pair = /^light-dark\((.*)\)$/i.exec(color)?.[1]
  if (!pair) return false
  // Ignore commas inside legacy color functions.
  let depth = 0
  for (let i = 0; i < pair.length; i++) {
    if (pair[i] === "(") depth++
    if (pair[i] === ")") depth--
    if (pair[i] === "," && depth === 0)
      return (
        simpleColor(pair.slice(0, i).trim()) &&
        simpleColor(pair.slice(i + 1).trim())
      )
  }
  return false
}

// Keep the runtime and published schema equivalent without regex lookahead.
function withoutDoubleDots(pattern: RegExp) {
  return z
    .string()
    .regex(pattern)
    .refine((value) => !value.includes(".."))
    .meta({ not: { pattern: String.raw`\.\.` } })
}
const id = withoutDoubleDots(/^[a-z0-9][a-z0-9._-]{1,63}$/)
const text = z.string().min(1)
const path = withoutDoubleDots(/^(?:\.\/)?[\w@.-]+(?:\/[\w@.-]+)*$/)
const appearance = z.enum(["light", "dark"])
const metadata = {
  id,
  name: text,
  nameZh: text.optional(),
  version: text,
  description: z.string().optional(),
  descriptionZh: z.string().optional(),
  kind: z.enum(["theme", "ui", "host", "mcp", "hybrid"]),
  author: text.optional(),
  license: text.optional(),
}
const declaration = z.strictObject({
  id,
  label: text,
  labelZh: text.optional(),
  appearance,
  pairId: id.optional(),
  pairLabel: text.optional(),
  pairLabelZh: text.optional(),
  path,
})

export { HephPluginPermissionSchema }
export const HephPluginManifestSchema = z
  .strictObject({
    ...metadata,
    apiVersion: z.literal(1, {
      error: "需要更新 Heph Work 版本 / Unsupported plugin apiVersion",
    }),
    homepage: z.url().optional(),
    host: path.optional(),
    client: path.optional(),
    styles: z.array(path).optional(),
    themes: z.array(declaration).optional(),
    permissions: z.array(HephPluginPermissionSchema).optional(),
  })
  .refine((m) => m.kind !== "theme" || !!m.themes?.length, {
    path: ["themes"],
    error: "Theme plugins require at least one theme",
  })
  .refine((m) => !(m.kind === "host" || m.kind === "mcp") || !!m.host, {
    path: ["host"],
    error: "Host and MCP plugins require a host entry",
  })
  .meta({
    allOf: [
      {
        if: { properties: { kind: { const: "theme" } } },
        // biome-ignore lint/suspicious/noThenProperty: JSON Schema conditional keyword
        then: { required: ["themes"], properties: { themes: { minItems: 1 } } },
      },
      {
        if: { properties: { kind: { enum: ["host", "mcp"] } } },
        // biome-ignore lint/suspicious/noThenProperty: JSON Schema conditional keyword
        then: { required: ["host"] },
      },
    ],
  })
const color = z.string().refine(isSafeCssTokenValue, "Unsafe theme color")
export const HephThemeFileSchema = z.strictObject({
  schemaVersion: z.literal(1),
  id,
  appearance,
  tokens: z.partialRecord(z.enum(ALLOWED_THEME_CSS_TOKENS), color),
  terminal: z
    .partialRecord(z.enum(ALLOWED_TERMINAL_THEME_KEYS), color)
    .optional(),
})
export const HephCatalogEntrySchema = z.strictObject({
  ...metadata,
  repo: text.optional(),
  ref: text.optional(),
  path: path.optional(),
  npm: text.optional(),
  tags: z.array(text).optional(),
  previewColors: z.array(color).optional(),
})
export const HephCatalogSchema = z.strictObject({
  version: z.literal(1),
  updatedAt: text.optional(),
  plugins: z.array(HephCatalogEntrySchema),
})
export type HephPluginManifest = z.infer<typeof HephPluginManifestSchema>
export type InstalledPluginMetadata = Partial<
  Pick<
    HephPluginManifest,
    | "name"
    | "nameZh"
    | "description"
    | "descriptionZh"
    | "version"
    | "kind"
    | "author"
    | "homepage"
  >
>
export type HephThemeFile = z.infer<typeof HephThemeFileSchema>
export type HephCatalogEntry = z.infer<typeof HephCatalogEntrySchema>
export type HephCatalog = z.infer<typeof HephCatalogSchema>
export type ResolvedPluginTheme = { pluginId: string } & Omit<
  z.infer<typeof declaration>,
  "path"
> &
  Pick<HephThemeFile, "tokens" | "terminal">
