import type { ProviderSubagent, TurnEvent } from "@heph/protocol"
import { expect, it } from "vitest"
import { createWorkbenchStores } from "../stores.js"
import { providerSubagents } from "./provider-subagents.js"

const started: ProviderSubagent = {
  id: "turn:task",
  origin: "provider",
  parentThreadId: "thread",
  parentTurnId: "turn",
  toolCallId: "task",
  title: "Explore",
  description: "Trace the watcher",
  status: "running",
  startedAt: "2026-12-29T12:00:00Z",
  updatedAt: "2026-12-29T12:00:00Z",
}
function event(sequence: number, providerSubagent: unknown): TurnEvent {
  return {
    id: String(sequence),
    sequence,
    turnId: "turn",
    kind: sequence === 1 ? "tool_call" : "tool_result",
    payload: { toolCallId: "task", providerSubagent },
    createdAt: started.startedAt,
  }
}

function append(
  stores: ReturnType<typeof createWorkbenchStores>,
  turnEvent: TurnEvent,
) {
  stores.applyEnvelope({
    id: `evt_${turnEvent.id}`,
    type: "turn_event.appended",
    seq: turnEvent.sequence,
    workspaceId: "workspace",
    createdAt: started.startedAt,
    payload: { turnEvent },
  })
}

it("shares an immutable empty selection across missing threads and snapshots", () => {
  const empty = providerSubagents([], "thread")
  expect(empty).toEqual([])
  expect(Object.isFrozen(empty)).toBe(true)
  expect(providerSubagents([event(1, started)], "unrelated")).toBe(empty)
})

it("indexes a live token without revisiting events in settled turns", () => {
  const stores = createWorkbenchStores()
  const settled = event(1, started)
  let reads = 0
  stores.turnEvent.set(() => [
    {
      ...settled,
      get id() {
        reads++
        return settled.id
      },
      get turnId() {
        reads++
        return settled.turnId
      },
      get payload() {
        reads++
        return settled.payload
      },
    },
  ])
  const before = stores.turnEventsByTurnId.getSnapshot()
  const providers = stores.providerEventsByThreadId.getSnapshot()
  const initialReads = reads
  append(stores, {
    ...event(2, null),
    kind: "text_delta",
    turnId: "live",
    payload: { text: "hello" },
  })
  const after = stores.turnEventsByTurnId.getSnapshot()
  expect(stores.providerEventsByThreadId.getSnapshot()).toBe(providers)
  expect(after.get("live")).toHaveLength(1)
  expect(after.get("turn")).toBe(before.get("turn"))
  expect(before.has("live")).toBe(false)
  expect(reads).toBe(initialReads)
})

it("invalidates only the recorded parent on a late provider update", () => {
  const stores = createWorkbenchStores()
  const other = { ...started, parentThreadId: "other" }
  stores.turnEvent.set(() => [event(1, started), event(2, other)])
  const read = (threadId: string) =>
    providerSubagents(
      stores.providerEventsByThreadId.getSnapshot().get(threadId),
      threadId,
    )
  const previous = read("thread")
  const untouched = read("other")
  append(stores, { ...event(3, null), kind: "text_delta" })
  expect(read("thread")).toBe(previous)
  const finished = { ...started, status: "completed", summary: "Done" }
  append(stores, { ...event(4, finished), turnId: "subsequent-turn" })
  expect(read("thread")).toEqual([finished])
  expect(previous).toEqual([started])
  expect(read("other")).toBe(untouched)
  append(stores, { ...event(4, null), turnId: "subsequent-turn" })
  expect(read("thread")).toEqual([started])
  stores.resetEphemeral()
  expect(read("thread")).toEqual([])
})

it("projects the last provider update exactly once across replay and out-of-order events", () => {
  const finished = {
    ...started,
    status: "completed",
    summary: "No changes needed",
    updatedAt: "2026-12-29T12:00:10Z",
  }
  const events = [event(2, finished), event(1, started), event(2, finished)]
  expect(providerSubagents(events, "thread")).toEqual([finished])
  expect(providerSubagents(events, "other-thread")).toEqual([])
  expect(
    providerSubagents(
      [
        event(1, started),
        event(2, { ...finished, updatedAt: started.updatedAt }),
      ],
      "thread",
    )[0].status,
  ).toBe("completed")
})

it("ignores ordinary tools and malformed or unrelated native task claims", () => {
  expect(
    providerSubagents(
      [
        event(1, null),
        event(2, { id: "bogus", status: "running" }),
        event(3, { ...started, origin: "heph" }),
        { ...event(4, started), kind: "text_delta" },
        { ...event(5, started), payload: { title: "Agent" } },
        event(6, { ...started, parentThreadId: "other-thread" }),
      ],
      "thread",
    ),
  ).toEqual([])
})

it("keeps reused native IDs separate across threads and turns on one snapshot", () => {
  const other = { ...started, parentThreadId: "other-thread" }
  const later = { ...started, parentTurnId: "later" }
  const events = [event(1, started), event(2, other), event(3, later)]
  expect(providerSubagents(events, "thread")).toEqual([started, later])
  expect(providerSubagents(events, "other-thread")).toEqual([other])
})
