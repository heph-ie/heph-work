import type { DelegatedTask } from "@heph/protocol"
import { ChevronRight } from "lucide-react"
import { type ReactNode, useState } from "react"
import { useApp } from "../app-context.js"
import { useStore } from "../hooks.js"
import {
  delegatedTaskStatusMeta,
  resolveSubagentWorktree,
} from "../lib/delegation-roster.js"
import { isDelegatedTaskActive } from "../lib/thread-activity.js"
import { useActivityInput } from "../lib/useThreadActivity.js"
import { AgentAvatar } from "../primitives/AgentAvatar.js"

const limit = 8

export function displayRunTitle(title: string, projectName?: string): string {
  const trimmed = title.trim()
  const prefix = projectName?.trim()
  if (!trimmed || !prefix) return trimmed
  if (!trimmed.toLowerCase().startsWith(prefix.toLowerCase())) return trimmed
  const rest = trimmed.slice(prefix.length)
  if (!rest || !/^[\s:：\-–—/|·]+/.test(rest)) return trimmed
  const stripped = rest.replace(/^[\s:：\-–—/|·]+/, "").trim()
  return stripped || trimmed
}

export function groupProjectRuns(tasks: readonly DelegatedTask[]) {
  const groups = new Map<string, { tasks: DelegatedTask[]; busy: boolean }>()
  for (const task of tasks) {
    const id = task.targetWorkspaceId
    if (!id || id === task.workspaceId || task.detachedAt) continue
    const group = groups.get(id) ?? { tasks: [], busy: false }
    group.tasks.push(task)
    group.busy ||= isDelegatedTaskActive(task.status)
    groups.set(id, group)
  }
  for (const group of groups.values()) {
    group.tasks.sort(
      (a, b) =>
        Number(isDelegatedTaskActive(b.status)) -
          Number(isDelegatedTaskActive(a.status)) ||
        b.updatedAt.localeCompare(a.updatedAt) ||
        b.createdAt.localeCompare(a.createdAt),
    )
  }
  return groups
}

export function ProjectBotRuns({
  projectId,
  projectName,
  visible,
  tasks,
  badge,
}: {
  projectId: string
  projectName?: string
  visible: boolean
  tasks: readonly DelegatedTask[]
  badge: ReactNode
}) {
  const { t } = useApp()
  const [open, setOpen] = useState(false)
  const [all, setAll] = useState(false)
  if (!visible) return null
  return (
    <div className="flex flex-col gap-0.5 pl-2.5">
      <button
        type="button"
        className="flex h-7 cursor-pointer items-center gap-1.5 rounded-lg px-2 text-xs text-ink-secondary hover:bg-hover"
        data-testid={`project-bot-runs-toggle-${projectId}`}
        aria-expanded={open}
        onClick={() => setOpen(!open)}
      >
        <ChevronRight
          aria-hidden
          size={13}
          className={open ? "rotate-90" : ""}
        />
        {t.projectBotRuns}
        <span className="rounded bg-subtle px-1 text-ink-muted tabular-nums">
          ({tasks.length})
        </span>
        {!open && badge}
      </button>
      {open && (
        <div
          className="flex flex-col gap-0.5 pl-2"
          data-testid={`project-bot-runs-list-${projectId}`}
        >
          {(all ? tasks : tasks.slice(0, limit)).map((task) => (
            <RunRow key={task.id} task={task} projectName={projectName} />
          ))}
          {tasks.length > limit && (
            <button
              type="button"
              className="cursor-pointer rounded-lg px-2 py-1 text-left text-xs text-ink-muted hover:bg-hover"
              onClick={() => setAll(!all)}
            >
              {all ? t.showLess : t.showAllRuns(tasks.length)}
            </button>
          )}
        </div>
      )}
    </div>
  )
}

function RunRow({
  task,
  projectName,
}: {
  task: DelegatedTask
  projectName?: string
}) {
  const { stores, t, navigate, setInspector } = useApp()
  const activity = useActivityInput()
  const parent = activity.threads.get(task.parentThreadId)
  const home = useStore(stores.workspace).find((w) => w.id === task.workspaceId)
  const agents = useStore(stores.agent)
  const origin = agents.find((a) => a.id === home?.botAgentId)
  const agent = agents.find((a) => a.id === task.targetAgentProfileId)
  const { kind, label } = activity.gates.has(task.childThreadId)
    ? { kind: "needs-you", label: t.needsYou }
    : delegatedTaskStatusMeta(task.status, t)
  const dot =
    kind === "needs-you" || kind === "queued"
      ? "bg-[var(--status-warn-dot)]"
      : kind === "running"
        ? "animate-pulse bg-[var(--status-run-dot)]"
        : kind === "failed"
          ? "bg-[var(--status-fail-dot)]"
          : "bg-ink-muted/40"

  function open() {
    if (!parent) return
    const { path } = resolveSubagentWorktree(
      stores.worktree.getSnapshot(),
      task.worktreeId ?? activity.threads.get(task.childThreadId)?.worktreeId,
    )
    navigate({
      kind: "channel",
      channelId: parent.channelId,
      threadId: parent.id,
    })
    setInspector({
      kind: "subagent",
      origin: "heph",
      taskId: task.id,
      childThreadId: task.childThreadId,
      parentThreadId: parent.id,
      title: task.title,
      workspaceId: task.workspaceId,
      channelId: parent.channelId,
      worktreePath: path,
    })
  }
  return (
    <button
      type="button"
      className="flex h-8 cursor-pointer items-center gap-1.5 rounded-lg px-2 text-left text-xs text-ink-primary hover:bg-hover"
      data-testid={`project-bot-run-${task.id}`}
      disabled={!parent}
      onClick={open}
      title={task.title}
    >
      {agent && <AgentAvatar {...agent} size="xs" />}
      <span className="min-w-0 flex-1 truncate">
        {displayRunTitle(task.title, projectName)}
      </span>
      {origin && (
        <span className="max-w-[35%] truncate rounded bg-subtle px-1 text-ink-secondary">
          {origin.name}
        </span>
      )}
      <span
        role="img"
        aria-label={label}
        title={label}
        className={`size-1.5 shrink-0 rounded-full ${dot}`}
      />
    </button>
  )
}
