import type { DecisionGate, Turn } from "@heph/protocol"
import { ChevronDown, ChevronRight, Shield } from "lucide-react"
import { useState } from "react"
import { useApp } from "../app-context.js"
import { useStore } from "../hooks.js"
import type { Dictionary } from "../i18n/index.js"
import { formatDurationMs } from "../lib/format.js"
import { permissionDetails } from "../lib/permission-details.js"
import { formatClockTime } from "../lib/preferences.js"
import { providerText } from "../lib/provider-text.js"
import { asRecord, firstNonBlank } from "../lib/record.js"
import { approvalToolId, denied } from "../lib/turn-event-format.js"
import {
  type ActivitySegment,
  classifyToolIcon,
  groupConsecutiveTools,
  type ToolGroup,
  type ToolTraceSummary,
} from "../lib/turn-segments.js"
import { ThinkingState } from "./ThinkingState.js"
import {
  ApprovalChip,
  ExploreGroup,
  exploreSummary,
  type FileContext,
  ToolRow,
  toolLabel,
} from "./ToolRows.js"

interface WorkLogProps extends Omit<FileContext, "threadId"> {
  segment: ActivitySegment
  turn: Turn
  isRunning: boolean
  gates: readonly DecisionGate[]
  defaultExpanded: boolean
  allTools?: readonly ToolTraceSummary[]
  showUnmatched?: boolean
  disclosure?: Map<string, boolean>
  paused?: boolean
  hasPendingGate?: boolean
}

function summaryText(
  t: Dictionary,
  segment: ActivitySegment,
  groups: ToolGroup[],
  completedAt?: string,
) {
  const { events, thinkingText } = segment
  const start = events[0]?.createdAt
  const end =
    segment.endedAt ??
    (segment.isTail ? completedAt : undefined) ??
    events.at(-1)?.createdAt
  const elapsed = start && end ? Date.parse(end) - Date.parse(start) : 0
  const duration = elapsed > 0 ? formatDurationMs(elapsed) : undefined
  const summary: string[] = []
  if (thinkingText.trim())
    summary.push(duration ? t.workedFor(duration) : t.thought)
  let commands = 0
  let other = 0
  for (const group of groups) {
    const tool = group.tools[0]
    const icon = tool.icon ?? classifyToolIcon(tool.name)
    if (group.kind !== "single") summary.push(exploreSummary(t, group))
    else if (icon === "terminal") commands++
    else if (icon === "file" && tool.path) summary.push(t.readFilesCount(1))
    else other++
  }
  if (commands) summary.push(t.ranCommands(commands))
  if (other) summary.push(t.ranTools(other))
  if (!thinkingText.trim() && duration) summary.push(duration)
  return summary.join(" · ")
}

export function WorkLog(props: WorkLogProps) {
  const { turn, segment } = props
  const id = `${turn.threadId}:${turn.id}:${segment.id}`
  return <ActivityLog key={id} {...props} disclosureKey={id} />
}

