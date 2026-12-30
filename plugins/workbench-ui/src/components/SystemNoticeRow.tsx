import type {
  AgentProfile,
  DelegatedTask,
  MessageNotice,
  Thread,
} from "@heph/protocol"
import {
  ChevronDown,
  ChevronRight,
  GitFork,
  GitMerge,
  MessagesSquare,
  Minimize2,
  Workflow,
} from "lucide-react"
import { memo, type ReactNode, useState } from "react"
import { useApp } from "../app-context.js"
import { useStore } from "../hooks.js"
import { providerText } from "../lib/provider-text.js"

export const noticeClass =
  "flex min-w-0 items-center gap-2 py-0.5 text-xs text-ink-muted"

const boundaryClass = `${noticeClass} border-t-[0.5px] border-hairline pt-2`

const chip = "shrink-0 rounded-full bg-hover px-2 py-0.5 text-[11px]"

function NoticeDetails({ text }: { text: string }) {
  return (
    <pre className="mt-2 max-h-60 overflow-y-auto whitespace-pre-wrap break-words rounded-lg bg-subtle p-3 font-mono text-[12px] text-ink-secondary">
      {providerText(text)}
    </pre>
  )
}

function ContextNotice({
  testId,
  detail,
  children,
}: {
  testId: string
  detail?: string
  children: ReactNode
}) {
  const [open, setOpen] = useState(false)
  const Chevron = open ? ChevronDown : ChevronRight
  return (
    <div data-testid={testId}>
      <div className={boundaryClass}>
        {detail ? (
          <button
            type="button"
            className={noticeAction}
            aria-expanded={open}
            onClick={() => setOpen(!open)}
          >
            <Chevron aria-hidden className="shrink-0" size={12} />
            {children}
          </button>
        ) : (
          children
        )}
      </div>
      {open && detail && <NoticeDetails text={detail} />}
    </div>
  )
}

export function CompactingContextRow() {
  const { t } = useApp()
  return (
    <ContextNotice testId="compaction-progress">
      <Minimize2
        aria-hidden
        className="shrink-0 motion-safe:animate-pulse"
        size={14}
      />
      <span aria-live="polite" className="truncate">
        {t.contextCompacting}
      </span>
    </ContextNotice>
  )
}

function HandoffNotice({
  messageId,
  threadId,
  notice,
}: {
  messageId: string
  threadId: string
  notice: Extract<MessageNotice, { kind: "context_handoff" }>
}) {
  const { stores, t } = useApp()
  const handoffs = useStore(stores.contextHandoff)
  const detail = handoffs.find(
    (item) => item.id === notice.handoffId && item.threadId === threadId,
  )?.renderedText
  const preview = providerText(notice.preview)
  return (
    <ContextNotice testId={`handoff-bundle-${messageId}`} detail={detail}>
      <MessagesSquare aria-hidden className="shrink-0" size={14} />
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
    </ContextNotice>
  )
}

export function compactTokenCount(total: number) {
  return total >= 1000 ? `${(total / 1000).toFixed(1)}k` : String(total)
}

const noticeAction =
  "inline-flex min-w-0 max-w-[80%] cursor-pointer items-center gap-1.5 rounded-[6px] py-0.5 hover:bg-hover hover:text-ink-primary"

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
  if (notice.kind === "gate_resolved") return null
  if (notice.kind === "context_compacted") {
    const { beforeTokens, afterTokens } = notice
    return (
      <ContextNotice
        testId={`compaction-notice-${messageId}`}
        detail={notice.summary?.trim()}
      >
        <Minimize2 aria-hidden className="shrink-0" size={14} />
        <span className="truncate">
          {notice.trigger === "auto"
            ? t.contextCompactedAuto
            : t.contextCompacted}
        </span>
        {beforeTokens !== undefined &&
          afterTokens !== undefined &&
          afterTokens < beforeTokens && (
            <span className={`${chip} font-mono`}>
              {compactTokenCount(beforeTokens)} →{" "}
              {compactTokenCount(afterTokens)}
            </span>
          )}
      </ContextNotice>
    )
  }
  if (notice.kind === "context_handoff") {
    return (
      <HandoffNotice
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
    icon = <GitFork aria-hidden className="shrink-0" size={14} />
    label = t.forkedBranch(
      forkTitle(notice.childTitle || thread?.title || t.forkedThread),
    )
  } else if (notice.kind === "fork_merged") {
    testId = `merge-notice-${messageId}`
    icon = <GitMerge aria-hidden className="shrink-0" size={14} />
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
    icon = <Workflow aria-hidden className="shrink-0" size={14} />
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
      <div
        className={
          notice.kind === "fork_created" || notice.kind === "fork_merged"
            ? boundaryClass
            : noticeClass
        }
      >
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
