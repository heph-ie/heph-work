import type {
  AgentProfile,
  DelegatedTask,
  MessageNotice,
  Thread,
} from "@heph/protocol"
import { ChevronDown, ChevronRight, GitFork, GitMerge } from "lucide-react"
import { memo, type ReactNode, useState } from "react"
import { useApp } from "../app-context.js"
import { useStore } from "../hooks.js"
import { providerText } from "../lib/provider-text.js"

export const noticeClass =
  "flex min-w-0 items-center justify-center gap-2 text-[12px] text-ink-muted before:h-[0.5px] before:flex-1 before:bg-hairline after:h-[0.5px] after:flex-1 after:bg-hairline"

const chip = "shrink-0 rounded-full bg-hover px-2 py-0.5 text-[11px]"

function NoticeDetails({ text }: { text: string }) {
  return (
    <pre className="mt-2 max-h-60 overflow-y-auto whitespace-pre-wrap break-words rounded-lg bg-subtle p-3 font-mono text-[12px] text-ink-secondary">
      {providerText(text)}
    </pre>
  )
}

function ContextNotice({
  messageId,
  threadId,
  notice,
}: {
  messageId: string
  threadId: string
  notice: Extract<MessageNotice, { kind: "context_handoff" }>
}) {
  const { stores, t } = useApp()
  const [open, setOpen] = useState(false)
  const handoffs = useStore(stores.contextHandoff)
  const detail = handoffs.find(
    (item) => item.id === notice.handoffId && item.threadId === threadId,
  )?.renderedText
  const preview = providerText(notice.preview)
  const Chevron = open ? ChevronDown : ChevronRight
  const content = (
    <>
      <span className="shrink-0">{t.handoffContext}</span>
      <span className={`${chip} font-mono`}>
        {notice.fromVersion !== undefined && `v${notice.fromVersion} → `}v
        {notice.toVersion}
      </span>
      {preview && (
        <span className="truncate" title={preview}>
          {preview}
        </span>
      )}
    </>
  )
  return (
    <div data-testid={`handoff-bundle-${messageId}`}>
      <div className={noticeClass}>
        {detail ? (
          <button
            type="button"
            className={noticeAction}
            aria-expanded={open}
            onClick={() => setOpen(!open)}
          >
            <Chevron aria-hidden className="shrink-0" size={12} />
            {content}
          </button>
        ) : (
          content
        )}
      </div>
      {open && detail && <NoticeDetails text={detail} />}
    </div>
  )
}

const noticeAction =
  "inline-flex min-w-0 max-w-[80%] cursor-pointer items-center gap-1.5 rounded-[6px] px-1.5 py-0.5 hover:bg-hover hover:text-ink-primary"

function forkTitle(title: string) {
  const prefix = "Fork · "
  return title.startsWith(prefix) ? title.slice(prefix.length) : title
}

export const SystemNoticeRow = memo(function SystemNoticeRow({
  messageId,
  threadId: parentId,
  notice,
  agents,
  threads,
  tasks,
  channelId,
}: {
  notice: MessageNotice
  messageId: string
  threadId: string
  agents: readonly AgentProfile[]
  threads: readonly Thread[]
  tasks: readonly DelegatedTask[]
  channelId?: string
}) {
  const { t, navigate } = useApp()
  const [expanded, setExpanded] = useState(false)
  if (notice.kind === "gate_resolved") {
    return (
      <div className={noticeClass} data-testid="gate-resolved-notice">
        {notice.gateKind === "permission"
          ? t.permissionNotice
          : t.questionNotice}
        <span className={chip}>{t[notice.outcome]}</span>
      </div>
    )
  }
  if (notice.kind === "context_handoff") {
    return (
      <ContextNotice
        notice={notice}
        messageId={messageId}
        threadId={parentId}
      />
    )
  }

  const threadId =
    notice.kind === "fork_merged" ? notice.sourceThreadId : notice.childThreadId
  const thread = threads.find((item) => item.id === threadId)
  const targetChannel = thread?.channelId ?? channelId
  let testId: string | undefined
  let icon: ReactNode
  let label: string
  let summary: string | undefined
  if (notice.kind === "fork_created") {
    testId = `fork-notice-${messageId}`
    icon = <GitFork aria-hidden className="shrink-0" size={12} />
    label = t.forkedBranch(
      forkTitle(notice.childTitle || thread?.title || t.forkedThread),
    )
  } else if (notice.kind === "fork_merged") {
    testId = `merge-notice-${messageId}`
    icon = <GitMerge aria-hidden className="shrink-0" size={12} />
    label = t.mergedBranch(
      forkTitle(notice.sourceTitle || thread?.title || t.forkedThread),
    )
    summary = notice.hasDelta
      ? providerText(notice.summary)
      : t.mergeBackNoDelta
  } else {
    if (notice.kind === "delegation_settled")
      summary = providerText(notice.summary)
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
  const multiline = summary && (summary.includes("\n") || summary.length > 100)
  const Chevron = expanded ? ChevronDown : ChevronRight
  const content = (
    <>
      {icon}
      <span className="truncate">{label}</span>
    </>
  )
  return (
    <div data-testid={testId}>
      <div className={noticeClass}>
        {targetChannel ? (
          <button
            className={noticeAction}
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
        {multiline ? (
          <button
            type="button"
            className={`${noticeAction} shrink-0`}
            aria-expanded={expanded}
            onClick={() => setExpanded(!expanded)}
          >
            <Chevron aria-hidden size={12} />
            {t.mergeSummary}
          </button>
        ) : summary ? (
          <span className="max-w-[50%] truncate" title={summary}>
            {summary}
          </span>
        ) : null}
      </div>
      {multiline && expanded && summary && <NoticeDetails text={summary} />}
    </div>
  )
})
