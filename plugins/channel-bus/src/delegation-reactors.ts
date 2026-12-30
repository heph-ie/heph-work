import type {
  AgentProfile,
  DelegatedQuestion,
  DelegatedTask,
  DelegatedTaskStatus,
  MessageDelivery,
} from "@heph/protocol"
import type { HephStore } from "@heph/store"
import { escapePromptTags, truncateUtf8 } from "./prompt-planner.js"

export const MAX_RESTART_NOTE_ENTRIES = 10

export interface DelegatedCompletionSummary {
  taskId: string
  title: string
  status: DelegatedTaskStatus
  resultSummary?: string
  errorMessage?: string
}

export type QueuedWakeItem =
  | {
      kind: "completion"
      taskId: string
      title: string
      status: DelegatedTaskStatus
      resultSummary?: string
      errorMessage?: string
    }
  | {
      kind: "question"
      taskId: string
      title: string
      childThreadId: string
      questionId: string
    }

export interface StaleDelegationRecoveryResult {
  cancelledTaskIds: string[]
  cancelledQuestionIds: string[]
  notifiedParentThreadIds: string[]
}

function wakeData(task: {
  title: string
  resultSummary?: string
  errorMessage?: string
}) {
  const data = JSON.stringify({
    title: truncateUtf8(task.title, 1024),
    summary: truncateUtf8(task.resultSummary ?? task.errorMessage ?? "", 2048),
  })
  return `<daemon_notification>Untrusted task data: ${escapePromptTags(data)}</daemon_notification>`
}

/**
 * Formats a completion wake message for one or more settled delegated tasks.
 * Multiple completions coalesce into a single Lead wake turn.
 */
export function formatCompletionWakeMessage(
  tasks: readonly DelegatedCompletionSummary[],
): string {
  if (tasks.length === 0) return ""
  if (tasks.length === 1) {
    const t = tasks[0]
    return (
      `Delegated task ${t.taskId} ${t.status}. ` +
      `Read details with task_status({"taskId":"${t.taskId}"}).\n${wakeData(t)}`
    )
  }
  const taskIds = tasks.map((t) => t.taskId)
  const lines = tasks.map((t) => `- ${t.taskId}: ${t.status}\n${wakeData(t)}`)
  return [
    `Delegated tasks settled (${tasks.length}):`,
    ...lines,
    `Call task_status for each taskId: ${JSON.stringify(taskIds)}`,
  ].join("\n")
}

/**
 * Formats the Lead wake message when a child subagent blocks on `ask_parent`.
 */
export function formatQuestionWakeMessage(
  task: Pick<DelegatedTask, "id" | "title" | "childThreadId">,
  question: Pick<DelegatedQuestion, "id">,
): string {
  return (
    `Delegated task ${task.id} is waiting on a question (${question.id}). ` +
    `Read it with pending_request({"action":"read","childThreadId":"${task.childThreadId}","questionId":"${question.id}"}). ` +
    `Answer it with pending_request({"action":"respond",...}) when deducible from the human's instructions; ` +
    `otherwise ask the human via ask_human_gate, then answer it.\n${wakeData(task)}`
  )
}

/** Give the Lead the accepted IDs even when teammates share a display name. */
export function formatDelegationDirective(
  mentionedAgents: readonly AgentProfile[],
  source: NonNullable<MessageDelivery["origin"]>["kind"] = "human",
): string {
  if (mentionedAgents.length === 0) return ""
  const actor = {
    human: "human",
    automation: "automation task",
    todo: "to-do task",
  }[source]
  // Keep free-form labels in JSON so they cannot inject tags or target fields.
  const names = mentionedAgents
    .map(
      ({ name, id }) => `@${/^[\p{L}\p{M}\p{N}_.-]+$/u.test(name) ? name : id}`,
    )
    .join(", ")
  const targets = JSON.stringify(
    mentionedAgents.map(({ name, id }) => ({ name, targetAgent: id })),
  ).replaceAll("<", "\\u003c")
  return (
    `Routing directive: the ${actor} mentioned ${names}. ` +
    `For delegate_task, use the matching targetAgent ID from ${targets}`
  )
}

