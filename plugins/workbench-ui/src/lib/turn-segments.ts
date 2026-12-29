import type { DecisionGate, TurnEvent } from "@heph/protocol"
import { providerSubagentOf } from "./provider-subagents.js"
import { providerText } from "./provider-text.js"
import { asRecord } from "./record.js"
import {
  approvalToolId,
  classifyToolIcon,
  collectToolCalls,
  describeTool,
  extractThinkingText,
  type SummarizedToolCall,
  type ToolTraceSummary,
  toolCardPayload,
} from "./turn-event-format.js"

export {
  classifyToolIcon,
  type ToolIconKind,
  type ToolTraceSummary,
} from "./turn-event-format.js"

export interface ActivitySegment {
  kind: "activity"
  id: string
  events: TurnEvent[]
  thinkingText: string
  tools: ToolTraceSummary[]
  isTail: boolean
  endedAt?: string
}

export type TurnSegment =
  | ActivitySegment
  | { kind: "plugin"; id: string; tool: SummarizedToolCall }
  | { kind: "prose"; id: string; text: string }
  | { kind: "error"; id: string; message: string }

interface SegmentOptions {
  threadId?: string
  gates?: readonly DecisionGate[]
  pluginToolNames?: ReadonlySet<string>
  boundaries?: readonly string[]
}

function isolate(tool: ToolTraceSummary, gates: Set<string>) {
  return (
    tool.icon === "edit" ||
    tool.status === "failed" ||
    gates.has(tool.id) ||
    /^(ask_?(user_?question|parent|human_?gate)|request_?user_?input|handoff|fork(_?thread)?|compact|context_?(handoff|compaction))(?:$|[: (])/i.test(
      tool.action ?? tool.name,
    )
  )
}

export function projectTurnSegments(
  events: readonly TurnEvent[],
  {
    threadId,
    gates = [],
    pluginToolNames,
    boundaries = [],
  }: SegmentOptions = {},
): TurnSegment[] {
  const ordered = [...events].sort((a, b) => a.sequence - b.sequence)
  const gateTools = new Set<string>()
  const cuts = boundaries.map((s) => Date.parse(s))
  for (const gate of gates) {
    if (gate.turnId !== ordered[0]?.turnId) continue
    const id = approvalToolId(gate)
    if (id) gateTools.add(id)
    cuts.push(Date.parse(gate.createdAt))
    if (gate.resolvedAt) cuts.push(Date.parse(gate.resolvedAt))
  }
  const times = cuts.filter(Number.isFinite).sort((a, b) => a - b)
  let nextCut = 0

  const starts = new Map<string, ToolTraceSummary>()
  const hidden = new Set<string>()
  const plugins = new Map<string, SummarizedToolCall>()
  const isolated = new Set<string>()
  for (const call of collectToolCalls(ordered)) {
    if (providerSubagentOf(call.payload, threadId)) {
      for (const e of call.events) hidden.add(e.id)
      continue
    }
    const tool = describeTool(call)
    if (pluginToolNames?.has(tool.name)) {
      plugins.set(call.events[0].id, toolCardPayload(tool))
      for (const e of call.events) hidden.add(e.id)
      continue
    }
    starts.set(call.events[0].id, tool)
    if (isolate(tool, gateTools))
      for (const e of call.events) isolated.add(e.id)
  }

  const segments: TurnSegment[] = []
  let activity: TurnEvent[] = []
  let tools: ToolTraceSummary[] = []
  let prose = ""
  let proseId = ""
  let speaker: unknown

  function flushActivity(isTail: boolean, endedAt?: string) {
    const first = activity[0]
    if (!first) return
    segments.push({
      kind: "activity",
      id: first.id,
      events: activity,
      thinkingText: providerText(extractThinkingText(activity)),
      tools,
      isTail,
      endedAt,
    })
    activity = []
    tools = []
  }

  function flushProse() {
    if (prose.trim()) segments.push({ kind: "prose", id: proseId, text: prose })
    prose = ""
  }

  function boundary(endedAt: string) {
    flushProse()
    flushActivity(false, endedAt)
  }

  for (const event of ordered) {
    const p = asRecord(event.payload)
    const author = p.agentProfileId ?? p.speakerId ?? p.authorId
    const timestamp = Date.parse(event.createdAt)
    if (timestamp >= times[nextCut]) {
      boundary(new Date(times[nextCut]).toISOString())
      while (timestamp >= times[nextCut]) nextCut++
    }
    if (author && speaker && author !== speaker) boundary(event.createdAt)
    speaker = author ?? speaker
    if (hidden.has(event.id) || p.notice || event.kind === "diff") {
      boundary(event.createdAt)
      const tool = plugins.get(event.id)
      if (tool) segments.push({ kind: "plugin", id: event.id, tool })
      continue
    }
    switch (event.kind) {
      case "text_delta":
        if (typeof p.text === "string") {
          if (!prose) proseId = event.id
          prose += p.text
          if (prose.trim()) flushActivity(false, event.createdAt)
        }
        break
      case "thinking":
      case "tool_call":
      case "tool_result": {
        flushProse()
        const tool = starts.get(event.id)
        const previous = activity.at(-1)
        if (
          previous &&
          (isolated.has(previous.id) || isolated.has(event.id)) &&
          (tool ||
            event.kind === "thinking" ||
            asRecord(previous.payload).toolCallId !== p.toolCallId)
        ) {
          flushActivity(false, event.createdAt)
        }
        if (tool) tools.push(tool)
        if (
          tool ||
          event.kind === "thinking" ||
          (activity.length && tools.some((t) => t.id === p.toolCallId))
        )
          activity.push(event)
        break
      }
      case "error":
        boundary(event.createdAt)
        segments.push({
          kind: "error",
          id: event.id,
          message: typeof p.message === "string" ? providerText(p.message) : "",
        })
        break
    }
  }
  flushProse()
  flushActivity(true)
  return segments
}

export interface ToolGroup {
  kind: "single" | "file" | "search" | "web"
  tools: ToolTraceSummary[]
}

export function groupConsecutiveTools(
  tools: readonly ToolTraceSummary[],
): ToolGroup[] {
  const groups: ToolGroup[] = []
  let i = 0
  while (i < tools.length) {
    const first = tools[i]
    const kind = first.icon ?? classifyToolIcon(first.name)
    const start = i++
    if (
      first.status === "completed" &&
      (kind === "file" || kind === "search" || kind === "web")
    ) {
      while (
        tools[i]?.status === "completed" &&
        (tools[i].icon ?? classifyToolIcon(tools[i].name)) === kind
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
