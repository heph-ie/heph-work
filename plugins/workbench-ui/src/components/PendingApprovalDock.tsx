import {
  type DelegatedQuestion,
  type DelegatedTask,
  normalizeGateOption,
} from "@heph/protocol"
import { ArrowUpRight } from "lucide-react"
import { useState } from "react"
import { useApp } from "../app-context.js"
import { useStore } from "../hooks.js"
import { isImeCompositionKey } from "../lib/ime.js"
import { collectDescendantTasks } from "../lib/project-helpers.js"
import { AgentAvatar } from "../primitives/AgentAvatar.js"
import { Button } from "../primitives/Button.js"
import { ApprovalCard } from "./ApprovalCard.js"

function DelegatedQuestionCard({ question }: { question: DelegatedQuestion }) {
  const { client, t } = useApp()
  const [draft, setDraft] = useState("")
  const [submitting, setSubmitting] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const options = (question.options ?? [])
    .map((raw) => normalizeGateOption(raw))
    .filter((opt): opt is NonNullable<typeof opt> => opt !== undefined)

  function submitAnswer(answer: string) {
    const trimmed = answer.trim()
    if (!trimmed || submitting) {
      return
    }
    setSubmitting(true)
    setError(null)
    void client
      .call("delegatedQuestion.resolve", {
        questionId: question.id,
        answer: trimmed,
      })
      .then(() => {
        setDraft("")
      })
      .catch((cause: unknown) => {
        setError(
          cause instanceof Error && cause.message.trim().length > 0
            ? cause.message
            : t.requestFailed,
        )
      })
      .finally(() => {
        setSubmitting(false)
      })
  }

  return (
    <div
      className="overflow-hidden rounded-[10px] bg-surface shadow-hairline"
      data-testid={`delegated-question-card-${question.id}`}
    >
      <div className="flex items-start justify-between gap-2.5 border-b border-hairline px-3.5 py-2.5">
        <div className="min-w-0 text-[13px] font-medium leading-[1.45] text-ink-primary">
          {question.question}
        </div>
      </div>
      <div className="flex flex-col gap-2.5 px-3.5 py-2.5">
        {options.length > 0 ? (
          <div className="flex flex-wrap gap-1.5">
            {options.map((option) => (
              <Button
                disabled={submitting}
                key={option.value}
                onClick={() => submitAnswer(option.value)}
                size="sm"
                title={option.description}
                variant="secondary"
              >
                {option.label}
              </Button>
            ))}
          </div>
        ) : null}
        {error !== null ? (
          <div
            className="rounded-[6px] bg-status-fail px-2.5 py-1.5 text-[12px] text-status-fail-fg"
            role="alert"
          >
            {error}
          </div>
        ) : null}
        <div className="flex items-center gap-2">
          <input
            className="h-8 min-w-0 flex-1 rounded-[7px] bg-subtle px-2.5 text-[13px] text-ink-primary shadow-[inset_0_0_0_0.5px_var(--border-hairline)] outline-none placeholder:text-ink-placeholder focus:shadow-[inset_0_0_0_1px_var(--accent-bg)]"
            data-testid={`delegated-question-input-${question.id}`}
            disabled={submitting}
            onChange={(event) => setDraft(event.target.value)}
            onKeyDown={(event) => {
              if (isImeCompositionKey(event)) {
                return
              }
              if (event.key === "Enter") {
                event.preventDefault()
                submitAnswer(draft)
              }
            }}
            placeholder={t.answerQuestionPlaceholder}
            type="text"
            value={draft}
          />
          <Button
            data-testid={`delegated-question-answer-${question.id}`}
            disabled={draft.trim() === "" || submitting}
            loading={submitting}
            onClick={() => submitAnswer(draft)}
            size="sm"
            variant="primary"
          >
            {t.answerQuestion}
          </Button>
        </div>
      </div>
    </div>
  )
}

function BubbledSubagentHeader({
  task,
  channelId,
  kind,
  id,
}: {
  task: DelegatedTask
  channelId?: string
  kind: "gate" | "question"
  id: string
}) {
  const { stores, t, setInspector } = useApp()
  const agents = useStore(stores.agent)
  const worktrees = useStore(stores.worktree)
  const worktreePath = worktrees.find((w) => w.id === task.worktreeId)?.path
  const subAgent = agents.find((a) => a.id === task.targetAgentProfileId)
  const subAgentName = subAgent?.name ?? task.targetAgentProfileId
  return (
    <div className="flex items-center justify-between gap-2">
      <div
        className="inline-flex min-w-0 w-fit items-center gap-1.5 rounded-full bg-subtle px-2 py-0.5 text-[11.5px] text-ink-secondary shadow-[inset_0_0_0_0.5px_var(--border-hairline)]"
        data-testid={`bubbled-${kind}-pill-${id}`}
      >
        <AgentAvatar
          avatar={subAgent?.avatar}
          name={subAgentName}
          providerId={subAgent?.providerId ?? task.targetAgentProfileId}
          ringBg="var(--bg-subtle)"
          size="sm"
        />
        <span className="truncate font-medium text-ink-primary">
          {subAgentName}
        </span>
        <span className="shrink-0 text-ink-muted">· {t.fromSubagent}</span>
      </div>

      <Button
        aria-label={t.openConversation}
        title={t.openConversation}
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
  workspaceId?: string
  channelId?: string
  compact?: boolean
  includeDescendants?: boolean
}) {
  const { stores, streamWidth } = useApp()
  const gates = useStore(stores.gate)
  const tasks = useStore(stores.delegatedTask)
  const questions = useStore(stores.delegatedQuestion)
  const descendants = includeDescendants
    ? collectDescendantTasks(threadId, tasks)
    : []
  const taskByChildThreadId = new Map(
    descendants.map((task) => [task.childThreadId, task]),
  )
  const inScope = (id: string) => id === threadId || taskByChildThreadId.has(id)
  const pendingGates = gates.filter(
    (g) => g.status === "pending" && inScope(g.threadId),
  )
  const pendingQuestions = questions.filter(
    (q) =>
      q.status === "pending" &&
      (inScope(q.childThreadId) ||
        (includeDescendants && q.parentThreadId === threadId)),
  )
  if (!pendingGates.length && !pendingQuestions.length) return null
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
        <div className="mx-3 -mb-3 flex max-h-[42vh] flex-col gap-2 overflow-y-auto rounded-t-[14px] border border-b-0 border-hairline bg-tray px-3 pt-2.5 pb-5 shadow-[0_-2px_10px_-6px_light-dark(#0001,#0008)] [&>*]:shrink-0">
          {pendingGates.map((gate) => {
            const task = taskByChildThreadId.get(gate.threadId)
            if (!task) return <ApprovalCard key={gate.id} gate={gate} />
            return (
              <div
                className="flex flex-col gap-1"
                data-testid={`bubbled-gate-${gate.id}`}
                key={gate.id}
              >
                <BubbledSubagentHeader
                  task={task}
                  channelId={channelId}
                  kind="gate"
                  id={gate.id}
                />
                <ApprovalCard gate={gate} />
              </div>
            )
          })}

          {pendingQuestions.map((question) => {
            const task =
              question.childThreadId !== threadId
                ? (taskByChildThreadId.get(question.childThreadId) ??
                  tasks.find((t) => t.id === question.taskId))
                : undefined
            return (
              <div key={question.id} className="flex flex-col gap-1">
                {task && (
                  <BubbledSubagentHeader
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
        </div>
      </div>
    </div>
  )
}
