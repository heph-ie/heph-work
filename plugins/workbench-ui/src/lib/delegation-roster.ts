import type {
  AgentAvatar as AgentAvatarModel,
  AgentProfile,
  DelegatedTask,
  DelegatedTaskStatus,
  ProviderSubagent,
  Turn,
  TurnEvent,
  Worktree,
} from "@heph/protocol"
import type { Dictionary } from "../i18n/index.js"
import type { StatusKind } from "../primitives/StatusBadge.js"
import { providerKey } from "./provider-subagents.js"
import { providerText } from "./provider-text.js"
import { asRecord, firstNonBlank } from "./record.js"
import {
  type indexActivity,
  isDelegatedTaskActive,
  selectThreadActivity,
} from "./thread-activity.js"
import { shellCommand, shortenPath } from "./turn-event-format.js"

export type RuntimeRunKind = "delegation" | "subagent"

export function classifyRunKind(
  task: DelegatedTask | ProviderSubagent,
  parentAgentProfileId?: string,
): RuntimeRunKind {
  return "targetAgentProfileId" in task &&
    task.targetAgentProfileId !== parentAgentProfileId
    ? "delegation"
    : "subagent"
}

export function resolveRunPresentation(
  task: DelegatedTask | ProviderSubagent,
  turns: readonly Turn[] | undefined,
  leadId: string | undefined,
  agents: ReadonlyMap<string, AgentProfile>,
  t: Dictionary,
) {
  // A later lead switch must not reclassify historical assignments.
  const parentId =
    turns?.find((turn) => turn.id === task.parentTurnId)?.agentProfileId ??
    leadId
  const runKind = classifyRunKind(task, parentId)
  const managed = "targetAgentProfileId" in task
  const profileId = managed ? task.targetAgentProfileId : parentId
  const agent = profileId ? agents.get(profileId) : undefined
  const targetLabel = agent?.name
  const badgeLabel = !managed
    ? t.nativeSubagent
    : runKind === "delegation"
      ? t.delegatedRun
      : t.subagent
  return {
    runKind,
    origin: managed ? ("heph" as const) : ("provider" as const),
    readOnly: !managed,
    agent,
    isEngineTarget: agent?.kind === "engine",
    targetLabel,
    badgeLabel,
    label:
      runKind === "delegation" && targetLabel
        ? `${badgeLabel} · ${targetLabel}`
        : badgeLabel,
  }
}

export type RunPresentation = ReturnType<typeof resolveRunPresentation>

export interface ChildWorktreeCardData {
  threadId: string
  title: string
  agentId: string
  agentLabel: string
  avatar?: AgentAvatarModel
  agentKind?: AgentProfile["kind"]
  workspaceId?: string
  channelId?: string
  status: StatusKind
  /** Bound worktree directory; undefined when read-only. */
  worktreePath?: string
}

export function resolveSubagentWorktree(
  worktrees: readonly Worktree[],
  id?: string,
  fallbackPath?: string,
) {
  const tree = worktrees.find((item) =>
    id ? item.id === id : item.path === fallbackPath,
  )
  const path =
    tree?.status === "removed" ? undefined : (tree?.path ?? fallbackPath)
  return { tree, path }
}

// A human can continue the conversation after the original assignment ends.
// The turn then owns its own clock and outcome, while the task stays settled.
export function managedActivity(task: DelegatedTask, turn?: Turn) {
  const end = task.completedAt ?? task.updatedAt
  if (
    turn &&
    !isDelegatedTaskActive(task.status) &&
    Date.parse(turn.createdAt) > Date.parse(end)
  ) {
    return {
      status:
        turn.status === "waiting_gate" ? ("queued" as const) : turn.status,
      startedAt: turn.createdAt,
      endedAt: turn.completedAt,
      outcome: turn.completedReply,
    }
  }
  return {
    status: task.status,
    startedAt: task.createdAt,
    endedAt: end,
    outcome: task.errorMessage || task.resultSummary || turn?.completedReply,
  }
}

export function delegatedTaskStatusMeta(
  status: DelegatedTaskStatus,
  t: Dictionary,
): { kind: StatusKind; label: string } {
  switch (status) {
    case "queued":
    case "starting":
      return { kind: "queued", label: t.queued }
    case "running":
      return { kind: "running", label: t.running }
    case "waiting_question":
      return { kind: "queued", label: t.waitingQuestion }
    case "completed":
      return { kind: "done", label: t.done }
    case "failed":
      return { kind: "failed", label: t.failed }
    case "cancelled":
      return { kind: "idle", label: t.taskCancelled }
  }
}

type Activity = ReturnType<typeof indexActivity>
export interface RosterEntry {
  key: string
  run?: RunPresentation
  task?: DelegatedTask
  provider?: ProviderSubagent
  card?: ChildWorktreeCardData
  kind: StatusKind
  label: string
  waitReason?: string
  startedAt?: string
  endedAt?: string
  outcome?: string
}

export function isLive(row: RosterEntry) {
  return (
    row.kind === "running" || row.kind === "queued" || row.kind === "needs-you"
  )
}

const order: StatusKind[] = [
  "needs-you",
  "failed",
  "running",
  "queued",
  "done",
  "idle",
]

