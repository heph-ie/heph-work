import { expect, it, vi } from "vitest"
import { hydrateStores, watchSynchronization } from "./hydration.js"
import type { DaemonRpcClient } from "./rpc-client.js"
import { createWorkbenchStores } from "./stores.js"

const snapshot = {
  daemonInstanceId: "a",
  snapshotSeq: 5,
  workspaces: [],
  agentTemplates: [],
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
  expect(call).toHaveBeenCalledExactlyOnceWith("workbench.snapshot", {})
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
