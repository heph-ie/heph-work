// @vitest-environment jsdom
import { afterEach, expect, it, vi } from "vitest"
import {
  DEFAULT_PREFERENCES,
  dispatchDesktopNotification,
  formatClockTime,
  PREFERENCES_STORAGE_KEY,
  playNotificationChime,
  readPreferences,
  writePreferences,
} from "./preferences.js"

afterEach(() => {
  window.localStorage.removeItem(PREFERENCES_STORAGE_KEY)
  vi.unstubAllGlobals()
})

it("defaults missing and malformed preferences", () => {
  expect(readPreferences()).toEqual(DEFAULT_PREFERENCES)
  window.localStorage.setItem(PREFERENCES_STORAGE_KEY, "{")
  expect(readPreferences()).toEqual(DEFAULT_PREFERENCES)
})

it("keeps valid fields when other values are invalid", () => {
  window.localStorage.setItem(
    PREFERENCES_STORAGE_KEY,
    JSON.stringify({
      density: "compact",
      monoFontSize: 20,
      notificationsEnabled: "false",
    }),
  )
  expect(readPreferences()).toEqual({
    ...DEFAULT_PREFERENCES,
    density: "compact",
  })
})

it("round trips device preferences", () => {
  const prefs = {
    ...DEFAULT_PREFERENCES,
    terminalShell: "/bin/zsh",
    notificationSound: false,
  }
  writePreferences(prefs)
  expect(readPreferences()).toEqual(prefs)
})

it("formats local hours in both clock modes", () => {
  const iso = new Date(2026, 0, 1, 15, 5).toISOString()
  expect(formatClockTime(iso, "12h")).toMatch(/^3:05\sPM$/)
  expect(formatClockTime(iso, "24h")).toBe("15:05")
})

it("tolerates missing Web Audio", () => {
  expect(() => playNotificationChime()).not.toThrow()
})

it("only creates desktop notifications with permission", () => {
  const notification = Object.assign(vi.fn(), { permission: "denied" })
  vi.stubGlobal("Notification", notification)
  dispatchDesktopNotification("Needs you", "Review")
  expect(notification).not.toHaveBeenCalled()
  notification.permission = "granted"
  dispatchDesktopNotification("Needs you", "Review", {
    sound: true,
    kind: "warn",
  })
  expect(notification).toHaveBeenCalledWith("Needs you", { body: "Review" })
})
