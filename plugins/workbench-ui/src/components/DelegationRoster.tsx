import type { DelegatedTask, ProviderSubagent, Worktree } from "@heph/protocol"
import { Tooltip } from "@heph/ui"
import {
  ChevronDown,
  FileDiff,
  GitBranch,
  PanelRightOpen,
  Square,
  Trash2,
  Unlink,
} from "lucide-react"
import { useMemo, useRef, useState } from "react"
import { useApp } from "../app-context.js"
import { useStore } from "../hooks.js"
import { formatContextUsage, useContextUsage } from "../lib/context-usage.js"
import {
  type ChildWorktreeCardData,
  isLive,
  latestStep,
  oneLine,
  prioritizeRows,
  type RosterEntry,
  resolveSubagentWorktree,
  rosterRows,
  rosterSummary,
} from "../lib/delegation-roster.js"
import { formatDurationMs } from "../lib/format.js"
import type { StreamEntry } from "../lib/stream-entries.js"
import { isDelegatedTaskActive } from "../lib/thread-activity.js"
import { useAgentLabels } from "../lib/useAgentLabels.js"
import { useDeleteSubagentThread } from "../lib/useDeleteSubagentThread.js"
import { useDetachSubagent } from "../lib/useDetachSubagent.js"
import { useNow } from "../lib/useNow.js"
import { useTurnHistory } from "../lib/useProviderSubagents.js"
import { useStopExecution } from "../lib/useStopExecution.js"
import { useActivityInput } from "../lib/useThreadActivity.js"
import { useWorktreeInspection } from "../lib/useWorktreeInspection.js"
import {
  AgentAvatar,
  type AgentAvatarProps,
} from "../primitives/AgentAvatar.js"
import { Button } from "../primitives/Button.js"
import { StatusBadge } from "../primitives/StatusBadge.js"

const empty: readonly never[] = []

export interface RosterInput {
  channelLeadId?: string
  tasks?: readonly DelegatedTask[]
  cards?: readonly ChildWorktreeCardData[]
  providers?: readonly ProviderSubagent[]
}

type GroupKey = string | undefined

export function useDelegationRosters(
  threadId: string,
  {
    tasks = empty,
    cards = empty,
    providers = empty,
    channelLeadId,
  }: RosterInput,
  timeline: readonly StreamEntry[],
  startIndex: number,
) {
  const { t } = useApp()
  const input = useActivityInput()
  const agents = useAgentLabels()
  const visit = useMemo(() => Symbol(threadId), [threadId])
  const [state, setState] = useState({ visit, keys: new Set<GroupKey>() })
  const rows = useMemo(
    () => rosterRows(tasks, cards, providers, input, channelLeadId, agents, t),
    [tasks, cards, providers, input, channelLeadId, agents, t],
  )
  return useMemo(() => {
    const turns = new Map<string, number>()
    timeline.forEach((entry, i) => {
      if (entry.kind === "assistant" && entry.turn) turns.set(entry.turn.id, i)
    })
    const groups = Map.groupBy(rows, ({ task, provider }) => {
      const id = task?.parentTurnId ?? provider?.parentTurnId
      return id && turns.has(id) ? id : undefined
    })
    const rosters = new Map<GroupKey, Roster>()
    for (const [id, group] of groups) {
      const hidden = (turns.get(id ?? "") ?? startIndex) < startIndex
      const rows = prioritizeRows(hidden ? group.filter(isLive) : group)
      if (!rows.length) continue
      // Keep live work above the window until its parent is loaded.
      const grouped = !hidden && rows.length > 3
      const expanded = state.visit === visit && state.keys.has(id)
      const visible =
        grouped && !expanded ? rows.slice(0, rows.some(isLive) ? 3 : 0) : rows
      const toggle = () =>
        setState((previous) => {
          const keys = new Set(previous.visit === visit ? previous.keys : [])
          if (!keys.delete(id)) keys.add(id)
          return { visit, keys }
        })
      rosters.set(id, {
        parentTurnId: id,
        hidden,
        rows,
        visible,
        grouped,
        expanded,
        toggle,
      })
    }
    return { rosters }
  }, [rows, timeline, startIndex, state, visit])
}

interface Roster {
  parentTurnId?: string
  hidden: boolean
  rows: RosterEntry[]
  visible: RosterEntry[]
  grouped: boolean
  expanded: boolean
  toggle: () => void
}

