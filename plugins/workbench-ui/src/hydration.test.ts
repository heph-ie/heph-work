import { expect, it, vi } from "vitest"
import { hydrateStores, watchSynchronization } from "./hydration.js"
import type { DaemonRpcClient } from "./rpc-client.js"
import { createWorkbenchStores } from "./stores.js"

const snapshot = {
  daemonInstanceId: "a",
  snapshotSeq: 5,
  workspaces: [],
  agentProfiles: [],
  channels: [],
  threads: [],
  messages: [],
  turns: [],
  turnEvents: [],
  artifacts: [],
  gates: [],
  worktrees: [],
  delegatedQuestions: [],
  delegatedTasks: [],
  memberSessions: [{ id: "session" }],
  contextHandoffs: [{ id: "handoff" }],
}
function event(seq: number) {
  const createdAt = "2026-12-24T00:00:00.000Z"
  return {
    id: `evt_${seq}`,
    seq,
    type: "workspace.created",
    workspaceId: "ws",
    createdAt,
    payload: {
      workspace: {
        id: "ws",
        name: String(seq),
        rootPath: "/tmp/demo",
        createdAt,
      },
    },
  }
}
it("buffers live events and replays only beyond the snapshot fence", async () => {
  const stores = createWorkbenchStores()
  const call = vi.fn().mockResolvedValue(snapshot)
  const pending = hydrateStores({ call } as unknown as DaemonRpcClient, stores)
  stores.applyEnvelope(event(5))
  stores.applyEnvelope(event(6))
  expect(stores.workspace.getSnapshot()).toEqual([])
  await pending
  expect(call.mock.calls).toEqual([
    ["workbench.snapshot", {}],
    ["acp.listActiveHolds", {}],
  ])
  expect(stores.workspace.getSnapshot().map((w) => w.name)).toEqual(["6"])
  expect(stores.memberSession.getSnapshot()).toEqual(snapshot.memberSessions)
  expect(stores.contextHandoff.getSnapshot()).toEqual(snapshot.contextHandoffs)
})
it("rejects a stale snapshot after a new epoch wins", async () => {
  const stores = createWorkbenchStores()
  const old = Promise.withResolvers<unknown>()
  const client = {
    call: vi
      .fn()
      .mockReturnValueOnce(old.promise)
      .mockResolvedValue({
        ...snapshot,
        daemonInstanceId: "b",
        snapshotSeq: 0,
      }),
  } as unknown as DaemonRpcClient
  const pending = hydrateStores(client, stores)
  await hydrateStores(client, stores)
  stores.applyEnvelope(event(1))
  old.resolve(snapshot)
  await pending
  expect(stores.workspace.getSnapshot()).toHaveLength(1)
})

it("requests snapshots at startup, gap and reconnect", async () => {
  const stores = createWorkbenchStores()
  const refresh = vi.fn()
  watchSynchronization(stores, refresh)
  for (const [state, missedEvents] of [
    ["online", false],
    ["online", true],
    ["online", false],
    ["offline", false],
    ["online", false],
  ] as const) {
    stores.daemon.set((prev) => ({
      ...prev,
      state,
      missedEvents,
      endpoint: { url: "http://localhost" },
    }))
  }
  expect(refresh.mock.calls).toEqual([
    ["http://localhost", true],
    ["http://localhost", false],
    ["http://localhost", true],
  ])
})

it("replays all buffered events for unknown methods and propagates real failures", async () => {
  const stores = createWorkbenchStores()
  const call = vi
    .fn()
    .mockRejectedValueOnce(new Error("unknown method"))
    .mockResolvedValue([])
  const client = { call } as unknown as DaemonRpcClient
  const pending = hydrateStores(client, stores)
  stores.applyEnvelope(event(2))
  await pending
  expect(stores.workspace.getSnapshot()).toHaveLength(1)
  call.mockRejectedValueOnce(new Error("auth failed"))
  const failed = hydrateStores(client, stores)
  stores.applyEnvelope(event(3))
  await expect(failed).rejects.toThrow("auth failed")
  expect(stores.workspace.getSnapshot()[0]?.name).toBe("3")
})

