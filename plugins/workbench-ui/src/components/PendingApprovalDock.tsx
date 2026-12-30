import type {
  DecisionGate,
  DelegatedQuestion,
  DelegatedTask,
} from "@heph/protocol"
import { Button } from "@heph/ui"
import { ArrowUpRight } from "lucide-react"
import { useEffect, useState } from "react"
import { useApp } from "../app-context.js"
import { useStore } from "../hooks.js"
import { resolveAgentIdentity } from "../lib/agent-identity.js"
import { useAgentLabels } from "../lib/useAgentLabels.js"
import {
  useActivityInput,
  useThreadActivity,
} from "../lib/useThreadActivity.js"
import { AgentAvatar } from "../primitives/AgentAvatar.js"
import { ApprovalCard } from "./ApprovalCard.js"
import { QuestionReply } from "./QuestionReply.js"

function DelegatedQuestionCard({ question }: { question: DelegatedQuestion }) {
  const { client, t } = useApp()
  const [draft, setDraft] = useState("")
  const [submitting, setSubmitting] = useState(false)
  const [error, setError] = useState<string>()

  async function submitAnswer(answer: string) {
    if (!answer || submitting) return
    setSubmitting(true)
    setError(undefined)
    try {
      await client.call("delegatedQuestion.resolve", {
        questionId: question.id,
        answer,
      })
      setDraft("")
    } catch (cause) {
      setError(
        cause instanceof Error && cause.message
          ? cause.message
          : t.requestFailed,
      )
    } finally {
      setSubmitting(false)
    }
  }

  return (
    <div
      className="flex flex-col gap-1.5"
      data-testid={`delegated-question-card-${question.id}`}
    >
      <div className="text-[12.5px] text-ink-primary [overflow-wrap:anywhere]">
        {question.question}
      </div>
      {error && (
        <div className="text-[12px] text-status-fail-fg" role="alert">
          {error}
        </div>
      )}
      <QuestionReply
        id={question.id}
        options={question.options}
        draft={draft}
        setDraft={setDraft}
        submitting={submitting}
        onAnswer={submitAnswer}
      />
    </div>
  )
}

function DecisionSource({
  task,
  channelId,
  kind,
  id,
  agentId,
  breadcrumb,
}: {
  task?: DelegatedTask
  channelId?: string
  kind: "gate" | "question"
  id: string
  agentId?: string
  breadcrumb?: string
}) {
  const { stores, t, setInspector } = useApp()
  const labels = useAgentLabels()
  const worktrees = useStore(stores.worktree)
  const worktreePath = worktrees.find(
    (w) => w.id === task?.worktreeId && w.status === "active",
  )?.path
  const sourceId = agentId ?? task?.targetAgentProfileId
  const agent = sourceId ? labels.get(sourceId) : undefined
  const { label: name, brandId } =
    agent?.identity ?? resolveAgentIdentity({ id: sourceId })
  return (
    <div className="flex flex-wrap items-center gap-x-2 gap-y-1 text-[11.5px] text-ink-secondary">
      {kind === "gate" && (
        <span className="font-medium text-status-warn-fg">{t.needsYou}</span>
      )}
      {sourceId && (
        <div
          className="inline-flex min-w-0 max-w-full items-center gap-1.5 rounded-full bg-subtle px-2 py-0.5 shadow-hairline"
          data-testid={task ? `bubbled-${kind}-pill-${id}` : undefined}
        >
          <AgentAvatar
            kind={agent?.kind}
            avatar={agent?.avatar}
            name={name}
            providerId={brandId ?? "?"}
            ringBg="var(--bg-subtle)"
            size="sm"
          />
          <span className="truncate font-medium text-ink-primary">{name}</span>
          {task && (
            <span className="shrink-0 text-ink-muted">· {t.fromSubagent}</span>
          )}
        </div>
      )}
      {breadcrumb && (
        <span className="min-w-0 flex-1 basis-28 [overflow-wrap:anywhere]">
          {breadcrumb}
        </span>
      )}
      {task && (
        <Button
          aria-label={t.openConversation}
          title={t.openConversation}
          className="ml-auto"
          data-testid={`bubbled-${kind}-open-${id}`}
          onClick={() =>
            setInspector({
              kind: "subagent",
              taskId: task.id,
              childThreadId: task.childThreadId,
              parentThreadId: task.parentThreadId,
              title: task.title,
              workspaceId: task.workspaceId,
              channelId,
              ...(worktreePath ? { worktreePath } : {}),
            })
          }
          size="icon-sm"
          variant="ghost"
        >
          <ArrowUpRight aria-hidden size={15} />
        </Button>
      )}
    </div>
  )
}