export function DelegationRoster({
  roster: { parentTurnId, rows, visible, grouped, expanded, toggle },
  channelId,
  workspaceId,
}: {
  roster: Roster
  channelId?: string
  workspaceId?: string
}) {
  const { stores, t } = useApp()
  const worktrees = useStore(stores.worktree)
  const now = useNow(visible.some((row) => isLive(row) && row.startedAt))
  if (!rows.length) return null
  return (
    <div
      className="@container my-1 min-w-0 overflow-hidden rounded-[10px] bg-surface shadow-hairline"
      data-testid="delegated-task-stack"
      data-parent-turn-id={parentTurnId}
    >
      {grouped && (
        <button
          type="button"
          data-testid="delegation-roster-summary"
          aria-expanded={expanded}
          onClick={toggle}
          className="flex w-full items-center gap-1.5 px-3 py-2 text-left text-xs font-medium text-ink-secondary tabular-nums hover:bg-subtle"
        >
          <ChevronDown
            aria-hidden
            size={14}
            className={expanded ? "shrink-0 rotate-180" : "shrink-0"}
          />
          {rosterSummary(rows, t)}
        </button>
      )}
      {visible.length > 0 && (
        <ul aria-label={t.childRuns}>
          {visible.map((row) => (
            <RosterRow
              key={row.key}
              row={row}
              now={now}
              worktrees={worktrees}
              workspaceId={workspaceId}
              channelId={channelId}
            />
          ))}
        </ul>
      )}
      {grouped && !expanded && visible.length > 0 && (
        <button
          type="button"
          className="w-full border-t-[0.5px] border-hairline px-3 py-1.5 text-xs text-ink-secondary hover:bg-subtle"
          onClick={toggle}
        >
          {t.rosterExpand(rows.length)}
        </button>
      )}
    </div>
  )
}

export function SubagentAvatar({
  threadId,
  agentProfileId,
  tab,
  ...avatar
}: AgentAvatarProps & {
  threadId?: string
  agentProfileId?: string
  tab?: boolean
}) {
  const { t } = useApp()
  const usage = useContextUsage(threadId, agentProfileId)
  if (!usage) return <AgentAvatar {...avatar} size={tab ? "xs" : "sm"} />
  return (
    <Tooltip content={`${t.contextLabel} · ${formatContextUsage(usage)}`}>
      <span
        title=""
        className={`relative z-10 inline-flex ${tab ? "mr-0.5" : ""}`}
      >
        <AgentAvatar {...avatar} size="sm" contextUsage={usage} />
      </span>
    </Tooltip>
  )
}

