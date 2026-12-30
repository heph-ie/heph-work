import type {
  DecisionGate,
  DelegatedQuestion,
  DelegatedTask,
  DelegatedTaskStatus,
  MemberSession,
  Message,
  MessageDelivery,
  Thread,
  ThreadRuntimeHold,
  Turn,
} from "@heph/protocol"
import { isTerminalDelegatedTaskStatus } from "@heph/protocol"

export const activityPriority = [
  "idle",
  "unread_done",
  "waiting",
  "held",
  "running",
  "unseen_failed",
  "needs_you",
] as const
export type ActivityStatus = (typeof activityPriority)[number]

export function isHumanGate(gate: DecisionGate) {
  return (
    gate.status === "pending" &&
    (gate.kind === "permission" || gate.kind === "question")
  )
}

export interface ActivityInput {
  sessions?: readonly MemberSession[]
  threads: readonly Thread[]
  turns: readonly Turn[]
  tasks: readonly DelegatedTask[]
  questions: readonly DelegatedQuestion[]
  gates: readonly DecisionGate[]
  messages: readonly Message[]
  deliveries: readonly MessageDelivery[]
  holds: readonly ThreadRuntimeHold[]
}

// Build once per snapshot, including links present on only one side of a
// thread/task event pair. Descendant queries then only visit their own rows.
export function indexActivity(input: ActivityInput) {
  const tasks = input.tasks.filter((task) => !task.detachedAt)
  return {
    sessions: new Map(input.sessions?.map((s) => [s.id, s])),
    threads: new Map(input.threads.map((t) => [t.id, t])),
    children: Map.groupBy(input.threads, (t) => t.parentThreadId),
    tasks: Map.groupBy(tasks, (t) => t.parentThreadId),
    questions: Map.groupBy(
      input.questions.filter((q) => q.status === "pending"),
      (q) => q.childThreadId,
    ),
    parentQuestions: Map.groupBy(
      input.questions.filter((q) => q.status === "pending"),
      (q) => q.parentThreadId,
    ),
    gates: Map.groupBy(input.gates.filter(isHumanGate), (g) => g.threadId),
    turns: Map.groupBy(input.turns, (t) => t.threadId),
    messages: Map.groupBy(input.messages, (m) => m.threadId),
    deliveries: Map.groupBy(input.deliveries, (d) => d.threadId),
    holds: Map.groupBy(
      input.holds.filter((h) => h.backgroundTaskCount > 0),
      (h) => h.threadId,
    ),
  }
}

export function homeThreadIds(
  activity: ReturnType<typeof indexActivity>,
  workspaceId: string,
) {
  return (activity.children.get(undefined) ?? [])
    .filter((thread) => thread.workspaceId === workspaceId)
    .map((thread) => thread.id)
}

export function isDelegatedTaskActive(status: DelegatedTaskStatus) {
  return !isTerminalDelegatedTaskStatus(status)
}
export function selectThreadActivity(
  input: ReturnType<typeof indexActivity>,
  roots: string | readonly string[],
  scope: "tree" | "self" | "stop" = "tree",
) {
  const ids = new Set(typeof roots === "string" ? [roots] : roots)
  // Threads and tasks arrive independently. A thread link must not suppress
  // its matching task, but cycles must never count a root as its own child.
  const assigned = new Set(ids)
  const tasks: DelegatedTask[] = []
  const waitingThreads = new Set<string>()
  const questions = new Map<string, DelegatedQuestion>()
  const humanGates: DecisionGate[] = []
  const holds: ThreadRuntimeHold[] = []
  const queued: MessageDelivery[] = []
  let activeTurn = false
  let failed = false,
    done = false,
    running = false,
    waiting = false
  let latestAt: string | undefined
  function record(at: string) {
    if (!latestAt || at > latestAt) latestAt = at
  }
  // Set iteration visits newly inserted IDs once, including in cyclic graphs.
  for (const id of ids) {
    const thread = input.threads.get(id)
    const read = thread?.lastReadSeq ?? 0
    if (thread) record(thread.createdAt)
    if (scope === "tree")
      for (const child of input.children.get(id) ?? []) ids.add(child.id)
    if (scope !== "self") {
      for (const task of input.tasks.get(id) ?? []) {
        if (scope === "stop" && !isDelegatedTaskActive(task.status)) continue
        if (assigned.has(task.childThreadId)) continue
        assigned.add(task.childThreadId)
        tasks.push(task)
        ids.add(task.childThreadId)
        record(task.updatedAt)
      }
      for (const q of input.parentQuestions.get(id) ?? [])
        questions.set(q.id, q)
    }
    for (const q of input.questions.get(id) ?? []) questions.set(q.id, q)
    humanGates.push(...(input.gates.get(id) ?? []))
    holds.push(...(input.holds.get(id) ?? []))
    for (const d of input.deliveries.get(id) ?? []) {
      if (
        d.kind === "queue" &&
        ["claimed", "queued", "paused"].includes(d.status)
      )
        queued.push(d)
    }
    for (const message of input.messages.get(id) ?? []) {
      record(message.createdAt)
      if (message.sequence <= read) continue
      if (message.authorType === "agent") done = true
      if (message.notice?.kind === "delegation_settled") {
        failed ||= message.notice.status === "failed"
        done ||= message.notice.status === "completed"
      }
    }
    for (const turn of input.turns.get(id) ?? []) {
      record(turn.completedAt ?? turn.createdAt)
      activeTurn ||= ["running", "queued", "waiting_gate"].includes(turn.status)
      switch (turn.status) {
        case "running": {
          // Channel bus creates the turn before acquiring the path lock. Until
          // the session actually starts, this writer is still waiting.
          const session = input.sessions.get(turn.memberSessionId)
          if (
            input.questions.has(id) ||
            (session &&
              session.status !== "running" &&
              session.status !== "waiting_gate")
          ) {
            waitingThreads.add(id)
            waiting = true
          } else running = true
          break
        }
        case "queued":
        case "waiting_gate":
          waitingThreads.add(id)
          waiting = true
          break
        case "failed":
          failed ||= Math.max(1, turn.triggerSequence) > read
          break
        case "completed":
          done ||= Math.max(1, turn.triggerSequence) > read
          break
      }
    }
  }
  const activeTasks = tasks.filter((task) => isDelegatedTaskActive(task.status))
  running ||= activeTasks.some(
    (t) =>
      t.status === "running" &&
      !input.questions.has(t.childThreadId) &&
      !waitingThreads.has(t.childThreadId),
  )
  waiting ||= activeTasks.length > 0 || questions.size > 0 || queued.length > 0
  const status: ActivityStatus = humanGates.length
    ? "needs_you"
    : failed
      ? "unseen_failed"
      : running
        ? "running"
        : holds.length
          ? "held"
          : waiting
            ? "waiting"
            : done
              ? "unread_done"
              : "idle"
  const backgroundCount =
    activeTasks.length +
    holds.reduce((sum, h) => sum + h.backgroundTaskCount, 0)
  return {
    status,
    activeTurn,
    humanGates,
    humanGateCount: humanGates.length,
    askParentCount: questions.size,
    pendingQuestions: [...questions.values()],
    tasks,
    activeTasks,
    holds,
    backgroundCount,
    queued,
    latestAt,
    unread: failed || done,
    busy: running || waiting || holds.length > 0 || humanGates.length > 0,
    threadIds: ids,
  }
}