const threadId = "th"
const delivery = {
  id: "d",
  threadId,
  channelId: "ch",
  kind: "queue",
  status: "queued",
  revision: 1,
  position: 1,
  body: "draft",
  requestId: "req",
  createdAt: "now",
  updatedAt: "now",
}
const hold = {
  threadId,
  agentProfileId: "a",
  handleId: "h",
  heldSince: "now",
  backgroundTaskCount: 1,
}

it("hydrates deliveries and holds at the snapshot sequence without later reads", async () => {
  const stores = createWorkbenchStores()
  const call = vi.fn().mockResolvedValue({
    ...snapshot,
    threads: [{ id: threadId }],
    messageDeliveries: [delivery],
    activeHolds: [
      hold,
      { ...hold, handleId: "released", backgroundTaskCount: 0 },
    ],
  })
  const client = { call } as unknown as DaemonRpcClient
  const pending = hydrateStores(client, stores)
  stores.applyEnvelope({
    ...event(5),
    type: "acp.hold_changed",
    payload: { hold: { ...hold, backgroundTaskCount: 0 } },
  })
  stores.applyEnvelope({
    ...event(6),
    type: "delivery.updated",
    payload: { delivery: { ...delivery, id: "next" } },
  })
  await pending
  expect(call.mock.calls).toEqual([["workbench.snapshot", {}]])
  expect(stores.activeHolds.getSnapshot()).toEqual([hold])
  expect(stores.messageDeliveries.getSnapshot()).toEqual([
    delivery,
    { ...delivery, id: "next" },
  ])

  call.mockClear().mockResolvedValue({
    ...snapshot,
    snapshotSeq: 7,
    threads: [{ id: threadId }],
    messageDeliveries: [],
    activeHolds: [],
  })
  await hydrateStores(client, stores)
  expect(call.mock.calls).toEqual([["workbench.snapshot", {}]])
  expect(stores.activeHolds.getSnapshot()).toEqual([])
  expect(stores.messageDeliveries.getSnapshot()).toEqual([])
})

it("reconciles per-thread deliveries and hold releases across hydration and reset", async () => {
  const stores = createWorkbenchStores()
  const call = vi.fn(async (method: string) =>
    method === "workbench.snapshot"
      ? { ...snapshot, threads: [{ id: threadId }] }
      : method === "delivery.list"
        ? [delivery]
        : [hold],
  )
  const pending = hydrateStores({ call } as unknown as DaemonRpcClient, stores)
  stores.applyEnvelope({
    ...event(6),
    type: "delivery.updated",
    payload: { delivery: { ...delivery, revision: 2, status: "paused" } },
  })
  stores.applyEnvelope({
    ...event(7),
    type: "acp.hold_changed",
    payload: { hold: { ...hold, backgroundTaskCount: 0 } },
  })
  await pending
  expect(call).toHaveBeenCalledWith("delivery.list", { threadId })
  expect(stores.activeHolds.getSnapshot()).toEqual([])
  stores.applyEnvelope({
    ...event(8),
    type: "acp.hold_changed",
    payload: { hold },
  })
  stores.applyEnvelope({
    ...event(9),
    type: "delivery.updated",
    payload: { delivery },
  })
  expect(stores.activeHolds.getSnapshot()).toEqual([hold])
  expect(stores.messageDeliveries.getSnapshot()).toEqual([
    { ...delivery, revision: 2, status: "paused" },
  ])
  stores.resetEphemeral()
  expect(stores.activeHolds.getSnapshot()).toEqual([])
  expect(stores.messageDeliveries.getSnapshot()).toEqual([])
})

function historySnapshot(ids: string[]) {
  return {
    ...snapshot,
    activeHolds: [],
    messageDeliveries: [],
    turns: ids.map((id) => ({ id, threadId: id, status: "completed" })),
    turnEventSummaries: ids.map((turnId) => ({
      turnId,
      eventCount: 1,
      kinds: ["thinking"],
      toolCount: 0,
    })),
  }
}

function thinking(turnId: string, sequence = 1, text = "history") {
  return {
    id: `${turnId}-${sequence}`,
    turnId,
    sequence,
    kind: "thinking",
    payload: { text },
    createdAt: event(1).createdAt,
  }
}

function page(...events: ReturnType<typeof thinking>[]) {
  return {
    events,
    daemonInstanceId: "a",
    snapshotSeq: 5,
    hasMore: false,
    nextAfterSequence: 1,
  }
}

