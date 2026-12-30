import type {
  Turn,
  TurnEvent,
  TurnEventSummary,
  TurnEventsPage,
} from "@heph/protocol"
import type { DaemonRpcClient } from "./rpc-client.js"
import type { Store, WorkbenchStores } from "./stores.js"

interface HistorySnapshot {
  daemonInstanceId: string
  snapshotSeq: number
  turns: Turn[]
  turnEventSummaries?: TurnEventSummary[]
}

type Report = (error: unknown, retry: () => void) => void

const capacity = 20

function settled(turn: Turn) {
  return !["queued", "running", "waiting_gate"].includes(turn.status)
}

// Readers are shared by the stream, drawer and inspectors. The LRU owns
// completed events only. Active turns always stay in the live projection.
export function createTurnHistory(
  turns: WorkbenchStores["turnsByThreadId"],
  events: Store<readonly TurnEvent[]>,
) {
  const readers = new Map<string, Set<Report>>()
  const recent = new Set<string>()
  const missing = new Set<string>()
  const terminal = new Map<string, string>()
  const loading = new Map<string, symbol>()
  let source:
    | { client: DaemonRpcClient; daemonInstanceId: string; snapshotSeq: number }
    | undefined

  function prune() {
    for (const id of recent) {
      if (recent.size <= capacity) break
      if (readers.has(id)) continue
      recent.delete(id)
      loading.delete(id)
      const removed = new Set<string>()
      for (const turn of turns.getSnapshot().get(id) ?? []) {
        if (!settled(turn)) continue
        removed.add(turn.id)
        missing.add(turn.id)
      }
      events.set((rows) =>
        Object.freeze(rows.filter((row) => !removed.has(row.turnId))),
      )
    }
  }

  function touch(id: string) {
    recent.delete(id)
    recent.add(id)
    prune()
  }

  async function load(id: string) {
    if (!source || !readers.has(id)) return
    touch(id)
    if (loading.has(id)) return
    const ids = (turns.getSnapshot().get(id) ?? [])
      .filter((turn) => missing.has(turn.id) && settled(turn))
      .map((turn) => turn.id)
    if (!ids.length) return
    const token = Symbol()
    loading.set(id, token)
    const { client, daemonInstanceId, snapshotSeq } = source
    const history = new Map<string, TurnEvent>()
    try {
      let fence = snapshotSeq
      for (let start = 0; start < ids.length; start += 1000) {
        const turnIds = ids.slice(start, start + 1000)
        let afterSequence = 0
        while (true) {
          const page: TurnEventsPage = await client.call<TurnEventsPage>(
            "turn.getEvents",
            { threadId: id, turnIds, afterSequence },
          )
          if (loading.get(id) !== token) return
          if (
            page.daemonInstanceId !== daemonInstanceId ||
            !Number.isSafeInteger(page.snapshotSeq) ||
            page.snapshotSeq < fence ||
            (page.hasMore &&
              (!Number.isSafeInteger(page.nextAfterSequence) ||
                page.nextAfterSequence <= 0 ||
                page.nextAfterSequence === afterSequence))
          ) {
            throw new Error("Invalid turn history page")
          }
          fence = page.snapshotSeq
          for (const event of page.events) history.set(event.id, event)
          if (!page.hasMore) break
          afterSequence = page.nextAfterSequence
        }
      }
      // A thread read must never move the global WS cursor. Preserve newer
      // live payloads, including late tool results for already settled turns.
      const requested = new Set(ids)
      events.set((rows) => {
        const other: TurnEvent[] = []
        for (const row of rows) {
          if (requested.has(row.turnId)) history.set(row.id, row)
          else other.push(row)
        }
        const merged = Array.from(history.values()).sort(
          (a, b) => a.sequence - b.sequence,
        )
        return Object.freeze(other.concat(merged))
      })
      for (const turnId of ids) missing.delete(turnId)
    } catch (error) {
      if (loading.get(id) === token) {
        const report = readers.get(id)?.values().next().value
        report?.(error, () => void load(id))
      }
    } finally {
      if (loading.get(id) === token) loading.delete(id)
    }
  }

  function reset() {
    source = undefined
    recent.clear()
    loading.clear()
    missing.clear()
    terminal.clear()
  }

  return {
    reset,
    seed(client: DaemonRpcClient, snapshot: HistorySnapshot) {
      reset()
      const { daemonInstanceId, snapshotSeq, turnEventSummaries } = snapshot
      if (!turnEventSummaries) return
      source = { client, daemonInstanceId, snapshotSeq }
      for (const turn of snapshot.turns) {
        if (settled(turn)) terminal.set(turn.id, turn.threadId)
      }
      for (const summary of turnEventSummaries) {
        if (summary.eventCount && terminal.has(summary.turnId))
          missing.add(summary.turnId)
      }
      for (const id of readers.keys()) void load(id)
    },
    observe(id: string, report: Report) {
      const group = readers.get(id) ?? new Set<Report>()
      group.add(report)
      readers.set(id, group)
      void load(id)
      return () => {
        group.delete(report)
        if (!group.size) readers.delete(id)
        prune()
      }
    },
    update(turn: Turn) {
      if (!source) return
      if (settled(turn)) {
        terminal.set(turn.id, turn.threadId)
        touch(turn.threadId)
      } else terminal.delete(turn.id)
    },
    appended(turnId: string) {
      const id = terminal.get(turnId)
      if (id) touch(id)
    },
    forget(ids: Set<string>, turnIds: Set<string>) {
      for (const id of ids) {
        recent.delete(id)
        loading.delete(id)
      }
      for (const id of turnIds) {
        terminal.delete(id)
        missing.delete(id)
      }
    },
  }
}
