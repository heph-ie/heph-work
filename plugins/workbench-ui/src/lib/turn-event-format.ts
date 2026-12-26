import type { TurnEvent } from "@heph/protocol"

export type ToolEntryStatus = "pending" | "in_progress" | "completed" | "failed"

export interface SummarizedToolCall {
  id: string
  name: string
  target: string | null
  status: ToolEntryStatus
  resultExcerpt: string | null
  rawInputPreview: string | null
  resultDetail: string | null
}

const MAX_INPUT_PREVIEW = 2000
const MAX_RESULT_DETAIL = 4000

export interface SummarizedActivityEvent {
  title: string
  detail: string | null
}

const STATUS_RANK: Record<ToolEntryStatus, number> = {
  pending: 0,
  in_progress: 1,
  completed: 2,
  failed: 3,
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
}

function firstNonEmptyString(...values: unknown[]): string | null {
  for (const value of values) {
    if (typeof value === "string") {
      const trimmed = value.trim()
      if (trimmed.length > 0) {
        return trimmed
      }
    }
  }
  return null
}

function firstLine(value: unknown, maxLen = 120): string | null {
  if (typeof value !== "string") {
    return null
  }
  const line = value
    .split(/\r?\n/)
    .map((part) => part.trim())
    .find((part) => part.length > 0)
  if (!line) {
    return null
  }
  return line.length > maxLen ? `${line.slice(0, maxLen - 1)}…` : line
}

export function shortenPath(raw: string): string {
  const trimmed = raw.trim()
  if (trimmed.length === 0) {
    return ""
  }
  const segments = trimmed.split(/[/\\]+/).filter((seg) => seg.length > 0)
  if (segments.length > 2) {
    return segments.slice(-2).join("/")
  }
  return trimmed
}

function extractExplicitToolName(
  payload: Record<string, unknown>,
): string | null {
  return firstNonEmptyString(payload.tool, payload.title, payload.name)
}

function extractToolName(payload: Record<string, unknown>): string | null {
  return extractExplicitToolName(payload) ?? firstNonEmptyString(payload.kind)
}

function extractTarget(
  payload: Record<string, unknown>,
  includeSummary: boolean,
): string | null {
  const locations = Array.isArray(payload.locations) ? payload.locations : []
  const firstLocation = locations.find(isRecord)
  const locationPath = firstNonEmptyString(firstLocation?.path)
  if (locationPath) {
    return shortenPath(locationPath)
  }

  const rawInput = isRecord(payload.rawInput) ? payload.rawInput : undefined
  if (rawInput) {
    const command = firstLine(
      firstNonEmptyString(rawInput.command, rawInput.cmd),
    )
    if (command) {
      return command
    }
    const inputPath = firstNonEmptyString(rawInput.path, rawInput.file_path)
    if (inputPath) {
      return shortenPath(inputPath)
    }
    const query = firstLine(
      firstNonEmptyString(rawInput.pattern, rawInput.query),
    )
    if (query) {
      return query
    }
  }

  if (includeSummary) {
    return firstLine(payload.summary)
  }
  return null
}

function extractContentText(payload: Record<string, unknown>): string | null {
  const content = Array.isArray(payload.content) ? payload.content : []
  const firstItem = content[0]
  if (isRecord(firstItem) && isRecord(firstItem.content)) {
    return firstLine(firstItem.content.text)
  }
  return null
}

function truncateText(text: string, maxLen: number): string {
  return text.length > maxLen ? `${text.slice(0, maxLen - 1)}…` : text
}

function formatStructuredValue(value: unknown): string | null {
  if (typeof value === "string") {
    return value.trim().length > 0 ? value : null
  }
  if (Array.isArray(value) || isRecord(value)) {
    try {
      const serialized = JSON.stringify(value, null, 2)
      return serialized.trim().length > 0 ? serialized : null
    } catch {
      return null
    }
  }
  return null
}

function extractRawInputPreview(
  payload: Record<string, unknown>,
): string | null {
  const formatted = formatStructuredValue(payload.rawInput)
  return formatted ? truncateText(formatted, MAX_INPUT_PREVIEW) : null
}