export function RosterRow({
  overview,
  row,
  now,
  worktrees,
  workspaceId: workspace,
  channelId: channel,
}: {
  overview?: boolean
  row: RosterEntry
  now: number
  worktrees: readonly Worktree[]
  workspaceId?: string
  channelId?: string
}) {
  const { t, stores, setInspector, openDiff, navigate } = useApp()
  const input = useActivityInput()
  const { task, card, provider, kind, label, waitReason } = row
  const live = isLive(row)
  const threadId = task?.childThreadId ?? card?.threadId
  const thread = threadId ? input.threads.get(threadId) : undefined
  const parentId = provider?.parentThreadId ?? task?.parentThreadId
  const parent = parentId ? input.threads.get(parentId) : undefined
  const channelId =
    card?.channelId ?? thread?.channelId ?? channel ?? parent?.channelId
  const workspaceId =
    task?.workspaceId ??
    card?.workspaceId ??
    thread?.workspaceId ??
    workspace ??
    parent?.workspaceId
  const workspaces = useStore(stores.workspace)
  const project =
    task?.targetWorkspaceId && task.targetWorkspaceId !== workspaceId
      ? workspaces.find((item) => item.id === task.targetWorkspaceId)
      : undefined
  const turn = threadId ? input.turns.get(threadId)?.at(-1) : undefined
  const agent = row.run?.agent
  const name =
    agent?.name || card?.agentLabel || row.run?.badgeLabel || t.subagent
  const worktreeId = task?.worktreeId ?? thread?.worktreeId
  const { tree, path: worktreePath } = resolveSubagentWorktree(
    worktrees,
    worktreeId,
    card?.worktreePath,
  )
  // Failed children without an outcome need the original error event.
  useTurnHistory(
    kind === "failed" && turn && !row.outcome && !turn.completedReply
      ? threadId
      : undefined,
  )
  const byTurn = useStore(stores.turnEventsByTurnId)
  const events = turn ? (byTurn.get(turn.id) ?? empty) : empty
  const session = turn ? input.sessions.get(turn.memberSessionId) : undefined
  const revision = events.findLast(
    (e) => e.kind === "tool_result" || e.kind === "diff",
  )
  const anchor = useRef<HTMLLIElement>(null)
  const inspection = useWorktreeInspection(
    anchor,
    tree?.status === "active"
      ? { worktreeId: tree.id }
      : live && turn && threadId && workspaceId && !worktreeId
        ? { workspaceId, threadId }
        : undefined,
    [
      turn?.id,
      turn?.status,
      session?.status,
      kind,
      revision?.id,
      task?.updatedAt,
    ].join(":"),
    row.key,
  )
  const branch =
    inspection?.isGit === false || inspection?.branch === null
      ? undefined
      : (inspection?.branch ??
        (tree?.status === "active" ? tree.branch : undefined))
  const { additions = 0, deletions = 0 } = inspection ?? {}
  const owner = inspection?.activeWriterThreadId
  // Channel bus creates the turn before acquiring the lock. A foreign
  // owner can be known before the session snapshot reaches the client.
  const locked =
    kind === "running" &&
    turn?.status === "running" &&
    session?.status !== "running" &&
    session?.status !== "waiting_gate" &&
    task?.permissionPolicy !== "readonly" &&
    agent?.permissionPolicy !== "readonly" &&
    thread?.permissionPolicyCeiling !== "readonly" &&
    owner &&
    owner !== threadId
  const title = oneLine(task?.title ?? card?.title ?? provider?.title) || name
  const end = live ? now : Date.parse(row.endedAt ?? "")
  const elapsed =
    turn?.durationMs !== undefined && card && !live
      ? turn.durationMs
      : end - Date.parse(row.startedAt ?? "")
  const duration = formatDurationMs(
    live ? Math.max(0, Math.floor(elapsed / 1000) * 1000) : elapsed,
  )
  const detail = useMemo(() => {
    if (!live)
      return (
        oneLine(row.outcome || provider?.summary || turn?.completedReply) ||
        (kind === "failed" ? latestStep(events, true) : "")
      )
    if (waitReason) return waitReason
    if (locked) return t.waitingForLock
    if (provider) return oneLine(provider.description || provider.summary)
    return latestStep(events, false)
  }, [row.outcome, turn, provider, events, kind, waitReason, t, live, locked])
  function inspect() {
    if (provider)
      setInspector({
        kind: "subagent",
        origin: "provider",
        provider,
        parentThreadId: provider.parentThreadId,
        title: provider.title,
        workspaceId,
        channelId,
      })
    else if (task)
      setInspector({
        kind: "subagent",
        taskId: task.id,
        childThreadId: task.childThreadId,
        parentThreadId: task.parentThreadId,
        title: task.title,
        workspaceId,
        channelId,
        worktreePath,
      })
    else if (card && channelId) {
      setInspector(null)
      navigate({ kind: "channel", channelId, threadId: card.threadId })
    }
  }
  const inspectLabel = card ? t.openInMain : t.openSubagent
  const status = locked
    ? { kind: "queued" as const, label: t.activityWaiting }
    : { kind, label }
  return (
    <li
      ref={anchor}
      data-run-kind={row.run?.runKind}
      data-testid={
        overview
          ? undefined
          : task
            ? `delegated-task-row-${task.id}`
            : provider
              ? `provider-subagent-row-${provider.id}`
              : `child-worktree-card-${threadId}`
      }
      className="relative min-w-0 border-b-[0.5px] border-hairline px-3 py-1.5 text-[12.5px] last:border-b-0 hover:bg-subtle @max-[340px]:px-2"
    >
      <div className="flex min-w-0 items-center gap-1.5 @max-[340px]:gap-1">
        <button
          type="button"
          onClick={inspect}
          disabled={!!card && !channelId}
          data-testid={overview ? "subagent-list-row" : undefined}
          aria-label={title}
          className="flex min-w-0 flex-1 cursor-pointer items-center gap-2 text-left font-medium text-ink-primary after:absolute after:inset-0 disabled:cursor-default"
          title={title}
        >
          {agent ? (
            <SubagentAvatar
              {...agent}
              threadId={threadId}
              agentProfileId={agent.id}
            />
          ) : card ? (
            <SubagentAvatar
              threadId={threadId}
              agentProfileId={
                turn?.agentProfileId ?? thread?.activeAgentProfileId
              }
              kind={card.agentKind}
              name={name}
              avatar={card.avatar}
              providerId={card.agentId}
            />
          ) : null}
          <span className="truncate">{title}</span>
        </button>
        <span
          role="img"
          className="inline-flex shrink-0 @max-[420px]:[&>span]:gap-0 @max-[420px]:[&>span]:text-[0px]"
          title={status.label}
          aria-label={status.label}
          data-testid={
            task && kind === "needs-you"
              ? `delegated-task-awaiting-approval-${task.id}`
              : undefined
          }
        >
          <StatusBadge {...status} />
        </span>
        {duration && (
          <span className="shrink-0 font-mono text-[11px] text-ink-muted tabular-nums">
            {duration}
          </span>
        )}
        <div className="relative flex shrink-0 items-center @max-[340px]:[&>button]:size-6">
          {!overview && (!card || channelId) && (
            <Button
              size="icon-sm"
              variant="ghost"
              title={inspectLabel}
              aria-label={inspectLabel}
              onClick={inspect}
              data-testid={
                task
                  ? `delegated-task-open-${task.id}`
                  : provider
                    ? `provider-subagent-open-${provider.id}`
                    : undefined
              }
            >
              <PanelRightOpen size={14} aria-hidden />
            </Button>
          )}
          {task && <ManagedActions task={task} active={live} />}
        </div>
      </div>
      <div className="ml-7 flex min-w-0 flex-wrap items-center gap-x-2 gap-y-1 text-[11.5px] text-ink-muted">
        {row.run && (
          <span
            className="shrink-0 max-w-[60%] truncate rounded bg-subtle px-1.5 py-px text-ink-secondary shadow-hairline"
            title={row.run.label}
          >
            {row.run.label}
          </span>
        )}
        {project && (
          <span
            className="max-w-[30%] shrink-0 truncate rounded px-1.5 py-px text-ink-secondary shadow-hairline"
            title={project.name}
          >
            {project.name}
          </span>
        )}
        {detail && (
          <span
            className={
              kind === "failed"
                ? "min-w-0 flex-1 truncate text-status-fail-fg"
                : "min-w-0 flex-1 truncate text-ink-secondary"
            }
          >
            {detail}
          </span>
        )}
        {row.run?.readOnly ? (
          <span className="shrink-0">{t.accessReadonly}</span>
        ) : branch ? (
          <span
            className="inline-flex min-w-0 max-w-[50%] items-center gap-1 font-mono @max-[420px]:max-w-[35%]"
            title={branch}
          >
            <GitBranch size={12} className="shrink-0" aria-hidden />
            <span className="truncate">{branch}</span>
          </span>
        ) : !worktreeId && !worktreePath ? (
          <span className="shrink-0">{t.sharedCheckout}</span>
        ) : null}
        {worktreePath && threadId && (
          <button
            type="button"
            aria-label={t.diff}
            title={t.diff}
            data-testid={task ? `delegated-task-diff-${task.id}` : undefined}
            className="relative inline-flex shrink-0 items-center gap-1 rounded px-1 py-0.5 font-mono hover:bg-hover"
            onClick={() =>
              openDiff({
                worktreePath,
                title,
                workspaceId,
                channelId,
                threadId,
              })
            }
          >
            {additions || deletions ? (
              <>
                <span className="text-status-done-fg">+{additions}</span>{" "}
                <span className="text-status-fail-fg">-{deletions}</span>
              </>
            ) : (
              <FileDiff aria-hidden size={14} />
            )}
          </button>
        )}
      </div>
    </li>
  )
}

