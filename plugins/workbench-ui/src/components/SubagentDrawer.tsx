import { ArrowUpRight, FileDiff, Square, X } from "lucide-react"
import { useState } from "react"
import { useApp } from "../app-context.js"
import { useStore } from "../hooks.js"
import { AgentAvatar } from "../primitives/AgentAvatar.js"
import { Button } from "../primitives/Button.js"
import { StatusBadge } from "../primitives/StatusBadge.js"
import { ChatComposer } from "./ChatComposer.js"
import {
  delegatedTaskStatusMeta,
  delegatedWorktreeLabel,
  isDelegatedTaskActive,
} from "./DelegatedTaskRows.js"
import { PendingApprovalDock } from "./PendingApprovalDock.js"
import { TurnStream } from "./TurnStream.js"

export interface SubagentDrawerProps {
  taskId: string
  childThreadId: string
  parentThreadId: string
  title: string
  workspaceId?: string
  channelId?: string
  worktreePath?: string
  embedded?: boolean
  hideTitle?: boolean
  onClose?: () => void
}

/**
 * Interactive right-side subagent thread drawer: compact subheader with
 * subagent identity/isolation chip and actions, scrollable TurnStream
 * (including any pending delegated questions inline), and an embedded
 * compact ChatComposer bound directly to `childThreadId`.
 */
