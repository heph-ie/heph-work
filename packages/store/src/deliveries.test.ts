import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { expect, it } from "vitest"
import { openStore } from "./index.js"

it("recovers pending deliveries after restart without replaying notes or losing attachments", () => {
  const dir = mkdtempSync(join(tmpdir(), "heph-delivery-"))
  const path = join(dir, "heph.db")
  let store = openStore(path)
  try {
    const workspaceId = store.workspaces.create({
      name: "test",
      rootPath: dir,
    }).id
    const agentProfileId = store.agents.create({
      name: "a",
      providerId: "codex",
    }).id
    const channelId = store.channels.create({
      workspaceId,
      name: "test",
      kind: "dm",
      leadAgentId: agentProfileId,
      memberAgentIds: [agentProfileId],
    }).id
    const threadId = store.threads.create({ workspaceId, channelId }).id
    const memberSessionId = store.memberSessions.upsert({
      threadId,
      agentProfileId,
    }).id
    const turnId = store.turns.start({
      threadId,
      memberSessionId,
      agentProfileId,
    }).id
    const observed: string[] = []
    store.events.subscribe((event) => {
      if (event.type === "delivery.updated") {
        expect(store.db.isTransaction).toBe(false)
        observed.push(event.payload.delivery.status)
      }
    })
    const request = {
      requestId: "follow",
      kind: "queue" as const,
      body: "task",
      agentProfileId,
      attachments: ["image"],
    }
    expect(() =>
      store.orchestrator.transaction(() => {
        store.deliveries.enqueue(threadId, request)
        throw new Error("rollback")
      }),
    ).toThrow("rollback")
    expect(observed).toEqual([])
    expect(store.deliveries.list(threadId)).toEqual([])
    const queued = store.deliveries.enqueue(threadId, request)
    expect(store.deliveries.enqueue(threadId, request)).toEqual(queued)
    store.deliveries.enqueue(threadId, {
      requestId: "note",
      kind: "note",
      body: "note",
      agentProfileId,
      turnId,
    })
    expect(observed).toEqual(["queued", "queued"])
    expect(store.deliveries.apply(threadId, { op: "claim" })[0].id).toBe(
      queued.id,
    )
    expect(() =>
      store.deliveries.apply(threadId, {
        op: "edit",
        id: queued.id,
        body: "late",
        revision: queued.revision,
      }),
    ).toThrow(/no longer pending/)
    store.db.close()
    store = openStore(path)
    store.deliveries.recover()
    expect(store.deliveries.find(threadId, "note")?.status).toBe("expired")
    expect(store.deliveries.pending(threadId)).toMatchObject([
      { id: queued.id, attachments: ["image"], status: "paused" },
    ])
    expect(store.deliveries.apply(threadId, { op: "claim" })).toEqual([])
    expect(store.deliveries.apply(threadId, { op: "discard" })).toMatchObject([
      { id: queued.id, status: "cancelled" },
    ])
    expect(store.deliveries.pending(threadId)).toEqual([])
  } finally {
    store.db.close()
    rmSync(dir, { recursive: true, force: true })
  }
})