function FocusedApproval({
  gates,
  threadId,
  channelId,
  tasks,
}: {
  gates: DecisionGate[]
  threadId: string
  channelId?: string
  tasks: Map<string, DelegatedTask>
}) {
  const { stores, t } = useApp()
  const { threads, turns } = useActivityInput()
  const worktrees = useStore(stores.worktree)
  const workspaces = useStore(stores.workspace)
  const channels = useStore(stores.channel)
  // Gate timestamps are the only ordering shared by all levels of delegation.
  const pending = gates.toSorted((a, b) =>
    a.createdAt.localeCompare(b.createdAt),
  )
  const [focusId, setFocusId] = useState(pending[0].id)
  const [drafts, setDrafts] = useState(() => new Map<string, string>())
  useEffect(() => {
    setDrafts((current) => {
      if (!current.size) return current
      const ids = new Set(gates.map((gate) => gate.id))
      const kept = [...current].filter(([id]) => ids.has(id))
      return kept.length === current.size ? current : new Map(kept)
    })
  }, [gates])
  const index = Math.max(
    0,
    pending.findIndex((gate) => gate.id === focusId),
  )
  const gate = pending[index]
  const thread = threads.get(gate.threadId)
  const task = tasks.get(gate.threadId)
  const bubbled = gate.threadId !== threadId ? task : undefined
  const channel = channels.find(
    (c) => c.id === (thread?.channelId ?? channelId),
  )
  const turn = turns.get(gate.threadId)?.find((turn) => turn.id === gate.turnId)
  const agentId =
    turn?.agentProfileId ??
    task?.targetAgentProfileId ??
    thread?.activeAgentProfileId ??
    channel?.leadAgentId
  const treeId = thread?.worktreeId ?? task?.worktreeId
  const worktree = worktrees.find((w) => w.id === treeId)
  const tree = worktree?.status === "active" ? worktree : undefined
  const location =
    tree?.path ??
    (worktree ? undefined : treeId) ??
    thread?.repoPath ??
    workspaces.find((ws) => ws.id === gate.workspaceId)?.rootPath ??
    t.startPageWorktreeOff

  // Either side of the task/thread pair may arrive first over the event stream.
  const ancestry = new Map<string, string>()
  let id: string | undefined = gate.threadId
  while (id && !ancestry.has(id)) {
    const node = threads.get(id)
    const job = tasks.get(id)
    ancestry.set(id, node?.title?.trim() || job?.title || channel?.name || id)
    id = node?.parentThreadId ?? job?.parentThreadId
  }
  return (
    <div
      className="flex flex-col gap-1.5"
      data-testid={bubbled ? `bubbled-gate-${gate.id}` : undefined}
    >
      <DecisionSource
        task={bubbled}
        agentId={agentId}
        channelId={thread?.channelId ?? channelId}
        kind="gate"
        id={gate.id}
        breadcrumb={[...ancestry.values()].reverse().join(" → ")}
      />
      <ApprovalCard
        key={gate.id}
        gate={gate}
        branch={tree?.branch}
        worktreePath={location}
        remaining={pending.length}
        onNext={() => setFocusId(pending[(index + 1) % pending.length].id)}
        draft={drafts.get(gate.id) ?? ""}
        setDraft={(draft) =>
          setDrafts((current) => new Map(current).set(gate.id, draft))
        }
      />
    </div>
  )
}

export function PendingApprovalDock({
  threadId,
  channelId,
  compact = false,
  includeDescendants = true,
}: {
  threadId: string
  channelId?: string
  compact?: boolean
  includeDescendants?: boolean
}) {
  const { stores, streamWidth, t } = useApp()
  const tasks = useStore(stores.delegatedTask)
  const { humanGates, pendingQuestions } = useThreadActivity(
    threadId,
    includeDescendants ? "tree" : "self",
  )
  if (!humanGates.length && !pendingQuestions.length) return null
  const byChild = new Map(
    tasks
      .filter((task) => !task.detachedAt)
      .map((task) => [task.childThreadId, task]),
  )
  return (
    <div
      data-testid="pending-approval-dock"
      className={`relative z-0 mx-auto w-full shrink-0 ${compact ? "px-3" : "px-5"}`}
    >
      <div
        className="mx-auto flex w-full flex-col"
        style={{
          maxWidth: compact
            ? undefined
            : `${streamWidth === "full" ? 720 : Math.min(streamWidth, 720)}px`,
        }}
      >
        <div className="mx-3 mb-1.5 flex max-h-[42vh] flex-col gap-2 overflow-y-auto rounded-[14px] bg-tray px-3 py-2.5 shadow-hairline [&>*]:shrink-0">
          {humanGates.length > 0 && (
            <FocusedApproval
              key={threadId}
              gates={humanGates}
              threadId={threadId}
              channelId={channelId}
              tasks={byChild}
            />
          )}
          {pendingQuestions.length > 0 && (
            <section
              aria-label={t.approvalQuestions}
              className="flex flex-col gap-1.5"
            >
              <div className="flex flex-wrap items-baseline gap-x-2 text-[11.5px]">
                <h3 className="font-medium text-ink-primary">
                  {t.approvalQuestions}
                </h3>
                <span className="text-ink-secondary">
                  {t.approvalLeadHandling}
                </span>
              </div>
              {pendingQuestions.map((question) => {
                const task =
                  question.childThreadId !== threadId
                    ? byChild.get(question.childThreadId)
                    : undefined
                return (
                  <div
                    key={question.id}
                    className="flex flex-col gap-1 rounded-[8px] bg-surface px-3 py-2 shadow-hairline"
                  >
                    {task && (
                      <DecisionSource
                        task={task}
                        channelId={channelId}
                        kind="question"
                        id={question.id}
                      />
                    )}
                    <DelegatedQuestionCard question={question} />
                  </div>
                )
              })}
            </section>
          )}
        </div>
      </div>
    </div>
  )
}
