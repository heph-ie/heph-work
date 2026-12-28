import type {
  AgentProfile,
  DelegatedTask,
  MessageNotice,
  Thread,
} from "@heph/protocol"
import { ChevronRight, GitFork, GitMerge } from "lucide-react"
import { memo, type ReactNode } from "react"
import { useApp } from "../app-context.js"

export const noticeClass =
  "flex min-w-0 items-center justify-center gap-2 text-[12px] text-ink-muted before:h-[0.5px] before:flex-1 before:bg-hairline after:h-[0.5px] after:flex-1 after:bg-hairline"

const chip = "shrink-0 rounded-full bg-hover px-2 py-0.5 text-[11px]"

export const SystemNoticeRow = memo(function SystemNoticeRow({
  notice,
  agents,
  threads,
  tasks,
  channelId,
}: {
  notice: MessageNotice
  agents: readonly AgentProfile[]
  threads: readonly Thread[]
  tasks: readonly DelegatedTask[]
  channelId?: string
}) {
  const { t, navigate } = useApp()
  if (notice.kind === "gate_resolved") {
    return (
      <div className={noticeClass} data-testid="gate-resolved-notice">
        {notice.gateKind === "permission"
          ? t.permissionNotice
          : t.waitingQuestion}
        <span className={chip}>{t[notice.outcome]}</span>
      </div>
    )
  }
  if (notice.kind === "context_handoff") {
    return (
      <div className={noticeClass}>
        <span className="shrink-0">{t.handoffContext}</span>
        <span className={`${chip} font-mono`}>v{notice.toVersion}</span>
        <span className="max-w-[55%] truncate" title={notice.preview}>
          {notice.preview}
        </span>
      </div>
    )
  }

  const threadId =
    notice.kind === "fork_merged" ? notice.sourceThreadId : notice.childThreadId
  const thread = threads.find((item) => item.id === threadId)
  const targetChannel = thread?.channelId ?? channelId
  let icon: ReactNode
  let label: string
  let summary: string | undefined
  if (notice.kind === "fork_created") {
    icon = <GitFork aria-hidden className="shrink-0" size={12} />
    label = t.forkedBranch(notice.childTitle || thread?.title || t.forkedThread)
  } else if (notice.kind === "fork_merged") {
    icon = <GitMerge aria-hidden className="shrink-0" size={12} />
    label = t.mergedBranch(
      notice.sourceTitle || thread?.title || t.forkedThread,
    )
    summary = notice.hasDelta ? notice.summary : t.mergeBackNoDelta
  } else {
    const task = tasks.find((item) => item.id === notice.taskId)
    const name =
      notice.kind === "delegation_started"
        ? notice.targetAgentName
        : agents.find((agent) => agent.id === task?.targetAgentProfileId)?.name
    const status =
      notice.kind === "delegation_started"
        ? "delegatedNotice"
        : notice.kind === "delegation_question"
          ? "waitingQuestion"
          : notice.status === "completed"
            ? "done"
            : notice.status
    const dot =
      status === "done"
        ? "bg-m-moss"
        : status === "failed"
          ? "bg-m-rose"
          : status === "waitingQuestion"
            ? "bg-m-violet"
            : "bg-m-steel"
    icon = (
      <span aria-hidden className={`size-1.5 shrink-0 rounded-full ${dot}`} />
    )
    label = [name || t.subagent, t[status], notice.title]
      .filter(Boolean)
      .join(" · ")
  }
  const content = (
    <>
      {icon}
      <span className="truncate">{label}</span>
    </>
  )
  return (
    <div className={noticeClass}>
      {targetChannel ? (
        <button
          className="inline-flex min-w-0 max-w-[80%] cursor-pointer items-center gap-1.5 rounded-[6px] px-1.5 py-0.5 hover:bg-hover hover:text-ink-primary"
          onClick={() =>
            navigate({ kind: "channel", channelId: targetChannel, threadId })
          }
          type="button"
        >
          {content}
          <ChevronRight aria-hidden className="shrink-0" size={12} />
        </button>
      ) : (
        content
      )}
      {summary ? (
        <span className="max-w-[50%] truncate" title={summary}>
          {summary}
        </span>
      ) : null}
    </div>
  )
})
