import type { MainRoute } from "../routes.js"

export type NotificationRoute = Extract<
  MainRoute,
  { kind: "channel" | "needs-you" }
>

export interface HephDesktopBridge {
  notify?: (payload: {
    title: string
    body: string
    silent: boolean
    route: NotificationRoute
  }) => Promise<void>
  setBadgeCount?: (count: number) => Promise<void>
  bounceDock?: () => Promise<void>
  onNotificationClick?: (
    listener: (payload: { route: NotificationRoute }) => void,
  ) => () => void
  getPathForFile?: (file: File) => string
  restartDaemon?: () => Promise<void>
  platform?: string
  isDesktop?: boolean
}

/**
 * True when rendered inside the macOS Electron desktop shell, where native
 * traffic lights are inset into the top canvas strip (`titleBarStyle: "hiddenInset"`).
 * Checks the preload bridge first and falls back to the Electron macOS UA string.
 */
export function isMacDesktop(): boolean {
  const bridge = getDesktopBridge()
  if (bridge !== undefined) {
    return bridge.isDesktop === true && bridge.platform === "darwin"
  }
  const ua = typeof navigator !== "undefined" ? (navigator.userAgent ?? "") : ""
  return ua.includes("Electron/") && ua.includes("Macintosh")
}

export function getDesktopBridge(): HephDesktopBridge | undefined {
  return (globalThis as { __HEPH_DESKTOP__?: HephDesktopBridge })
    .__HEPH_DESKTOP__
}
