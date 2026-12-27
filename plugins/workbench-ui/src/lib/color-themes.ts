import {
  ALLOWED_TERMINAL_THEME_KEYS,
  ALLOWED_THEME_CSS_TOKENS,
  isSafeCssTokenValue,
  type ResolvedPluginTheme,
} from "@heph/plugin-sdk/schema"

type Appearance = ResolvedPluginTheme["appearance"]
export interface AppliedColorTheme {
  terminalTheme: ResolvedPluginTheme["terminal"]
}
export function themeId(theme: ResolvedPluginTheme) {
  return `theme:${theme.pluginId}:${theme.id}`
}
export function pairId(theme: ResolvedPluginTheme) {
  return theme.pairId && `pair:${theme.pluginId}:${theme.pairId}`
}
export function fixedAppearance(
  selection: string,
  themes: readonly ResolvedPluginTheme[],
) {
  return themes.find((theme) => themeId(theme) === selection)?.appearance
}
function safeEntries(
  values: Record<string, string>,
  allowed: readonly string[],
) {
  return Object.entries(values).filter(
    ([key, value]) =>
      allowed.includes(key) &&
      typeof value === "string" &&
      isSafeCssTokenValue(value),
  )
}
export function applyColorTheme(
  selection: string,
  appearance: Appearance,
  themes: readonly ResolvedPluginTheme[],
): AppliedColorTheme {
  const theme = themes.find(
    (item) =>
      item.appearance === appearance &&
      (themeId(item) === selection || pairId(item) === selection),
  )
  const id = "heph-plugin-theme"
  const existing = document.getElementById(id)
  if (!theme) {
    existing?.remove()
    return { terminalTheme: undefined }
  }
  const declarations = safeEntries(theme.tokens, ALLOWED_THEME_CSS_TOKENS)
    .map(([key, value]) => `${key}: ${value};`)
    .join(" ")
  const style = existing ?? document.createElement("style")
  style.id = id
  style.textContent = `:root { ${declarations} }`
  if (!existing) document.head.append(style)
  return {
    terminalTheme:
      theme.terminal &&
      Object.fromEntries(
        safeEntries(theme.terminal, ALLOWED_TERMINAL_THEME_KEYS),
      ),
  }
}

export function themePreview(theme: ResolvedPluginTheme): string[] {
  return [
    theme.tokens["--bg-canvas"],
    theme.tokens["--ink-primary"],
    theme.tokens["--accent-bg"],
  ].filter((color): color is string => !!color)
}
