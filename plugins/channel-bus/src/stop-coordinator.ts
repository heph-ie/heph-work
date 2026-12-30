import type { AcpSessionHandle } from "@core/acp-runtime"
import {
  isTerminalDelegatedTaskStatus as isTerminalTaskStatus,
  isTurnUnsettled,
} from "@heph/protocol"
import type { HephStore } from "@heph/store"
import type { ThreadLanes } from "./thread-lane.js"

export interface StopThreadResult {
  stoppedTurns: number
  pausedDeliveries: number
  cancelledTasks: number
  cancelledTurnIds: string[]
  stoppedThroughSequence: number
}

interface StopHost {
  store: HephStore
  lanes: ThreadLanes
  enqueue<T>(threadId: string, op: () => T): Promise<T>
  cancelPendingQuestionsForChild(id: string): void
  cancelSingleQuestion(id: string): void
  clearFeedback(threadId: string): void
  abortTask(id: string): void
  getAcp():
    | {
        cancelThread?(threadId: string): Promise<void>
        listHandles(): AcpSessionHandle[]
        cancel(handleId: string): Promise<void>
      }
    | undefined
  requestDrain(threadId: string): void
}

export async function stopThreadTree(
  host: StopHost,
  threadId: string,
  visited = new Set<string>(),
): Promise<StopThreadResult> {
  const { store } = host
  if (visited.has(threadId)) {
    return {
      cancelledTurnIds: [],
      stoppedThroughSequence: 0,
      stoppedTurns: 0,
      pausedDeliveries: 0,
      cancelledTasks: 0,
    }
  }
  visited.add(threadId)

  const thread = store.threads.get(threadId)
  if (!thread) throw new Error(`thread ${threadId} not found`)
  const {
    stopEpoch,
    cancelledTurnIds,
    stoppedThroughSequence,
    childThreadIds,
    paused,
    taskIds,
  } = await host.enqueue(threadId, () => {
    const result = store.orchestrator.transaction(() => {
      const paused = store.deliveries.apply(threadId, {
        op: "pause",
      }).length
      // A retired dispatcher cannot settle its claim after a subsequent resume.
      for (const row of store.deliveries.pending(threadId)) {
        if (row.status !== "claimed") continue
        store.deliveries.apply(threadId, {
          op: "failed",
          id: row.id,
          errorMessage: "Thread stopped before dispatch",
        })
      }
      const taskIds: string[] = []
      const maxSeq = store.messages.listByThread(threadId).at(-1)?.sequence ?? 0
      store.memberSessions.advanceStoppedThrough(threadId, maxSeq)

      for (const gate of store.gates.listPending()) {
        if (gate.threadId !== threadId || gate.turnId) continue
        try {
          store.gates.cancel(gate.id)
        } catch {
          // Settled concurrently — already terminal.
        }
      }
      host.cancelPendingQuestionsForChild(threadId)
      for (const question of store.delegatedQuestions.listPendingByParent(
        threadId,
      )) {
        host.cancelSingleQuestion(question.id)
      }
      const childThreadIds: string[] = []
      for (const task of store.delegatedTasks.listByParent(threadId)) {
        if (isTerminalTaskStatus(task.status)) continue
        store.delegatedTasks.update(task.id, {
          status: "cancelled",
          completionWake: "none",
          errorMessage: "Stopped by parent thread",
        })
        taskIds.push(task.id)
        host.cancelPendingQuestionsForChild(task.childThreadId)
        childThreadIds.push(task.childThreadId)
      }

      const cancelledTurnIds: string[] = []
      for (const turn of store.turns.listByThread(threadId)) {
        if (!isTurnUnsettled(turn.status)) {
          continue
        }
        try {
          store.turns.cancel(turn.id)
          cancelledTurnIds.push(turn.id)
        } catch {
          // Finished between listing and cancel.
        }
      }
      const stoppedThroughSequence = Math.max(
        maxSeq,
        ...store.memberSessions
          .listByThread(threadId)
          .map((session) => session.stoppedThroughSequence),
        0,
      )
      return {
        cancelledTurnIds,
        stoppedThroughSequence,
        childThreadIds,
        paused,
        taskIds,
      }
    })
    host.clearFeedback(threadId)
    return { ...result, stopEpoch: host.lanes.get(threadId).beginStop() }
  })
  for (const id of taskIds) {
    host.abortTask(id)
  }

  const acp = host.getAcp()
  const failures: unknown[] = []
  try {
    // Held work and pending opens can outlive the last persisted turn.
    if (acp?.cancelThread) await acp.cancelThread(threadId)
    else if (acp) {
      const bound = acp.listHandles().filter((h) => h.threadId === threadId)
      const targets = new Set(bound.filter((h) => h.status === "held"))
      for (const id of cancelledTurnIds) {
        const turn = store.turns.get(id)
        if (!turn) continue
        const sessionId = store.memberSessions.getByThreadAgent(
          threadId,
          turn.agentProfileId,
        )?.acpSessionId
        const handle =
          sessionId && bound.findLast((h) => h.acpSessionId === sessionId)
        if (handle) targets.add(handle)
      }
      await Promise.all([...targets].map((h) => acp.cancel(h.handleId)))
    }
  } catch (error) {
    failures.push(error)
  } finally {
    if (host.lanes.get(threadId).finishStop(stopEpoch))
      host.requestDrain(threadId)
  }

  let pausedDeliveries = paused
  let cancelledTasks = taskIds.length
  let stoppedTurns = cancelledTurnIds.length
  for (const childThreadId of childThreadIds) {
    if (store.threads.get(childThreadId)) {
      try {
        const child = await stopThreadTree(host, childThreadId, visited)
        pausedDeliveries += child.pausedDeliveries
        cancelledTasks += child.cancelledTasks
        stoppedTurns += child.stoppedTurns
      } catch (error) {
        failures.push(error)
      }
    }
  }
  if (failures.length)
    throw new AggregateError(failures, "Thread cancellation failed")
  return {
    cancelledTurnIds,
    stoppedThroughSequence,
    stoppedTurns,
    pausedDeliveries,
    cancelledTasks,
  }
}