export function SubagentDrawer({
  taskId,
  childThreadId,
  parentThreadId,
  title,
  workspaceId,
  channelId,
  worktreePath,
  embedded = false,
  hideTitle = false,
  onClose,
}: SubagentDrawerProps) {
  const { client, stores, t, navigate, openDiff } = useApp()
  const delegatedTasks = useStore(stores.delegatedTask)
  const agents = useStore(stores.agent)
  const threads = useStore(stores.thread)
  const worktrees = useStore(stores.worktree)
  const workspaces = useStore(stores.workspace)
  const gates = useStore(stores.gate)
  const turns = useStore(stores.turn)
  const [stoppingKey, setStoppingKey] = useState<string | null>(null)

  const task =
    delegatedTasks.find((item) => item.id === taskId) ??
    delegatedTasks.find((item) => item.childThreadId === childThreadId)
  const childThread = threads.find((th) => th.id === childThreadId)
  const parentThread = threads.find((th) => th.id === parentThreadId)
  const targetAgentId =
    task?.targetAgentProfileId ?? childThread?.activeAgentProfileId
  const agent = targetAgentId
    ? agents.find((a) => a.id === targetAgentId)
    : undefined
  const agentName = agent?.name ?? targetAgentId ?? t.subagent
  const resolvedWorkspaceId =
    workspaceId ??
    task?.workspaceId ??
    childThread?.workspaceId ??
    parentThread?.workspaceId ??
    workspaces[0]?.id ??
    ""
  const resolvedChannelId =
    channelId ?? childThread?.channelId ?? parentThread?.channelId
  const resolvedWorktree = task?.worktreeId
    ? worktrees.find((wt) => wt.id === task.worktreeId)
    : childThread?.worktreeId
      ? worktrees.find((wt) => wt.id === childThread.worktreeId)
      : undefined
  const resolvedWorktreePath = worktreePath ?? resolvedWorktree?.path
  const displayTitle = task?.title || title
  const locationLabel = delegatedWorktreeLabel(
    resolvedWorktreePath,
    t.sharedCheckout,
  )
  const statusMeta = task
    ? delegatedTaskStatusMeta(task.status, t)
    : { kind: "idle" as const, label: t.idle }
  const isActive = task ? isDelegatedTaskActive(task.status) : false
  const childGates = gates.filter((gate) => gate.threadId === childThreadId)
  const hasChildTurns = turns.some((turn) => turn.threadId === childThreadId)
  const hasActiveChildTurn = turns.some(
    (tr) =>
      tr.threadId === childThreadId &&
      (tr.status === "running" ||
        tr.status === "queued" ||
        tr.status === "waiting_gate"),
  )
  const canStop = isActive || hasActiveChildTurn
  const stopKey =
    isActive && task ? `task:${task.id}` : `thread:${childThreadId}`
  const stopping = stoppingKey === stopKey

  function stopTask() {
    if (!canStop || stopping) {
      return
    }
    const reqKey = stopKey
    setStoppingKey(reqKey)
    const request =
      isActive && task
        ? client.call("delegation.cancel", { taskId: task.id })
        : client.call("channels.stopThread", { threadId: childThreadId })
    void request
      .catch(() => {})
      .finally(() => {
        setStoppingKey((prev) => (prev === reqKey ? null : prev))
      })
  }

  return (
    <div
      className="flex min-h-0 flex-1 flex-col overflow-hidden bg-surface"
      data-testid="subagent-drawer"
    >
      <div className="flex shrink-0 flex-wrap items-center justify-between gap-2 border-b border-hairline px-3.5 py-2.5">
        <div className="flex min-w-0 flex-1 items-center gap-2">
          <AgentAvatar
            avatar={agent?.avatar}
            name={agentName}
            providerId={agent?.providerId ?? targetAgentId ?? "codex"}
            ringBg="var(--bg-surface)"
            size="sm"
          />
          {hideTitle ? (
            <StatusBadge kind={statusMeta.kind} label={statusMeta.label} />
          ) : (
            <div className="min-w-0 flex-1">
              <div className="flex min-w-0 items-center gap-1.5">
                <span className="truncate text-[13px] font-semibold text-ink-primary">
                  {displayTitle}
                </span>
                <StatusBadge kind={statusMeta.kind} label={statusMeta.label} />
              </div>
              <div className="mt-0.5 flex min-w-0 items-center gap-1.5">
                <span className="truncate text-[11.5px] text-ink-secondary">
                  {agentName}
                </span>
                <span className="inline-flex shrink-0 items-center rounded-[5px] bg-subtle px-1.5 py-[1px] font-mono text-[11px] text-ink-muted shadow-[inset_0_0_0_0.5px_var(--border-hairline)]">
                  {locationLabel}
                </span>
              </div>
            </div>
          )}
        </div>
        <div className="flex shrink-0 items-center gap-1">
          {resolvedWorktreePath ? (
            <Button
              aria-label={t.openDiff}
              title={t.openDiff}
              data-testid="subagent-diff"
              onClick={() =>
                openDiff({
                  worktreePath: resolvedWorktreePath,
                  title: displayTitle,
                  threadId: childThreadId,
                  workspaceId: resolvedWorkspaceId,
                  channelId: resolvedChannelId,
                })
              }
              size="icon-sm"
              variant="ghost"
            >
              <FileDiff size={14} />
            </Button>
          ) : null}
          {canStop ? (
            <Button
              aria-label={t.stop}
              title={t.stop}
              data-testid="subagent-stop"
              loading={stopping}
              onClick={stopTask}
              size="icon-sm"
              variant="ghost"
            >
              <Square size={14} />
            </Button>
          ) : null}
          <Button
            aria-label={t.openInMain}
            title={t.openInMain}
            data-testid="subagent-open-main"
            disabled={!resolvedChannelId}
            onClick={() => {
              if (!resolvedChannelId) {
                return
              }
              navigate({
                kind: "channel",
                channelId: resolvedChannelId,
                threadId: childThreadId,
              })
              onClose?.()
            }}
            size="icon-sm"
            variant="secondary"
          >
            <ArrowUpRight size={14} />
          </Button>
          {!embedded && onClose ? (
            <Button
              aria-label={t.close}
              title={t.close}
              onClick={onClose}
              size="icon-sm"
              variant="ghost"
            >
              <X size={14} />
            </Button>
          ) : null}
        </div>
      </div>

      <div className="min-h-0 flex-1 overflow-y-auto">
        {task?.status === "failed" && task.errorMessage && !hasChildTurns ? (
          <div className="px-4 pt-4">
            <div
              className="rounded-[8px] bg-status-fail px-3 py-2 text-[12.5px] text-status-fail-fg"
              data-testid="subagent-error"
            >
              {task.errorMessage}
            </div>
          </div>
        ) : null}
        <TurnStream
          channelId={resolvedChannelId}
          compact
          gates={childGates}
          isSubagent
          leadAgentId={targetAgentId}
          threadId={childThreadId}
          workspaceId={resolvedWorkspaceId}
          worktreePath={resolvedWorktreePath}
        />
      </div>

      <PendingApprovalDock
        compact
        threadId={childThreadId}
        workspaceId={resolvedWorkspaceId}
        channelId={resolvedChannelId}
      />
      <ChatComposer
        channelId={resolvedChannelId}
        compact
        hideMemberStrip
        isSubagent
        key={childThreadId}
        leadAgentId={targetAgentId}
        memberAgentIds={targetAgentId ? [targetAgentId] : []}
        placeholder={t.directMessageSubagentPlaceholder}
        threadId={childThreadId}
        workspaceId={resolvedWorkspaceId}
        worktreePath={resolvedWorktreePath}
      />
    </div>
  )
}
