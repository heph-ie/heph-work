import type { Turn, TurnEvent } from "@heph/protocol"
import { dictionaryFor, type Locale } from "../i18n/index.js"

/**
 * Formats a non-negative millisecond duration compactly (`240ms`, `1.8s`,
 * `12s`, `1m 5s`). Returns `null` for missing or invalid values.
 */
export function formatDurationMs(ms: number | null | undefined): string | null {
  if (typeof ms !== "number" || !Number.isFinite(ms) || ms < 0) {
    return null
  }
  if (ms < 1000) {
    return `${Math.round(ms)}ms`
  }
  if (ms < 60_000) {
    const raw =
      ms < 10_000 ? (ms / 1000).toFixed(1) : `${Math.round(ms / 1000)}`
    return `${raw.endsWith(".0") ? raw.slice(0, -2) : raw}s`
  }
  const minutes = Math.floor(ms / 60_000)
  const seconds = Math.round((ms % 60_000) / 1000)
  return seconds > 0 ? `${minutes}m ${seconds}s` : `${minutes}m`
}

/**
 * Computes real elapsed milliseconds from a turn's stored `durationMs`,
 * `createdAt -> completedAt`, or event timestamp span. Never invents data.
 */
export function computeTurnDurationMs(
  turn: Turn | undefined,
  events: readonly TurnEvent[],
): number | null {
  if (
    typeof turn?.durationMs === "number" &&
    Number.isFinite(turn.durationMs) &&
    turn.durationMs >= 0
  ) {
    return turn.durationMs
  }
  if (turn?.createdAt && turn.completedAt) {
    const diff = Date.parse(turn.completedAt) - Date.parse(turn.createdAt)
    if (Number.isFinite(diff) && diff >= 0) {
      return diff
    }
  }
  if (events.length >= 2) {
    const first = Date.parse(events[0].createdAt)
    const last = Date.parse(events[events.length - 1].createdAt)
    const diff = last - first
    if (Number.isFinite(diff) && diff >= 0) {
      return diff
    }
  }
  return null
}

/** Extracts an optional real `durationMs` recorded on a single event payload. */
export function readEventDurationMs(
  event: TurnEvent,
  prevTimestampMs: number | null,
): number | null {
  if (event.payload && typeof event.payload === "object") {
    const candidate = (event.payload as { durationMs?: unknown }).durationMs
    if (
      typeof candidate === "number" &&
      Number.isFinite(candidate) &&
      candidate >= 0
    ) {
      return candidate
    }
  }
  if (prevTimestampMs !== null) {
    const cur = Date.parse(event.createdAt)
    const delta = cur - prevTimestampMs
    if (Number.isFinite(delta) && delta >= 0) {
      return delta
    }
  }
  return null
}

/**
 * Formats an ISO timestamp as a compact relative age (`now`, `4m`, `2h`, `3d`
 * or localized `zh-CN` equivalents). Returns `""` on missing/invalid dates.
 */
export function formatRelativeTime(
  iso: string | undefined,
  locale: Locale = "en",
  nowMs: number = Date.now(),
): string {
  if (!iso || !Number.isFinite(nowMs)) {
    return ""
  }
  const ts = Date.parse(iso)
  if (!Number.isFinite(ts)) {
    return ""
  }
  const { relativeTime } = dictionaryFor(locale)
  const diffSec = Math.max(0, Math.floor((nowMs - ts) / 1000))
  if (diffSec < 60) {
    return relativeTime.now
  }
  const diffMin = Math.floor(diffSec / 60)
  if (diffMin < 60) {
    return relativeTime.minutes(diffMin)
  }
  const diffHr = Math.floor(diffMin / 60)
  if (diffHr < 24) {
    return relativeTime.hours(diffHr)
  }
  const diffDay = Math.floor(diffHr / 24)
  return relativeTime.days(diffDay)
}