function extractResultDetail(
  payload: Record<string, unknown>,
  includeSummary: boolean,
): string | null {
  const content = Array.isArray(payload.content) ? payload.content : []
  const parts: string[] = []
  for (const item of content) {
    if (!isRecord(item)) {
      continue
    }
    if (isRecord(item.content) && typeof item.content.text === "string") {
      parts.push(item.content.text)
    } else if (typeof item.text === "string") {
      parts.push(item.text)
    }
  }
  const joined = parts.join("\n")
  if (joined.trim().length > 0) {
    return truncateText(joined, MAX_RESULT_DETAIL)
  }
  const rawOutput = formatStructuredValue(payload.rawOutput)
  if (rawOutput) {
    return truncateText(rawOutput, MAX_RESULT_DETAIL)
  }
  if (
    includeSummary &&
    typeof payload.summary === "string" &&
    payload.summary.trim().length > 0
  ) {
    return truncateText(payload.summary, MAX_RESULT_DETAIL)
  }
  return null
}

function pickRicher(prev: string | null, next: string | null): string | null {
  if (next === null) {
    return prev
  }
  if (prev === null) {
    return next
  }
  return next.length >= prev.length ? next : prev
}

function extractResultExcerpt(
  payload: Record<string, unknown>,
  includeSummary: boolean,
): string | null {
  return (
    extractContentText(payload) ??
    (includeSummary ? firstLine(payload.summary) : null)
  )
}

function statusFromEvent(
  event: TurnEvent,
  payload: Record<string, unknown>,
): ToolEntryStatus {
  const rawStatus = firstNonEmptyString(payload.status)
  if (rawStatus === "failed") {
    return "failed"
  }
  if (event.kind === "tool_result" || rawStatus === "completed") {
    return "completed"
  }
  if (rawStatus === "in_progress") {
    return "in_progress"
  }
  return "pending"
}

function mergeStatus(
  prev: ToolEntryStatus,
  next: ToolEntryStatus,
): ToolEntryStatus {
  return STATUS_RANK[next] > STATUS_RANK[prev] ? next : prev
}

/**
 * Merges ACP tool events sharing `payload.toolCallId` into structured rows
 * while preserving pairing for mock `{ tool, summary }` events without an id.
 */
export function summarizeToolTrace(
  events: readonly TurnEvent[],
): SummarizedToolCall[] {
  const ordered = [...events]
    .filter((e) => e.kind === "tool_call" || e.kind === "tool_result")
    .sort((a, b) => a.sequence - b.sequence)

  const entries: SummarizedToolCall[] = []
  const byId = new Map<string, SummarizedToolCall>()
  const untagged = new Set<SummarizedToolCall>()

  for (const event of ordered) {
    const payload = isRecord(event.payload) ? event.payload : {}
    const toolCallId = firstNonEmptyString(payload.toolCallId)
    const explicitName = extractExplicitToolName(payload)
    const fullName = extractToolName(payload)
    const eventStatus = statusFromEvent(event, payload)
    const target = extractTarget(
      payload,
      toolCallId === null && event.kind === "tool_call",
    )
    const excerpt = extractResultExcerpt(payload, event.kind === "tool_result")
    const rawInputPreview = extractRawInputPreview(payload)
    const resultDetail = extractResultDetail(
      payload,
      event.kind === "tool_result",
    )

    if (toolCallId !== null) {
      const existing = byId.get(toolCallId)
      if (existing) {
        if (explicitName) {
          existing.name = explicitName
        } else if (existing.name === "tool" && fullName) {
          existing.name = fullName
        }
        if (target) {
          existing.target = target
        }
        if (excerpt) {
          existing.resultExcerpt = excerpt
        }
        existing.rawInputPreview = pickRicher(
          existing.rawInputPreview,
          rawInputPreview,
        )
        existing.resultDetail = pickRicher(existing.resultDetail, resultDetail)
        existing.status = mergeStatus(existing.status, eventStatus)
      } else {
        const entry: SummarizedToolCall = {
          id: toolCallId,
          name: fullName ?? "tool",
          target,
          status: eventStatus,
          resultExcerpt: excerpt,
          rawInputPreview,
          resultDetail,
        }
        byId.set(toolCallId, entry)
        entries.push(entry)
      }
      continue
    }

    if (event.kind === "tool_result") {
      const match = [...entries]
        .reverse()
        .find(
          (entry) =>
            untagged.has(entry) &&
            entry.status !== "completed" &&
            entry.status !== "failed" &&
            (!fullName || entry.name === fullName),
        )
      if (match) {
        if (target && !match.target) {
          match.target = target
        }
        if (excerpt) {
          match.resultExcerpt = excerpt
        }
        match.rawInputPreview = pickRicher(
          match.rawInputPreview,
          rawInputPreview,
        )
        match.resultDetail = pickRicher(match.resultDetail, resultDetail)
        match.status = mergeStatus(match.status, eventStatus)
        continue
      }
    }

    const entry: SummarizedToolCall = {
      id: event.id,
      name: fullName ?? "tool",
      target:
        target ??
        (event.kind === "tool_result" ? firstLine(payload.summary) : null),
      status: eventStatus,
      resultExcerpt: excerpt,
      rawInputPreview,
      resultDetail,
    }
    if (event.kind === "tool_call") {
      untagged.add(entry)
    }
    entries.push(entry)
  }

  return entries
}

