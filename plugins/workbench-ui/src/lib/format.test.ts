import { describe, expect, it } from "vitest"
import { formatDurationMs, formatRelativeTime } from "./format.js"

const iso = "2026-12-29T12:00:00.000Z"
const timestamp = Date.parse(iso)

describe("formatRelativeTime", () => {
  it.each([
    [-1_000, "now", "刚刚"],
    [59_999, "now", "刚刚"],
    [60_000, "1m", "1分钟前"],
    [3_599_999, "59m", "59分钟前"],
    [3_600_000, "1h", "1小时前"],
    [86_399_999, "23h", "23小时前"],
    [86_400_000, "1d", "1天前"],
  ] as const)("localizes an age of %i ms", (age, english, chinese) => {
    expect(formatRelativeTime(iso, "en", timestamp + age)).toBe(english)
    expect(formatRelativeTime(iso, "zh-CN", timestamp + age)).toBe(chinese)
  })

  it.each(["en", "zh-CN"] as const)(
    "omits missing or invalid dates in %s",
    (locale) => {
      expect(formatRelativeTime(undefined, locale, timestamp)).toBe("")
      expect(formatRelativeTime("invalid", locale, timestamp)).toBe("")
      expect(formatRelativeTime(iso, locale, Number.NaN)).toBe("")
    },
  )
})

it.each([
  [999, "999ms"],
  [9_950, "10s"],
  [59_499, "59s"],
  [59_500, "1m"],
  [119_499, "1m 59s"],
  [119_500, "2m"],
  [119_600, "2m"],
])("formats %i ms as %s", (ms, expected) => {
  expect(formatDurationMs(ms)).toBe(expected)
})
