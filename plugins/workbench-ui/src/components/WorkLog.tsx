import type { DecisionGate, Turn } from "@heph/protocol"
import { ChevronDown, ChevronRight, Shield } from "lucide-react"
import { useState } from "react"
import { useApp } from "../app-context.js"
import { computeTurnDurationMs, formatDurationMs } from "../lib/format.js"
import { formatClockTime } from "../lib/preferences.js"
import {
  type ActivitySegment,
  classifyToolIcon,
  groupConsecutiveTools,
  type ToolTraceSummary,
} from "../lib/turn-segments.js"
import { ThinkingState, toolIcons } from "./ThinkingState.js"

function firstNonEmpty(...values: unknown[]): string | undefined {
  for (const value of values) {
    if (typeof value === "string") {
      const trimmed = value.trim()
      if (trimmed.length > 0) {
        return trimmed
      }
    }
  }
  return undefined
}

function record(value: unknown): Record<string, unknown> {
  return value && typeof value === "object"
    ? (value as Record<string, unknown>)
    : {}
}

function approvalToolId(gate: DecisionGate) {
  const payload = record(gate.payload)
  const request = record(payload.request)
  const tool = record(record(request.raw).toolCall)
  return firstNonEmpty(
    payload.toolCallId,
    payload.tool_call_id,
    tool.toolCallId,
    tool.id,
  )
}

function ApprovalChip({ gate }: { gate: DecisionGate }) {
  const { t, preferences } = useApp()
  const outcome = record(gate.resolution).outcome ?? gate.resolution
  const [label, color] =
    gate.status === "cancelled" || outcome === "cancelled"
      ? [t.cancelled, "text-ink-muted"]
      : outcome === "approved" ||
          outcome === "approve_session" ||
          outcome === "allow_once" ||
          outcome === "allow_always"
        ? [t.approved, "text-m-eucalyptus"]
        : outcome === "rejected" ||
            outcome === "denied" ||
            outcome === "reject_once" ||
            outcome === "reject_always"
          ? [t.denied, "text-m-rose"]
          : [t.resolved, "text-ink-muted"]
  const time = formatClockTime(
    gate.resolvedAt ?? gate.createdAt,
    preferences.timeFormat,
  )
  return (
    <span
      className={`ml-auto inline-flex shrink-0 items-center gap-1 text-[11px] ${color}`}
      data-testid={`tool-approval-chip-${gate.id}`}
      title={`${gate.title} · ${time}`}
    >
      <Shield aria-hidden className="shrink-0" size={12} strokeWidth={1.75} />
      {label}
    </span>
  )
}

function ToolRow({
  tool,
  gates,
  live,
}: {
  tool: ToolTraceSummary
  gates: readonly DecisionGate[]
  live: boolean
}) {
  const { t } = useApp()
  const [open, setOpen] = useState(false)
  const Icon = toolIcons[classifyToolIcon(tool.name)]
  const Chevron = open ? ChevronDown : ChevronRight
  const details = tool.rawInputPreview || tool.resultDetail
  const row = (
    <>
      <Icon
        aria-hidden
        size={13}
        className={`shrink-0 ${tool.status === "failed" ? "text-status-fail-fg" : live && tool.status !== "completed" ? "motion-safe:animate-pulse" : "text-ink-muted"}`}
      />
      <span className="truncate">{tool.name}</span>
      {tool.target ? (
        <span className="truncate font-mono text-ink-muted">{tool.target}</span>
      ) : null}
      {details ? (
        <Chevron aria-hidden size={13} className="shrink-0 text-ink-muted" />
      ) : null}
      {gates.map((gate) => (
        <ApprovalChip key={gate.id} gate={gate} />
      ))}
    </>
  )
  return (
    <div
      className="flex min-w-0 flex-col"
      data-testid={`tool-trace-item-${tool.id}`}
    >
      {details ? (
        <button
          type="button"
          className="flex min-w-0 cursor-pointer items-center gap-1.5 text-left motion-safe:transition-colors hover:text-ink-primary"
          aria-expanded={open}
          onClick={() => setOpen(!open)}
        >
          {row}
        </button>
      ) : (
        <div className="flex min-w-0 items-center gap-1.5">{row}</div>
      )}
      {open ? (
        <div className="my-1 max-h-[240px] overflow-auto rounded-[8px] bg-tray p-2 font-mono text-[11.5px] shadow-[inset_0_0_0_0.5px_var(--border-hairline)]">
          {tool.rawInputPreview ? (
            <>
              <span className="text-ink-muted">{t.input}</span>
              <pre className="whitespace-pre-wrap break-all">
                {tool.rawInputPreview}
              </pre>
            </>
          ) : null}
          {tool.resultDetail ? (
            <>
              <span className="text-ink-muted">{t.output}</span>
              <pre className="whitespace-pre-wrap break-all">
                {tool.resultDetail}
              </pre>
            </>
          ) : null}
        </div>
      ) : null}
    </div>
  )
}

