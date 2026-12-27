import { expect, it } from "vitest"
import { z } from "zod"
import jsonSchema from "../schemas/heph-plugin.v1.schema.json" with {
  type: "json",
}
import {
  ALLOWED_THEME_CSS_TOKENS,
  defineClientPlugin,
  defineHostPlugin,
} from "./index.js"
import {
  ALLOWED_TERMINAL_THEME_KEYS,
  HephCatalogSchema as catalog,
  HephPluginManifestSchema as manifest,
  isSafeCssTokenValue as safe,
  HephThemeFileSchema as theme,
} from "./schema.js"

const base = { id: "sample.plugin", name: "Example", version: "1.0.0" }
const declaration = {
  id: "sample-dark",
  label: "Dark",
  appearance: "dark",
  path: "./themes/dark.json",
}
const host = "./dist/host.js"
const client = "./client.js"
const entries = [
  { kind: "theme", themes: [declaration] },
  { kind: "ui", client },
  { kind: "host", host },
  { kind: "mcp", host, permissions: ["mcp"] },
  { kind: "hybrid", host, client },
]
const plugin = { ...base, apiVersion: 1 }
it.each(entries)("accepts $kind", (entry) => {
  const value = { ...plugin, ...entry }
  expect(manifest.parse(value)).toEqual(value)
})
it("keeps the published schema synchronized", () =>
  expect(z.toJSONSchema(manifest)).toEqual(jsonSchema))
it.each([
  { apiVersion: 2 },
  { id: "Bad/Id" },
  { id: "bad..id" },
  { kind: "theme" },
  { kind: "theme", themes: [] },
  { kind: "host" },
  { kind: "mcp" },
  { permissions: ["root"] },
])("rejects invalid metadata %j", (patch) => {
  expect(manifest.safeParse({ ...plugin, kind: "ui", ...patch }).success).toBe(
    false,
  )
})
it.each([
  "../x.js",
  "./a/../../b",
  "/absolute",
  "C:/x",
  "..\\x",
  "\\\\server",
  "%2e%2e/x",
  "https://example.org",
  "",
])("rejects unsafe path %s", (path) => {
  for (const entry of [
    { host: path },
    { client: path },
    { themes: [{ ...declaration, path }] },
  ]) {
    expect(
      manifest.safeParse({ ...plugin, kind: "hybrid", ...entry }).success,
    ).toBe(false)
  }
})
const file = {
  schemaVersion: 1,
  id: declaration.id,
  appearance: "dark",
  tokens: { "--bg-canvas": "#abc" },
}
it.each([
  "#abc",
  "#abcd",
  "#001122",
  "#001122ff",
  "rgb(1, 2, 3)",
  "rgba(0,0,0,.2)",
  "rgb(10% 20% 30% / 80%)",
  "hsl(30deg 50% 70%)",
  "hsla(1,2%,3%,.5)",
  "oklch(65% 0.2 120 / .6)",
  "light-dark(rgb(1,2,3), #fff)",
])("accepts %s", (color) => {
  expect(safe(color)).toBe(true)
  theme.parse({
    ...file,
    tokens: { "--accent-bg": color },
    terminal: Object.fromEntries(
      ALLOWED_TERMINAL_THEME_KEYS.map((k) => [k, color]),
    ),
  })
})
it.each([
  "url(x)",
  "@import",
  "}; body{",
  "#abc;",
  "expression(1)",
  "var(--x)",
  "rgb(1 2 3/*x*/)",
  "#abc\n",
  "<style>",
  "rgb(1,2)",
  "rgb(1 2 3) url(x)",
  "light-dark(#abc,var(--x))",
  "light-dark(#aaa,#bbb,#ccc)",
  "#12345",
  "red",
  "oklch(foo)",
])("rejects %j", (value) => {
  expect(safe(value)).toBe(false)
  expect(
    theme.safeParse({ ...file, tokens: { "--bg-canvas": value } }).success,
  ).toBe(false)
  expect(theme.safeParse({ ...file, terminal: { red: value } }).success).toBe(
    false,
  )
})
it.each([
  { tokens: { "--unknown": "#abc" } },
  { terminal: { unknown: "#fff" } },
  { schemaVersion: 2 },
  { appearance: "system" },
])("rejects invalid theme %j", (patch) =>
  expect(theme.safeParse({ ...file, ...patch }).success).toBe(false),
)
it("checks catalog version, paths and swatches", () => {
  const entry = {
    ...base,
    kind: "theme",
    repo: "owner/repo",
    ref: "main",
    path: "themes/sample",
    previewColors: ["#abc"],
  }
  const value = { version: 1, plugins: [entry] }
  expect(catalog.parse(value)).toEqual(value)
  expect(catalog.safeParse({ ...value, version: 2 }).success).toBe(false)
  for (const patch of [
    { path: "../bad" },
    { kind: "invalid" },
    { previewColors: ["url(x)"] },
  ])
    expect(
      catalog.safeParse({ ...value, plugins: [{ ...entry, ...patch }] })
        .success,
    ).toBe(false)
})

it("limits token sets to the v1 surface", () => {
  expect(new Set(ALLOWED_THEME_CSS_TOKENS).size).toBe(43)
  expect(new Set(ALLOWED_TERMINAL_THEME_KEYS).size).toBe(22)
})
it("preserves typed plugin entry points without executing them", () => {
  const host = defineHostPlugin({
    name: "test",
    apply(ctx) {
      ctx.storage.writeJson("state", {})
    },
  })
  const client = defineClientPlugin((ctx) =>
    ctx.ui.register("topbarPill", {
      id: "test",
      label: ctx.workbench.getSnapshot().locale,
    }),
  )
  expect(host.name).toBe("test")
  expect(client).toBeTypeOf("function")
})
