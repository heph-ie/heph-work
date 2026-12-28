import type { TurnEvent } from "@heph/protocol"
import {
  extractThinkingText,
  type SummarizedToolCall,
  summarizeToolTrace,
} from "./turn-event-format.js"

export type ToolTraceSummary = SummarizedToolCall

export interface ActivitySegment {
  kind: "activity"
  id: string
  events: TurnEvent[]
  thinkingText: string
  tools: ToolTraceSummary[]
  isTail: boolean
}

export type TurnSegment =
  | ActivitySegment
  | { kind: "prose"; id: string; text: string }
  | { kind: "error"; id: string; message: string }

export function projectTurnSegments(
  events: readonly TurnEvent[],
): TurnSegment[] {
  const segments: TurnSegment[] = []
  let activity: TurnEvent[] = []
  let prose = ""
  let proseId = ""

  function flushActivity(isTail: boolean) {
    const first = activity[0]
    if (!first) return
    segments.push({
      kind: "activity",
      id: first.id,
      events: activity,
      thinkingText: extractThinkingText(activity),
      tools: summarizeToolTrace(activity),
      isTail,
    })
    activity = []
  }

  function flushProse() {
    if (prose.trim()) {
      flushActivity(false)
      segments.push({ kind: "prose", id: proseId, text: prose })
    }
    prose = ""
  }

  for (const event of [...events].sort((a, b) => a.sequence - b.sequence)) {
    const payload = event.payload as {
      text?: unknown
      message?: unknown
    } | null
    switch (event.kind) {
      case "text_delta":
        if (typeof payload?.text === "string") {
          if (!prose) proseId = event.id
          prose += payload.text
        }
        break
      case "thinking":
      case "tool_call":
      case "tool_result":
        flushProse()
        activity.push(event)
        break
      case "error":
        flushProse()
        flushActivity(false)
        segments.push({
          kind: "error",
          id: event.id,
          message:
            typeof payload?.message === "string"
              ? payload.message
              : "Turn failed",
        })
        break
    }
  }
  flushProse()
  flushActivity(true)
  return segments
}

export type ToolIconKind =
  "file" | "edit" | "terminal" | "search" | "web" | "mcp" | "tool"

export function classifyToolIcon(toolName: string): ToolIconKind {
  const name = toolName
    .trim()
    .replace(/([a-z])([A-Z])/g, "$1 $2")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, " ")
  if (/^mcp\b/.test(name)) return "mcp"
  if (/^(web|fetch|browser|browse|url|http|open url)\b/.test(name)) return "web"
  if (
    /^(bash|shell|terminal|exec|execute|run|command|cmd|power ?shell|zsh|sh|write stdin)\b/.test(
      name,
    )
  )
    return "terminal"
  if (
    /^(edit|file edit|file write|write|multi ?edit|patch|apply patch|replace|create|delete|move|rename|update|notebook edit)\b/.test(
      name,
    )
  )
    return "edit"
  if (
    /^(grep|glob|search|find|rg|ripgrep|list|ls|explore|file search|code ?base search)\b/.test(
      name,
    )
  )
    return "search"
  if (/^(file|read|cat|view|open|show)\b/.test(name)) return "file"
  return "tool"
}

export interface ToolGroup {
  kind: "single" | "file" | "search"
  tools: ToolTraceSummary[]
}

export function groupConsecutiveTools(
  tools: readonly ToolTraceSummary[],
): ToolGroup[] {
  const groups: ToolGroup[] = []
  let i = 0
  while (i < tools.length) {
    const first = tools[i]
    const kind = classifyToolIcon(first.name)
    const start = i++
    if (
      first.status === "completed" &&
      (kind === "file" || kind === "search")
    ) {
      while (
        tools[i]?.status === "completed" &&
        classifyToolIcon(tools[i].name) === kind
      )
        i++
      if (i - start > 1) {
        groups.push({ kind, tools: tools.slice(start, i) })
        continue
      }
    }
    groups.push({ kind: "single", tools: [first] })
  }
  return groups
}
