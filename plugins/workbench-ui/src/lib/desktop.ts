interface DesktopBridge {
  platform?: string
  isDesktop?: boolean
}

/**
 * True when rendered inside the macOS Electron desktop shell, where native
 * traffic lights are inset into the top canvas strip (`titleBarStyle: "hiddenInset"`).
 * Checks the preload bridge first and falls back to the Electron macOS UA string.
 */
export function isMacDesktop(): boolean {
  const bridge = (globalThis as { __HEPH_DESKTOP__?: DesktopBridge })
    .__HEPH_DESKTOP__
  if (bridge !== undefined) {
    return bridge.isDesktop === true && bridge.platform === "darwin"
  }
  const ua = typeof navigator !== "undefined" ? (navigator.userAgent ?? "") : ""
  return ua.includes("Electron/") && ua.includes("Macintosh")
}