function ManagedActions({
  task,
  active,
}: {
  task: DelegatedTask
  active: boolean
}) {
  const { t } = useApp()
  const { stop, stopping, stopScope, canStop } = useStopExecution(
    task.childThreadId,
    isDelegatedTaskActive(task.status) ? task.id : undefined,
  )
  const { canDelete, deleteMany } = useDeleteSubagentThread()
  const { detach, detaching } = useDetachSubagent(task.childThreadId)
  return (
    <>
      {task.status !== "queued" && task.status !== "starting" && (
        <Button
          size="icon-sm"
          variant="ghost"
          disabled={stopping}
          loading={detaching}
          title={t.detachSubagent}
          aria-label={t.detachSubagent}
          onClick={detach}
          data-testid={`delegated-task-detach-${task.id}`}
        >
          <Unlink size={14} aria-hidden />
        </Button>
      )}
      {!active && canDelete(task) && (
        <Button
          size="icon-sm"
          variant="ghost"
          disabled={stopping || detaching}
          title={t.deleteThread}
          aria-label={t.deleteThread}
          onClick={() => void deleteMany([task.childThreadId])}
          data-testid={`delegated-task-delete-${task.id}`}
        >
          <Trash2 size={14} aria-hidden />
        </Button>
      )}
      {active && (canStop || stopping) && (
        <Button
          size="icon-sm"
          variant="ghost"
          disabled={detaching}
          loading={stopping}
          title={stopScope}
          aria-label={stopScope}
          onClick={stop}
          data-testid={`delegated-task-cancel-${task.id}`}
        >
          <Square size={13} aria-hidden />
        </Button>
      )}
    </>
  )
}
