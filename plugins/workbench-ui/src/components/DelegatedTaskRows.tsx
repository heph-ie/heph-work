import type {
  AgentProfile,
  DelegatedTask,
  DelegatedTaskStatus,
  Worktree,
} from "@heph/protocol"
import { FileDiff, PanelRightOpen, X } from "lucide-react"
import { useState } from "react"
import { useApp } from "../app-context.js"
import { useStore } from "../hooks.js"
import type { Dictionary } from "../i18n/index.js"
import { collectDescendantTasks } from "../lib/project-helpers.js"
import { AgentAvatar } from "../primitives/AgentAvatar.js"
import { Button } from "../primitives/Button.js"
import { StatusBadge, type StatusKind } from "../primitives/StatusBadge.js"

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

export function DelegatedTaskRows({
  tasks,
  agents: agentsProp,
  worktrees: worktreesProp,
  channelId,
  pendingQuestionTaskIds: pendingQuestionTaskIdsProp,
}: DelegatedTaskRowsProps) {
  const { client, stores, t, openDiff, setInspector } = useApp()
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
      className="my-1 overflow-hidden rounded-[10px] bg-surface shadow-hairline"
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
        const status =
          hasPendingGate || pendingQuestionTaskIds.has(task.id)
            ? "waiting_question"
            : task.status
        const badge = hasPendingGate
          ? { kind: "needs-you" as const, label: t.awaitingApproval }
          : delegatedTaskStatusMeta(status, t)
        const snippet = settledSnippet(task)
        const resolvedChannelId =
          channelId ??
          storeThreads.find((th) => th.id === task.childThreadId)?.channelId ??
          storeThreads.find((th) => th.id === task.parentThreadId)?.channelId

        return (
          <div
            className="flex flex-wrap items-center justify-between gap-2.5 border-b-[0.5px] border-hairline px-3 py-2 text-[12.5px] last:border-b-0 hover:bg-subtle motion-safe:transition-colors"
            data-testid={`delegated-task-row-${task.id}`}
            key={task.id}
          >
            <div className="min-w-0 flex-1">
              <div className="truncate font-medium text-ink-primary">
                {task.title}
              </div>
              <div className="mt-0.5 flex min-w-0 items-center gap-1.5 text-ink-muted">
                <AgentAvatar
                  avatar={agent?.avatar}
                  name={agentName}
                  providerId={agent?.providerId ?? task.targetAgentProfileId}
                  ringBg="var(--bg-surface)"
                  size="xs"
                />
                <span className="truncate text-ink-secondary">{agentName}</span>
                <span className="truncate font-mono text-ink-muted">
                  {locationLabel}
                </span>
                {snippet ? (
                  <span
                    className={`min-w-0 truncate ${
                      snippet.isError ? "text-status-fail-fg" : "text-ink-muted"
                    }`}
                  >
                    · {snippet.text}
                  </span>
                ) : null}
              </div>
            </div>
            <div className="flex shrink-0 items-center gap-1.5">
              <span
                className="inline-flex"
                role="img"
                title={badge.label}
                aria-label={badge.label}
                data-testid={
                  hasPendingGate
                    ? `delegated-task-awaiting-approval-${task.id}`
                    : undefined
                }
              >
                <StatusBadge kind={badge.kind} label={badge.label} />
              </span>
              <Button
                aria-label={t.openSubagent}
                title={t.openSubagent}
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
                size="icon-sm"
                variant="ghost"
              >
                <PanelRightOpen aria-hidden size={15} />
              </Button>
              {worktreePath ? (
                <Button
                  aria-label={t.diff}
                  title={t.diff}
                  data-testid={`delegated-task-diff-${task.id}`}
                  onClick={() =>
                    openDiff({
                      worktreePath,
                      title: task.title,
                      threadId: task.childThreadId,
                      workspaceId: task.workspaceId,
                      channelId: resolvedChannelId,
                    })
                  }
                  size="icon-sm"
                  variant="ghost"
                >
                  <FileDiff aria-hidden size={15} />
                </Button>
              ) : null}
              {active ? (
                <Button
                  aria-label={t.cancelTask}
                  title={t.cancelTask}
                  data-testid={`delegated-task-cancel-${task.id}`}
                  loading={cancellingIds.has(task.id)}
                  onClick={() => cancelTask(task.id)}
                  size="icon-sm"
                  variant="ghost"
                >
                  <X aria-hidden size={15} />
                </Button>
              ) : null}
            </div>
          </div>
        )
      })}
    </div>
  )
}