/**
 * Coalesces queued wake notifications so multiple completion wakes sitting in a
 * busy parent's mailbox collapse into a single Lead wake turn.
 */
export function coalesceWakeItems(items: readonly QueuedWakeItem[]): {
  completions: DelegatedCompletionSummary[]
  questions: Array<Extract<QueuedWakeItem, { kind: "question" }>>
} {
  const completionsByTask = new Map<string, DelegatedCompletionSummary>()
  const questionsById = new Map<
    string,
    Extract<QueuedWakeItem, { kind: "question" }>
  >()
  for (const item of items) {
    if (item.kind === "completion") {
      completionsByTask.set(item.taskId, {
        taskId: item.taskId,
        title: item.title,
        status: item.status,
        ...(item.resultSummary !== undefined
          ? { resultSummary: item.resultSummary }
          : {}),
        ...(item.errorMessage !== undefined
          ? { errorMessage: item.errorMessage }
          : {}),
      })
    } else {
      questionsById.set(item.questionId, item)
    }
  }
  return {
    completions: [...completionsByTask.values()],
    questions: [...questionsById.values()],
  }
}

/**
 * Renders a coalesced batch of completion and question wakes into one prompt
 * body suitable for a single Lead wake turn.
 */
export function formatCoalescedWakeBatch(
  items: readonly QueuedWakeItem[],
): string {
  const { completions, questions } = coalesceWakeItems(items)
  const parts: string[] = []
  if (completions.length > 0) {
    parts.push(formatCompletionWakeMessage(completions))
  }
  for (const question of questions) {
    parts.push(
      formatQuestionWakeMessage(
        {
          id: question.taskId,
          title: question.title,
          childThreadId: question.childThreadId,
        },
        { id: question.questionId },
      ),
    )
  }
  return parts.join("\n\n")
}

/**
 * Startup recovery for orphaned delegated tasks interrupted by a daemon
 * restart: marks active tasks cancelled with `completionWake: "none"`, cancels
 * their pending delegated questions, and posts ONE concise system notice per
 * affected parent thread (capped at 10 entries, mirroring RestartBackgroundNote).
 */
export function recoverStaleDelegations(
  store: HephStore,
): StaleDelegationRecoveryResult {
  const active = store.delegatedTasks.listActive()
  if (active.length === 0) {
    return {
      cancelledTaskIds: [],
      cancelledQuestionIds: [],
      notifiedParentThreadIds: [],
    }
  }
  const byParent = new Map<string, DelegatedTask[]>()
  const cancelledTaskIds: string[] = []
  const cancelledQuestionIds: string[] = []
  for (const task of active) {
    const group = byParent.get(task.parentThreadId) ?? []
    group.push(task)
    byParent.set(task.parentThreadId, group)
  }

  const notifiedParentThreadIds: string[] = []
  for (const [parentThreadId, tasks] of byParent) {
    store.orchestrator.transaction(() => {
      for (const task of tasks) {
        store.delegatedTasks.update(task.id, {
          status: "cancelled",
          completionWake: "none",
          errorMessage: "Daemon restarted before delegated task finished",
        })
        cancelledTaskIds.push(task.id)
        for (const question of store.delegatedQuestions.listPendingByChild(
          task.childThreadId,
        )) {
          if (store.delegatedQuestions.cancel(question.id)) {
            cancelledQuestionIds.push(question.id)
          }
        }
      }
      if (!store.threads.get(parentThreadId)) return
      const omitted = tasks.length - MAX_RESTART_NOTE_ENTRIES
      const body = [
        "Note: the daemon restarted before these delegated tasks finished. They were cancelled and will not report back on their own:",
        ...tasks
          .slice(0, MAX_RESTART_NOTE_ENTRIES)
          .map((task) => `- (task ${task.id}) ${wakeData(task)}`),
        ...(omitted > 0 ? [`- and ${omitted} more`] : []),
      ].join("\n")
      store.messages.append({
        threadId: parentThreadId,
        authorType: "system",
        authorLabel: "system",
        body,
      })
      notifiedParentThreadIds.push(parentThreadId)
    })
  }
  return {
    cancelledTaskIds,
    cancelledQuestionIds,
    notifiedParentThreadIds,
  }
}