it("batches only settled turns and merges pages with live and replayed events", async () => {
  const stores = createWorkbenchStores()
  const seed = historySnapshot(["first", "second", "unrelated"])
  const pending = Promise.withResolvers<unknown>()
  const call = vi
    .fn()
    .mockResolvedValueOnce({
      ...seed,
      turns: [
        seed.turns[0],
        { ...seed.turns[1], threadId: "first" },
        seed.turns[2],
        { id: "active", threadId: "first", status: "running" },
      ],
      turnEvents: [thinking("active")],
    })
    .mockResolvedValueOnce({
      ...page(thinking("first")),
      hasMore: true,
      nextAfterSequence: 9,
    })
    .mockResolvedValueOnce({ ...page(thinking("second")), hasMore: true })
    .mockReturnValueOnce(pending.promise)
  const acceptSnapshot = vi.fn()
  await hydrateStores(
    { call, acceptSnapshot } as unknown as DaemonRpcClient,
    stores,
  )
  expect(call).toHaveBeenCalledTimes(1)
  const errors = vi.fn()
  const release = stores.turnHistory.observe("first", errors)
  stores.turnHistory.observe("first", vi.fn())
  await Promise.resolve()
  await Promise.resolve()
  expect(call.mock.calls.slice(1)).toEqual(
    [0, 9, 1].map((afterSequence) => [
      "turn.getEvents",
      { threadId: "first", turnIds: ["first", "second"], afterSequence },
    ]),
  )
  release()
  for (const [i, turnId] of ["active", "second"].entries()) {
    stores.applyEnvelope({
      ...event(6 + i),
      type: "turn_event.appended",
      payload: { turnEvent: thinking(turnId, 2, "WS") },
    })
  }
  pending.resolve({
    ...page(thinking("second"), thinking("second", 2)),
    snapshotSeq: 9,
  })
  await pending.promise
  expect(errors).not.toHaveBeenCalled()
  expect(acceptSnapshot.mock.calls).toEqual([["a", 5]])
  const index = stores.turnEventsByTurnId.getSnapshot()
  expect(index.get("first")).toEqual([thinking("first")])
  for (const id of ["active", "second"])
    expect(index.get(id)).toEqual([thinking(id), thinking(id, 2, "WS")])
  expect(index.has("unrelated")).toBe(false)
})

it("discards history after deletion, reset, or replacement by a newer snapshot", async () => {
  for (const operation of ["delete", "reset", "reconnect"]) {
    const stores = createWorkbenchStores()
    const pending = Promise.withResolvers<unknown>()
    const call = vi
      .fn()
      .mockResolvedValueOnce(historySnapshot(["one"]))
      .mockReturnValueOnce(pending.promise)
      .mockResolvedValueOnce({ ...historySnapshot(["one"]), snapshotSeq: 8 })
      .mockResolvedValueOnce({
        ...page(thinking("one", 1, "fresh")),
        snapshotSeq: 8,
      })
    const client = { call } as unknown as DaemonRpcClient
    const errors = vi.fn()
    stores.turnHistory.observe("one", errors)
    await hydrateStores(client, stores)
    if (operation === "delete")
      stores.applyEnvelope({
        ...event(6),
        type: "thread.deleted",
        payload: { threadId: "one", channelId: "ch" },
      })
    if (operation === "reset") stores.resetEphemeral()
    if (operation === "reconnect") await hydrateStores(client, stores)
    pending.resolve(page(thinking("one")))
    await pending.promise
    expect(errors).not.toHaveBeenCalled()
    expect(stores.turnEvent.getSnapshot()).toEqual(
      operation === "reconnect" ? [thinking("one", 1, "fresh")] : [],
    )
  }
})

it("rejects stale pages and lets an open thread retry", async () => {
  const stores = createWorkbenchStores()
  const call = vi
    .fn()
    .mockResolvedValueOnce(historySnapshot(["one"]))
    .mockResolvedValueOnce({ ...page(thinking("one")), snapshotSeq: 4 })
    .mockResolvedValueOnce({ ...page(thinking("one")), daemonInstanceId: "b" })
    .mockResolvedValueOnce(page(thinking("one")))
  await hydrateStores({ call } as unknown as DaemonRpcClient, stores)
  const errors = vi.fn()
  stores.turnHistory.observe("one", errors)
  for (let i = 0; i < 2; i++) {
    await Promise.resolve()
    expect(stores.turnEvent.getSnapshot()).toEqual([])
    errors.mock.calls[i][1]()
  }
  await Promise.resolve()
  expect(stores.turnEvent.getSnapshot()).toEqual([thinking("one")])
})