interface WorkLogProps {
  segment: ActivitySegment
  turn: Turn
  isRunning: boolean
  gates: readonly DecisionGate[]
  defaultExpanded: boolean
  allTools?: readonly ToolTraceSummary[]
  disclosure?: Map<string, boolean>
}

export function WorkLog({
  segment,
  turn,
  isRunning,
  gates,
  defaultExpanded,
  allTools,
  disclosure,
}: WorkLogProps) {
  const { t } = useApp()
  const { tools, thinkingText, events, isTail } = segment
  const live = isRunning && isTail
  const key = `${turn.id}:${segment.id}`
  const [manual, setManual] = useState(() => disclosure?.get(key))
  const open = manual ?? defaultExpanded
  function toggle() {
    disclosure?.set(key, !open)
    setManual(!open)
  }
  const Chevron = open ? ChevronDown : ChevronRight
  const thinking = Boolean(thinkingText.trim())
  const active = tools.findLast(
    (tool) => tool.status === "pending" || tool.status === "in_progress",
  )
  const durationMs = computeTurnDurationMs(isTail ? turn : undefined, events)
  const duration = durationMs ? formatDurationMs(durationMs) : null
  const summary = !tools.length
    ? [t.thought, duration]
    : thinking
      ? [
          duration ? t.workedFor(duration) : t.thought,
          t.workedSteps(tools.length + 1),
        ]
      : [t.ranTools(tools.length), duration]
  const byTool = new Map<string, DecisionGate[]>()
  const unmatched: DecisionGate[] = []
  if (open) {
    for (const gate of gates) {
      if (
        gate.turnId !== turn.id ||
        gate.kind !== "permission" ||
        gate.status === "pending"
      )
        continue
      const id = approvalToolId(gate)
      if (allTools && !allTools.some((tool) => tool.id === id))
        unmatched.push(gate)
      else if (id) {
        const matches = byTool.get(id) ?? []
        matches.push(gate)
        byTool.set(id, matches)
      }
    }
  }
  if (!live && !thinking && !tools.length) return null
  return (
    <div data-testid={tools.length ? `tool-trace-${turn.id}` : undefined}>
      {live ? (
        <ThinkingState
          startedAt={turn.createdAt}
          iconKind={active ? classifyToolIcon(active.name) : undefined}
          expanded={open}
          onToggle={thinking || tools.length ? toggle : undefined}
          activeStep={
            active && !open
              ? [active.name, active.target].filter(Boolean).join(" · ")
              : undefined
          }
        />
      ) : (
        <button
          type="button"
          className="flex min-h-6 cursor-pointer items-center gap-1.5 py-0.5 text-[12.5px] text-ink-muted hover:text-ink-primary motion-safe:transition-colors"
          aria-expanded={open}
          onClick={toggle}
        >
          {tools.some((tool) => tool.status === "failed") ? (
            <span
              aria-hidden
              className="size-1.5 rounded-full bg-status-fail-fg"
            />
          ) : null}
          {summary.filter(Boolean).join(" · ")}
          <Chevron aria-hidden size={13} />
        </button>
      )}
      {open ? (
        <div className="ml-1.5 mt-1 border-l border-hairline pl-3 flex flex-col gap-1 text-[12.5px] leading-[1.55] text-ink-secondary">
          {thinking ? (
            <div
              className="max-h-[240px] overflow-y-auto whitespace-pre-wrap break-words"
              data-testid={`thinking-block-${turn.id}`}
            >
              {thinkingText}
            </div>
          ) : null}
          {groupConsecutiveTools(tools).map((group) => {
            const rows = group.tools.map((tool) => (
              <ToolRow
                key={tool.id}
                tool={tool}
                live={live}
                gates={byTool.get(tool.id) ?? []}
              />
            ))
            if (group.kind === "single") return rows
            const Icon = toolIcons[group.kind]
            return (
              <details key={group.tools[0].id}>
                <summary className="flex cursor-pointer list-none items-center gap-1.5 text-ink-muted hover:text-ink-primary motion-safe:transition-colors">
                  <Icon aria-hidden size={13} />
                  {group.kind === "file"
                    ? t.readFilesCount(group.tools.length)
                    : t.searchedCount(group.tools.length)}
                  <ChevronRight
                    aria-hidden
                    size={13}
                    className="in-open:rotate-90"
                  />
                </summary>
                <div className="mt-1 flex flex-col gap-1 pl-4">{rows}</div>
              </details>
            )
          })}
          {unmatched.map((gate) => (
            <div
              key={gate.id}
              className="flex items-center gap-2 text-ink-muted"
            >
              <span className="truncate">{gate.title}</span>
              <ApprovalChip gate={gate} />
            </div>
          ))}
        </div>
      ) : null}
    </div>
  )
}