function ActivityLog({
  segment,
  turn,
  isRunning,
  gates,
  defaultExpanded,
  allTools = segment.tools,
  showUnmatched = true,
  disclosure,
  disclosureKey,
  paused,
  hasPendingGate = gates.some((gate) => gate.status === "pending"),
  workspaceId,
  channelId,
  worktreePath,
}: WorkLogProps & { disclosureKey: string }) {
  const { t, stores } = useApp()
  const workspaces = useStore(stores.workspace)
  const { tools, thinkingText, isTail } = segment
  const [manual, setManual] = useState(() => disclosure?.get(disclosureKey))
  const open = manual ?? defaultExpanded
  function toggle() {
    disclosure?.set(disclosureKey, !open)
    setManual(!open)
  }
  const waiting =
    paused ??
    (turn.status === "waiting_gate" ||
      gates.some((g) => g.turnId === turn.id && g.status === "pending"))
  const live = isTail && (isRunning || waiting) && !(waiting && hasPendingGate)
  const thinking = Boolean(thinkingText.trim())
  const scope = {
    threadId: turn.threadId,
    channelId,
    workspaceId,
    worktreePath:
      worktreePath ?? workspaces.find((w) => w.id === workspaceId)?.rootPath,
  }
  const byTool = new Map<string, DecisionGate[]>()
  const unmatched: DecisionGate[] = []
  for (const gate of gates) {
    if (gate.turnId !== turn.id || gate.status === "pending") continue
    const id = approvalToolId(gate)
    if (showUnmatched && !allTools.some((tool) => tool.id === id))
      unmatched.push(gate)
    else if (id) {
      const matches = byTool.get(id) ?? []
      matches.push(gate)
      byTool.set(id, matches)
    }
  }

  // Never bury a failure or edit. A single command or invocation also has its
  // own compact header, so it needs only one disclosure to reach the details.
  function standalone(tool: ToolTraceSummary) {
    const icon = tool.icon ?? classifyToolIcon(tool.name)
    return (
      tool.status === "failed" ||
      icon === "edit" ||
      (!thinking &&
        tools.length === 1 &&
        (icon === "terminal" ||
          icon === "mcp" ||
          icon === "tool" ||
          !!tool.path ||
          !!tool.query))
    )
  }
  const rows = tools.map((tool) => {
    const gate = byTool.get(tool.id)?.find(denied)
    if (!gate || tool.status === "failed" || tool.status === "completed")
      return tool
    const reason = asRecord(gate.resolution).reason
    return {
      ...tool,
      status: "failed" as const,
      blocked: true,
      reason:
        typeof reason === "string"
          ? providerText(reason).slice(0, 120)
          : t.denied,
    }
  })
  const groups = groupConsecutiveTools(rows)
  // Receipts must remain visible even with a collapsed activity summary.
  function pinned(group: ToolGroup) {
    return (
      standalone(group.tools[0]) ||
      group.tools.some((tool) => byTool.has(tool.id))
    )
  }
  const folded = groups.filter((group) => !pinned(group))
  const collapsible = !!(thinking || folded.length)
  const active = rows.findLast(
    (tool) => tool.status === "pending" || tool.status === "in_progress",
  )
  const Chevron = open ? ChevronDown : ChevronRight
  if (!live && !thinking && !tools.length && !unmatched.length) return null
  return (
    <div
      className="flex min-w-0 flex-col gap-0.5 text-[12.5px] leading-[1.55] text-ink-secondary"
      data-testid={tools.length ? `tool-trace-${turn.id}` : undefined}
    >
      {live ? (
        <ThinkingState
          startedAt={segment.events[0]?.createdAt}
          paused={waiting}
          iconKind={
            active ? (active.icon ?? classifyToolIcon(active.name)) : undefined
          }
          expanded={open}
          onToggle={collapsible ? toggle : undefined}
          activeStep={
            active && !standalone(active) && !open
              ? [toolLabel(active), active.command ? null : active.target]
                  .filter(Boolean)
                  .join(" · ")
              : undefined
          }
        />
      ) : collapsible ? (
        <button
          type="button"
          className="flex min-h-6 min-w-0 cursor-pointer items-center gap-1.5 py-0.5 text-ink-muted hover:text-ink-primary motion-safe:transition-colors"
          aria-expanded={open}
          onClick={toggle}
        >
          <Chevron aria-hidden size={13} className="shrink-0" />
          <span className="truncate">
            {summaryText(t, segment, folded, turn.completedAt)}
          </span>
        </button>
      ) : null}
      {open && thinking ? (
        <div
          className="ml-1.5 max-h-[240px] overflow-y-auto whitespace-pre-wrap break-words border-l-[0.5px] border-hairline pl-3"
          data-testid={`thinking-block-${turn.id}`}
        >
          {thinkingText}
        </div>
      ) : null}
      {groups.map((group) => {
        const tool = group.tools[0]
        const visible = pinned(group)
        if (!visible && !open) return null
        return (
          <div
            key={tool.id}
            className={
              visible
                ? "min-w-0"
                : "ml-1.5 min-w-0 border-l-[0.5px] border-hairline pl-3"
            }
          >
            {group.kind === "single" ? (
              <ToolRow
                tool={tool}
                live={live && !waiting}
                gates={byTool.get(tool.id) ?? []}
                scope={scope}
              />
            ) : (
              <ExploreGroup
                group={group}
                gatesByTool={byTool}
                scope={scope}
                expanded={
                  visible || (!thinking && groups.length === 1 && !live)
                }
              />
            )}
          </div>
        )
      })}
      {unmatched.map((gate) => (
        <DecisionReceipt key={gate.id} gate={gate} />
      ))}
    </div>
  )
}

function DecisionReceipt({ gate }: { gate: DecisionGate }) {
  const { preferences } = useApp()
  const permission = permissionDetails(gate)
  const detail = firstNonBlank(
    asRecord(gate.payload).question,
    permission?.description,
    permission?.command,
    permission?.resources.join(", "),
    asRecord(gate.resolution).reason,
  )
  return (
    <details className="min-w-0 text-xs text-ink-muted">
      <summary className="flex cursor-pointer list-none items-center gap-1.5 py-0.5 hover:text-ink-primary">
        <Shield aria-hidden className="shrink-0" size={14} />
        <span className="truncate">{providerText(gate.title)}</span>
        <ApprovalChip gate={gate} receipt />
        <ChevronRight
          aria-hidden
          className="shrink-0 in-open:rotate-90"
          size={12}
        />
      </summary>
      <div className="whitespace-pre-wrap break-words pl-5">
        {formatClockTime(
          gate.resolvedAt ?? gate.createdAt,
          preferences.timeFormat,
        )}
        {detail && ` · ${providerText(detail)}`}
      </div>
    </details>
  )
}