it("evicts the least recently used completed history and keeps active turns", async () => {
  const stores = createWorkbenchStores()
  const ids = Array.from({ length: 21 }, (_, i) => String(i))
  const seed = historySnapshot(ids)
  const call = vi
    .fn()
    .mockImplementation(
      async (_method: string, { threadId }: { threadId: string }) =>
        page(thinking(threadId)),
    )
    .mockResolvedValueOnce({
      ...seed,
      turns: [
        ...seed.turns,
        { id: "active", threadId: "1", status: "waiting_gate" },
      ],
      turnEvents: [thinking("active")],
    })
  await hydrateStores({ call } as unknown as DaemonRpcClient, stores)
  async function visit(id: string) {
    const release = stores.turnHistory.observe(id, vi.fn())
    await Promise.resolve()
    release()
  }
  for (const id of ids.slice(0, 20)) await visit(id)
  await visit("0")
  await visit("20")
  expect(call).toHaveBeenCalledTimes(22)
  const index = stores.turnEventsByTurnId.getSnapshot()
  expect(index.size).toBe(21)
  expect(index.has("1")).toBe(false)
  expect(index.has("0")).toBe(true)
  expect(index.has("active")).toBe(true)
  await visit("1")
  expect(call).toHaveBeenCalledTimes(23)
  expect(stores.turnEventsByTurnId.getSnapshot().get("1")).toEqual([
    thinking("1"),
  ])
})

it("reconciles Bot state at the snapshot fence and clears it on switch", async () => {
  const stores = createWorkbenchStores()
  const updatedAt = "2026-12-30T00:00:00.000Z"
  const owner = { agentProfileId: "bot" }
  const memoryEntry = {
    ...owner,
    id: "memory",
    scope: "bot",
    category: "fact",
    title: "Name",
    body: "Scout",
    status: "active",
    createdBy: "human",
    createdAt: updatedAt,
    updatedAt,
  }
  const botSuggestion = {
    ...owner,
    id: "suggestion",
    title: "Review",
    why: "New release",
    ask: "Review changes",
    dedupKey: "review",
    status: "open",
    createdAt: updatedAt,
  }
  const botCheckIn = { ...owner, updatedAt, lastStatus: "running" }
  const call = vi.fn().mockResolvedValue({
    ...snapshot,
    memories: [memoryEntry],
    botSuggestions: [botSuggestion],
    botCheckIns: [botCheckIn],
  })
  const pending = hydrateStores({ call } as unknown as DaemonRpcClient, stores)
  function send(seq: number, type: string, payload: unknown) {
    stores.applyEnvelope({ ...event(seq), type, payload })
  }
  send(5, "memory_entry.deleted", { id: memoryEntry.id })
  send(6, "memory_entry.upserted", {
    memoryEntry: {
      ...memoryEntry,
      status: "forgotten",
      forgottenAt: updatedAt,
    },
  })
  send(7, "bot_check_in.updated", {
    botCheckIn: { ...botCheckIn, lastStatus: "completed" },
  })
  await pending
  expect(stores.memories.getSnapshot()).toMatchObject([{ status: "forgotten" }])
  expect(stores.botCheckIns.getSnapshot()).toMatchObject([
    { lastStatus: "completed" },
  ])
  expect(stores.botSuggestions.getSnapshot()).toEqual([botSuggestion])
  send(8, "bot_suggestion.upserted", {
    botSuggestion: { ...botSuggestion, status: "dismissed" },
  })
  send(9, "memory_entry.deleted", { id: memoryEntry.id, ...owner })
  expect(stores.memories.getSnapshot()).toEqual([])
  expect(stores.botSuggestions.getSnapshot()).toEqual([])
  send(10, "bot_suggestion.upserted", {
    botSuggestion: { ...botSuggestion, id: "new" },
  })
  expect(stores.botSuggestions.getSnapshot()).toHaveLength(1)
  stores.resetEphemeral()
  expect(stores.botCheckIns.getSnapshot()).toEqual([])
  expect(stores.botSuggestions.getSnapshot()).toEqual([])
})