/**
 * Extracts concise `{ title, detail }` text from any recorded `TurnEvent`
 * without duplicating tool names like `read` as both title and detail.
 */
export function summarizeActivityEvent(
  event: TurnEvent,
): SummarizedActivityEvent {
  const payload = isRecord(event.payload) ? event.payload : {}
  const contentObjText = isRecord(payload.content)
    ? firstNonEmptyString(payload.content.text)
    : null

  if (event.kind === "thinking") {
    return {
      title: "thinking",
      detail: firstLine(contentObjText ?? payload.text ?? payload.summary, 240),
    }
  }

  if (event.kind === "tool_call" || event.kind === "tool_result") {
    const title = extractToolName(payload) ?? event.kind
    const rawDetail =
      extractTarget(payload, false) ??
      extractContentText(payload) ??
      firstLine(payload.summary)
    const detail =
      rawDetail && rawDetail.toLowerCase() !== title.toLowerCase()
        ? rawDetail
        : null
    return { title, detail }
  }

  if (event.kind === "diff") {
    const rawFile = firstNonEmptyString(payload.path, payload.file)
    const shortFile = rawFile ? shortenPath(rawFile) : null
    const summary = firstLine(payload.summary ?? payload.message)
    const detail =
      summary && summary !== rawFile && summary !== shortFile ? summary : null
    return { title: shortFile ?? "diff", detail }
  }

  if (event.kind === "plan_step") {
    return {
      title: "plan_step",
      detail: firstLine(
        payload.summary ??
          payload.text ??
          payload.title ??
          payload.message ??
          contentObjText,
      ),
    }
  }

  if (event.kind === "error") {
    return {
      title: "error",
      detail: firstLine(
        payload.message ?? payload.summary ?? payload.text ?? contentObjText,
        240,
      ),
    }
  }

  return {
    title: event.kind,
    detail: firstLine(payload.text ?? payload.summary ?? payload.message),
  }
}

/**
 * Joins streamed `thinking` event text chunks ordered by `sequence`.
 */
export function extractThinkingText(events: readonly TurnEvent[]): string {
  return [...events]
    .filter((event) => event.kind === "thinking")
    .sort((a, b) => a.sequence - b.sequence)
    .map((event) => {
      const payload = isRecord(event.payload) ? event.payload : {}
      if (
        isRecord(payload.content) &&
        typeof payload.content.text === "string"
      ) {
        return payload.content.text
      }
      return typeof payload.text === "string" ? payload.text : ""
    })
    .join("")
}
