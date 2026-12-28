import { TypedStorage } from "./async-resource.js"

export const PREFERENCES_STORAGE_KEY = "heph.preferences.v1"

export type UiDensity = "compact" | "default" | "comfortable"
export type MonoFontSize = 12 | 13 | 14 | 15
export type SendKeyBehavior = "enter" | "mod-enter"
export type ToolTraceDefault = "collapsed" | "expanded"
export type TimeFormat = "12h" | "24h"

export interface DevicePreferences {
  colorTheme: string
  density: UiDensity
  monoFontSize: MonoFontSize
  sendKey: SendKeyBehavior
  toolTraceDefault: ToolTraceDefault
  timeFormat: TimeFormat
  terminalShell: string
  defaultAgentPresetId: string
  notificationsEnabled: boolean
  notifyNeedsYou: boolean
  notifyTurnDone: boolean
  notifySubagentFail: boolean
  notificationSound: boolean
  dockBadgeEnabled: boolean
}

export const DEFAULT_PREFERENCES: DevicePreferences = {
  colorTheme: "default",
  density: "default",
  monoFontSize: 13,
  sendKey: "enter",
  toolTraceDefault: "collapsed",
  timeFormat: "12h",
  terminalShell: "",
  defaultAgentPresetId: "",
  notificationsEnabled: true,
  notifyNeedsYou: true,
  notifyTurnDone: true,
  notifySubagentFail: true,
  notificationSound: true,
  dockBadgeEnabled: true,
}

const choices: Record<string, readonly unknown[]> = {
  density: ["compact", "default", "comfortable"],
  monoFontSize: [12, 13, 14, 15],
  sendKey: ["enter", "mod-enter"],
  toolTraceDefault: ["collapsed", "expanded"],
  timeFormat: ["12h", "24h"],
}

export function readPreferences(): DevicePreferences {
  const prefs = { ...DEFAULT_PREFERENCES }
  return TypedStorage.get(
    PREFERENCES_STORAGE_KEY,
    (raw) => {
      const stored = JSON.parse(raw)
      for (const [key, fallback] of Object.entries(prefs)) {
        const value = stored?.[key]
        if (
          typeof value === typeof fallback &&
          (!choices[key] || choices[key].includes(value))
        ) {
          Object.assign(prefs, { [key]: value })
        }
      }
      return prefs
    },
    prefs,
  )
}

export function writePreferences(prefs: DevicePreferences): void {
  TypedStorage.set(PREFERENCES_STORAGE_KEY, JSON.stringify(prefs))
}

export function formatClockTime(iso: string, timeFormat: TimeFormat): string {
  const date = new Date(iso)
  if (Number.isNaN(date.getTime())) return ""
  return date.toLocaleTimeString("en-US", {
    hour: timeFormat === "12h" ? "numeric" : "2-digit",
    minute: "2-digit",
    hourCycle: timeFormat === "12h" ? "h12" : "h23",
  })
}

type ChimeKind = "info" | "warn" | "fail"
const notes = { info: [523, 659], warn: [587, 523], fail: [440, 330] }
let audio: AudioContext | undefined

export function playNotificationChime(kind: ChimeKind = "info"): void {
  if (typeof AudioContext === "undefined") return
  try {
    audio ??= new AudioContext()
    const context = audio
    if (context.state === "suspended") void context.resume().catch(() => {})
    const now = context.currentTime
    notes[kind].forEach((frequency, index) => {
      const start = now + index * 0.08
      const oscillator = context.createOscillator()
      const gain = context.createGain()
      oscillator.type = "sine"
      oscillator.frequency.value = frequency
      gain.gain.setValueAtTime(0, start)
      gain.gain.linearRampToValueAtTime(0.08, start + 0.01)
      gain.gain.exponentialRampToValueAtTime(0.0001, start + 0.1)
      oscillator.connect(gain).connect(context.destination)
      oscillator.start(start)
      oscillator.stop(start + 0.1)
    })
  } catch {
    // Web Audio may be unavailable in embedded browsers.
  }
}

// AppProvider also supports standalone views. While the shell is mounted,
// its routed live events take precedence over provider snapshot alerts.
let liveNotificationOwners = 0
export function claimLiveNotifications() {
  liveNotificationOwners++
  return () => {
    liveNotificationOwners--
  }
}

export function dispatchDesktopNotification(
  title: string,
  body: string,
  opts?: { sound?: boolean; kind?: ChimeKind },
): void {
  if (
    liveNotificationOwners ||
    (typeof document !== "undefined" && !document.hidden && document.hasFocus())
  )
    return
  if (opts?.sound) playNotificationChime(opts.kind)
  try {
    if (
      typeof Notification !== "undefined" &&
      Notification.permission === "granted"
    ) {
      new Notification(title, { body })
    }
  } catch {
    // Some browsers expose Notification but disallow its constructor.
  }
}
