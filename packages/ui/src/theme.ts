export type ResolvedTheme = "light" | "dark"
export type ThemeMode = ResolvedTheme | "system"

export function resolveTheme(
  mode: ThemeMode,
  systemPrefersDark: boolean,
): ResolvedTheme {
  return mode === "system" ? (systemPrefersDark ? "dark" : "light") : mode
}

const LIGHT_TERMINAL_THEME = {
  background: "#f8f8f9",
  foreground: "#1c1c1e",
  cursor: "#686789",
  cursorAccent: "#f8f8f9",
  selectionBackground: "rgba(104, 103, 137, 0.22)",
  black: "#1c1c1e",
  red: "#b5525c",
  green: "#4b6b47",
  yellow: "#967032",
  blue: "#4e6485",
  magenta: "#686789",
  cyan: "#3e7072",
  white: "#d4d4d8",
  brightBlack: "#71717a",
  brightRed: "#c75d68",
  brightGreen: "#5a7d55",
  brightYellow: "#ab8038",
  brightBlue: "#5e7699",
  brightMagenta: "#7d7ca3",
  brightCyan: "#4d8486",
  brightWhite: "#ffffff",
}

const DARK_TERMINAL_THEME = {
  background: "#141416",
  foreground: "#e4e4e7",
  cursor: "#a8c4c5",
  cursorAccent: "#141416",
  selectionBackground: "rgba(168, 196, 197, 0.25)",
  black: "#18181b",
  red: "#e69a9f",
  green: "#a5bc9b",
  yellow: "#e5d5a3",
  blue: "#9fabb9",
  magenta: "#b8b6d6",
  cyan: "#9bc2c3",
  white: "#e4e4e7",
  brightBlack: "#71717a",
  brightRed: "#f0b2b7",
  brightGreen: "#b9ccb0",
  brightYellow: "#eee2ba",
  brightBlue: "#b7c2ce",
  brightMagenta: "#cdcce6",
  brightCyan: "#b2d3d4",
  brightWhite: "#ffffff",
}

export function resolveTerminalTheme(resolved: ResolvedTheme) {
  return {
    ...(resolved === "dark" ? DARK_TERMINAL_THEME : LIGHT_TERMINAL_THEME),
  }
}
