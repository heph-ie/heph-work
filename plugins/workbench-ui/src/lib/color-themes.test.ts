/** @vitest-environment jsdom */
import type { ResolvedPluginTheme } from "@heph/plugin-sdk/schema"
import { afterEach, expect, it } from "vitest"
import { applyColorTheme, fixedAppearance } from "./color-themes.js"

const themes: ResolvedPluginTheme[] = (["light", "dark"] as const).map(
  (appearance) => ({
    pluginId: "sample",
    id: appearance,
    label: appearance,
    appearance,
    pairId: "auto",
    tokens: { "--bg-canvas": appearance === "light" ? "#fff" : "#000" },
    terminal: { background: "#abc" },
  }),
)
const style = () => document.getElementById("heph-plugin-theme")
afterEach(() => {
  style()?.remove()
})
it("switches both variants in one style element", () => {
  applyColorTheme("pair:sample:auto", "light", themes)
  expect(style()?.textContent).toContain("#fff")
  applyColorTheme("pair:sample:auto", "dark", themes)
  expect(style()?.textContent).toContain("#000")
  expect(document.querySelectorAll("#heph-plugin-theme")).toHaveLength(1)
})
it("pins the selected appearance and drops incompatible colors", () => {
  const id = "theme:sample:dark"
  expect(fixedAppearance(id, themes)).toBe("dark")
  applyColorTheme(id, "dark", themes)
  expect(style()).toBeTruthy()
  expect(applyColorTheme(id, "light", themes).terminalTheme).toBeUndefined()
  expect(style()).toBeNull()
})
it("clears both palettes on uninstall", () => {
  expect(
    applyColorTheme("pair:sample:auto", "dark", themes).terminalTheme
      ?.background,
  ).toBe("#abc")
  expect(
    applyColorTheme("pair:sample:auto", "dark", []).terminalTheme,
  ).toBeUndefined()
  expect(style()).toBeNull()
})
it("checks both property names and values", () => {
  const theme = themes[0]
  if (!theme) throw new Error("Missing light fixture")
  applyColorTheme("theme:sample:light", "light", [
    {
      ...theme,
      tokens: {
        ...theme.tokens,
        ...{ "--bad": "#aaa", "--ink-primary": "red; } body { display:none" },
      },
    },
  ])
  expect(style()?.textContent).toBe(":root { --bg-canvas: #fff; }")
})