export function rosterRows(
  tasks: readonly DelegatedTask[],
  cards: readonly ChildWorktreeCardData[],
  providers: readonly ProviderSubagent[],
  input: Activity,
  channelLeadId: string | undefined,
  agents: ReadonlyMap<string, AgentProfile>,
  t: Dictionary,
) {
  function presentation(task: DelegatedTask | ProviderSubagent) {
    return resolveRunPresentation(
      task,
      input.turns.get(task.parentThreadId),
      input.threads.get(task.parentThreadId)?.activeAgentProfileId ??
        channelLeadId,
      agents,
      t,
    )
  }
  const rows: RosterEntry[] = []
  const managed = new Set(tasks.map((task) => task.childThreadId))
  function approval(threadId: string) {
    return input.gates.size
      ? selectThreadActivity(input, threadId).humanGates[0]
      : undefined
  }
  for (const task of tasks) {
    if (task.detachedAt) continue
    const { status, startedAt, endedAt, outcome } = managedActivity(
      task,
      input.turns.get(task.childThreadId)?.at(-1),
    )
    const question =
      status === "waiting_question" ||
      input.questions.get(task.childThreadId)?.some((q) => q.taskId === task.id)
    const gate = approval(task.childThreadId)
    const badge = gate
      ? { kind: "needs-you" as const, label: t.awaitingApproval }
      : delegatedTaskStatusMeta(question ? "waiting_question" : status, t)
    rows.push({
      task,
      run: presentation(task),
      key: `task:${task.id}`,
      ...badge,
      waitReason: gate
        ? oneLine(gate.title)
        : question
          ? t.waitingForLead
          : undefined,
      startedAt,
      endedAt,
      outcome,
    })
  }
  for (const card of cards) {
    if (managed.has(card.threadId)) continue
    const turn = input.turns.get(card.threadId)?.at(-1)
    // A waiting turn alone is not proof of a pending human decision.
    const gate = approval(card.threadId)
    const kind = gate
      ? "needs-you"
      : card.status === "needs-you"
        ? "queued"
        : card.status
    const label =
      kind === "needs-you"
        ? t.awaitingApproval
        : kind === "idle" && turn?.status === "cancelled"
          ? t.taskCancelled
          : t[kind]
    rows.push({
      card,
      key: `card:${card.threadId}`,
      kind,
      label,
      waitReason: gate ? oneLine(gate.title) : undefined,
      startedAt: turn?.createdAt ?? input.threads.get(card.threadId)?.createdAt,
      endedAt: turn?.completedAt,
    })
  }
  for (const provider of providers) {
    rows.push({
      provider,
      run: presentation(provider),
      key: providerKey(provider),
      ...delegatedTaskStatusMeta(provider.status, t),
      startedAt: provider.startedAt,
      endedAt: provider.updatedAt,
    })
  }
  return rows
}

export function prioritizeRows(rows: RosterEntry[]) {
  if (rows.length > 3)
    return rows.toSorted(
      (a, b) => order.indexOf(a.kind) - order.indexOf(b.kind),
    )
  return rows
}

export function rosterSummary(rows: RosterEntry[], t: Dictionary) {
  const labels = {
    "needs-you": t.rosterApprovals,
    failed: t.rosterFailed,
    running: t.rosterRunning,
    queued: t.rosterWaiting,
    done: t.rosterCompleted,
    idle: t.rosterCancelled,
  }
  const counts = Map.groupBy(rows, (row) => row.kind)
  const kinds = new Set(rows.map((row) => row.run?.runKind))
  return [
    kinds.size !== 1 || kinds.has(undefined)
      ? t.rosterTotal(rows.length)
      : kinds.has("delegation")
        ? t.rosterDelegated(rows.length)
        : t.rosterSubagents(rows.length),
    ...order.flatMap((kind) => {
      const n = counts.get(kind)?.length
      return n ? [labels[kind](n)] : []
    }),
  ].join(" · ")
}

export function oneLine(value?: string) {
  const line = providerText(value)
    .trim()
    .split(/[\r\n]/, 1)[0]
    .replace(/\s+/g, " ")
  return line.length > 120 ? `${line.slice(0, 119)}…` : line
}

export function latestStep(events: readonly TurnEvent[], failed: boolean) {
  let latest = "",
    sequence = -1
  for (const { kind, payload, sequence: seq } of events) {
    if (seq <= sequence || !payload || typeof payload !== "object") continue
    const p = asRecord(payload)
    let values: unknown[]
    if (failed && kind === "error") values = [p.message, p.summary]
    else if (!failed && (kind === "tool_call" || kind === "tool_result")) {
      const input = asRecord(p.rawInput)
      const command = shellCommand(
        input.command ?? input.cmd ?? input.CommandLine ?? p.command,
      )
      const name = firstNonBlank(p.title, p.tool, p.name)
      const path = input.file_path ?? input.filePath ?? input.path ?? p.path
      const target =
        input.query ??
        input.pattern ??
        input.url ??
        (typeof path === "string" ? shortenPath(providerText(path)) : undefined)
      const step =
        name && typeof target === "string" && !name.includes(target)
          ? `${name} · ${target}`
          : name
      values = [command, step, kind === "tool_call" && p.summary]
    } else if (!failed && kind === "plan_step")
      values = [
        Array.isArray(p.entries)
          ? p.entries.find((entry) => entry?.status === "in_progress")?.content
          : undefined,
        p.title,
      ]
    else continue
    const value = firstNonBlank(...values)
    if (value) {
      latest = value
      sequence = seq
    }
  }
  return oneLine(latest)
}
