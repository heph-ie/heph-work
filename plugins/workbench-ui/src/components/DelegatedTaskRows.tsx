import type {
  AgentProfile,
  DelegatedTask,
  DelegatedTaskStatus,
  Worktree,
} from "@heph/protocol"
import { useState } from "react"
import { useApp } from "../app-context.js"
import { useStore } from "../hooks.js"
import type { Dictionary } from "../i18n/index.js"
import { collectDescendantTasks } from "../lib/project-helpers.js"
import { AgentAvatar } from "../primitives/AgentAvatar.js"
import { Button } from "../primitives/Button.js"
import type { StatusKind } from "../primitives/StatusBadge.js"

export function isDelegatedTaskActive(status: DelegatedTaskStatus): boolean {
  return (
    status === "queued" ||
    status === "starting" ||
    status === "running" ||
    status === "waiting_question"
  )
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
      return { kind: "needs-you", label: t.waitingQuestion }
    case "completed":
      return { kind: "done", label: t.done }
    case "failed":
      return { kind: "failed", label: t.failed }
    case "cancelled":
      return { kind: "idle", label: t.taskCancelled }
  }
}

export function delegatedWorktreeLabel(
  worktreePath: string | undefined,
  sharedLabel: string,
): string {
  if (!worktreePath) {
    return sharedLabel
  }
  const trimmed = worktreePath.replace(/\/+$/, "")
  const name = trimmed.split("/").pop() || trimmed
  return `wt/${name}`
}

function statusToneClass(kind: StatusKind): string {
  switch (kind) {
    case "running":
      return "text-status-run-fg"
    case "needs-you":
      return "text-status-warn-fg"
    case "done":
      return "text-status-done-fg"
    case "failed":
      return "text-status-fail-fg"
    default:
      return "text-ink-muted"
  }
}

function TaskStatusRing({ status }: { status: DelegatedTaskStatus }) {
  if (status === "running" || status === "starting") {
    return (
      <svg
        aria-hidden
        className="h-[18px] w-[18px] shrink-0 animate-spin"
        fill="none"
        style={{ color: "var(--status-run-dot)", animationDuration: "1.4s" }}
        viewBox="0 0 18 18"
      >
        <circle
          cx="9"
          cy="9"
          r="6.75"
          stroke="currentColor"
          strokeOpacity={0.22}
          strokeWidth={1.6}
        />
        <path
          d="M9 2.25A6.75 6.75 0 0 1 15.75 9"
          stroke="currentColor"
          strokeLinecap="round"
          strokeWidth={1.6}
        />
      </svg>
    )
  }

  if (status === "queued") {
    return (
      <svg
        aria-hidden
        className="h-[18px] w-[18px] shrink-0"
        fill="none"
        style={{ color: "var(--status-idle-dot)" }}
        viewBox="0 0 18 18"
      >
        <circle
          cx="9"
          cy="9"
          r="6.75"
          stroke="currentColor"
          strokeDasharray="2.5 2.5"
          strokeLinecap="round"
          strokeWidth={1.5}
        />
      </svg>
    )
  }

  if (status === "waiting_question") {
    return (
      <svg
        aria-hidden
        className="h-[18px] w-[18px] shrink-0"
        fill="none"
        style={{ color: "var(--status-warn-dot)" }}
        viewBox="0 0 18 18"
      >
        <circle
          cx="9"
          cy="9"
          r="6.75"
          stroke="currentColor"
          strokeWidth={1.5}
        />
        <path
          d="M9 5.75v3.5"
          stroke="currentColor"
          strokeLinecap="round"
          strokeWidth={1.6}
        />
        <circle cx="9" cy="12" fill="currentColor" r="0.95" />
      </svg>
    )
  }

  if (status === "completed") {
    return (
      <svg
        aria-hidden
        className="h-[18px] w-[18px] shrink-0"
        fill="none"
        style={{ color: "var(--status-done-dot)" }}
        viewBox="0 0 18 18"
      >
        <circle
          cx="9"
          cy="9"
          r="6.75"
          stroke="currentColor"
          strokeWidth={1.5}
        />
        <path
          d="M6.2 9.2 8.1 11.1 12 6.9"
          stroke="currentColor"
          strokeLinecap="round"
          strokeLinejoin="round"
          strokeWidth={1.55}
        />
      </svg>
    )
  }

  if (status === "failed") {
    return (
      <svg
        aria-hidden
        className="h-[18px] w-[18px] shrink-0"
        fill="none"
        style={{ color: "var(--status-fail-dot)" }}
        viewBox="0 0 18 18"
      >
        <circle
          cx="9"
          cy="9"
          r="6.75"
          stroke="currentColor"
          strokeWidth={1.5}
        />
        <path
          d="M6.7 6.7 11.3 11.3M11.3 6.7 6.7 11.3"
          stroke="currentColor"
          strokeLinecap="round"
          strokeWidth={1.55}
        />
      </svg>
    )
  }

  return (
    <svg
      aria-hidden
      className="h-[18px] w-[18px] shrink-0"
      fill="none"
      style={{ color: "var(--status-idle-dot)" }}
      viewBox="0 0 18 18"
    >
      <circle cx="9" cy="9" r="6.75" stroke="currentColor" strokeWidth={1.5} />
      <path
        d="M6.2 11.8 11.8 6.2"
        stroke="currentColor"
        strokeLinecap="round"
        strokeWidth={1.5}
      />
    </svg>
  )
}

function settledSnippet(task: DelegatedTask): {
  text: string
  isError: boolean
} | null {
  if (task.status === "failed" && task.errorMessage?.trim()) {
    return { text: task.errorMessage.trim(), isError: true }
  }
  if (
    (task.status === "completed" || task.status === "cancelled") &&
    task.resultSummary?.trim()
  ) {
    return { text: task.resultSummary.trim(), isError: false }
  }
  return null
}

export interface DelegatedTaskRowsProps {
  tasks: readonly DelegatedTask[]
  agents?: readonly AgentProfile[]
  worktrees?: readonly Worktree[]
  channelId?: string
  pendingQuestionTaskIds?: ReadonlySet<string>
}

/**
 * Agent/Thread inline task stack: hairline surface card with
 * 18px circular status ring, compact agent + location + settled snippet
 * subtitle, quiet status indicator, and subtle Open / Diff / Cancel actions.
 */
export function DelegatedTaskRows({
  tasks,
  agents: agentsProp,
  worktrees: worktreesProp,
  channelId,
  pendingQuestionTaskIds: pendingQuestionTaskIdsProp,
}: DelegatedTaskRowsProps) {
  const { client, stores, t, setInspector } = useApp()
  const storeAgents = useStore(stores.agent)
  const storeWorktrees = useStore(stores.worktree)
  const storeThreads = useStore(stores.thread)
  const gates = useStore(stores.gate)
  const delegatedTasks = useStore(stores.delegatedTask)
  const storeQuestions = useStore(stores.delegatedQuestion)
  const [cancellingIds, setCancellingIds] = useState<ReadonlySet<string>>(
    () => new Set(),
  )

  if (tasks.length === 0) {
    return null
  }

  const agents = agentsProp ?? storeAgents
  const worktrees = worktreesProp ?? storeWorktrees
  const pendingThreadIds = new Set(
    gates
      .filter((gate) => gate.status === "pending")
      .map((gate) => gate.threadId),
  )
  const pendingQuestionTaskIds =
    pendingQuestionTaskIdsProp ??
    new Set(
      storeQuestions.filter((q) => q.status === "pending").map((q) => q.taskId),
    )

  function cancelTask(taskId: string) {
    setCancellingIds((prev) => {
      const next = new Set(prev)
      next.add(taskId)
      return next
    })
    void client
      .call("delegation.cancel", { taskId })
      .catch(() => {})
      .finally(() => {
        setCancellingIds((prev) => {
          if (!prev.has(taskId)) {
            return prev
          }
          const next = new Set(prev)
          next.delete(taskId)
          return next
        })
      })
  }

  return (
    <div
      className="my-1 overflow-hidden rounded-[12px] bg-surface shadow-hairline"
      data-testid="delegated-task-stack"
    >
      {tasks.map((task) => {
        const agent = agents.find((a) => a.id === task.targetAgentProfileId)
        const agentName = agent?.name ?? task.targetAgentProfileId
        const worktree = task.worktreeId
          ? worktrees.find((wt) => wt.id === task.worktreeId)
          : undefined
        const worktreePath = task.worktreeId ? worktree?.path : undefined
        const locationLabel = delegatedWorktreeLabel(
          worktreePath,
          t.sharedCheckout,
        )
        const active = isDelegatedTaskActive(task.status)
        const hasPendingGate =
          active &&
          pendingThreadIds.size > 0 &&
          (pendingThreadIds.has(task.childThreadId) ||
            collectDescendantTasks(task.childThreadId, delegatedTasks).some(
              (child) => pendingThreadIds.has(child.childThreadId),
            ))
        const badge = hasPendingGate
          ? { kind: "needs-you" as const, label: t.awaitingApproval }
          : delegatedTaskStatusMeta(task.status, t)
        const hasPendingQuestion = pendingQuestionTaskIds.has(task.id)
        const snippet = settledSnippet(task)
        const resolvedChannelId =
          channelId ??
          storeThreads.find((th) => th.id === task.childThreadId)?.channelId ??
          storeThreads.find((th) => th.id === task.parentThreadId)?.channelId

        return (
          <div
            className="flex flex-wrap items-center justify-between gap-2.5 border-b border-hairline px-3.5 py-2.5 transition-colors last:border-b-0 hover:bg-subtle"
            data-testid={`delegated-task-row-${task.id}`}
            key={task.id}
          >
            <div className="flex min-w-0 flex-1 items-center gap-3">
              <TaskStatusRing
                status={hasPendingGate ? "waiting_question" : task.status}
              />
              <div className="min-w-0 flex-1">
                <div className="flex min-w-0 items-center gap-1.5">
                  <span className="truncate text-[13px] font-medium text-ink-primary">
                    {task.title}
                  </span>
                  {hasPendingQuestion && task.status !== "waiting_question" ? (
                    <span className="inline-flex shrink-0 items-center gap-1 text-[11px] font-medium text-status-warn-fg">
                      <span
                        aria-hidden
                        className="h-1.5 w-1.5 rounded-full"
                        style={{ background: "var(--status-warn-dot)" }}
                      />
                      {t.waitingQuestion}
                    </span>
                  ) : null}
                </div>
                <div className="mt-0.5 flex min-w-0 items-center gap-1.5 text-[12px] text-ink-muted">
                  <AgentAvatar
                    avatar={agent?.avatar}
                    name={agentName}
                    providerId={agent?.providerId ?? task.targetAgentProfileId}
                    ringBg="var(--bg-surface)"
                    size="xs"
                  />
                  <span className="shrink-0 truncate text-ink-secondary">
                    {agentName}
                  </span>
                  <span className="inline-flex shrink-0 items-center rounded-[5px] bg-subtle px-1.5 py-[0.5px] font-mono text-[10.5px] text-ink-muted shadow-[inset_0_0_0_0.5px_var(--border-hairline)]">
                    {locationLabel}
                  </span>
                  {snippet ? (
                    <span
                      className={`min-w-0 truncate ${
                        snippet.isError
                          ? "text-status-fail-fg"
                          : "text-ink-muted"
                      }`}
                    >
                      · {snippet.text}
                    </span>
                  ) : null}
                </div>
              </div>
            </div>
            <div className="flex shrink-0 items-center gap-1.5">
              <span
                data-testid={
                  hasPendingGate
                    ? `delegated-task-awaiting-approval-${task.id}`
                    : undefined
                }
                className={`px-1 text-[11.5px] font-medium tabular-nums ${statusToneClass(badge.kind)}`}
              >
                {badge.label}
              </span>
              <Button
                data-testid={`delegated-task-open-${task.id}`}
                onClick={() =>
                  setInspector({
                    kind: "subagent",
                    taskId: task.id,
                    childThreadId: task.childThreadId,
                    parentThreadId: task.parentThreadId,
                    title: task.title,
                    workspaceId: task.workspaceId,
                    channelId: resolvedChannelId,
                    ...(worktreePath ? { worktreePath } : {}),
                  })
                }
                size="sm"
                variant="secondary"
              >
                {t.openSubagent}
              </Button>
              {worktreePath ? (
                <Button
                  data-testid={`delegated-task-diff-${task.id}`}
                  onClick={() =>
                    setInspector({
                      kind: "diff",
                      worktreePath,
                      title: task.title,
                      threadId: task.childThreadId,
                      workspaceId: task.workspaceId,
                      channelId: resolvedChannelId,
                    })
                  }
                  size="sm"
                  variant="ghost"
                >
                  {t.diff}
                </Button>
              ) : null}
              {active ? (
                <Button
                  data-testid={`delegated-task-cancel-${task.id}`}
                  loading={cancellingIds.has(task.id)}
                  onClick={() => cancelTask(task.id)}
                  size="sm"
                  variant="ghost"
                >
                  {t.cancelTask}
                </Button>
              ) : null}
            </div>
          </div>
        )
      })}
    </div>
  )
}
