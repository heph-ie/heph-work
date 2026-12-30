import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { DatabaseSync } from "node:sqlite"
import type { StoreDomainEvent } from "@heph/protocol"
import { describe, expect, it } from "vitest"
import { downgradeToV21 } from "../migration-fixtures.js"
import { EffectWorkerPool, openStore } from "./index.js"

import { runMigrations } from "./migrations.js"

function setup() {
  const store = openStore(":memory:")
  const ws = store.workspaces.create({ name: "demo", rootPath: "/tmp/demo" })
  const ag = store.agents.create({
    workspaceId: ws.id,
    name: "claude",
    providerId: "claude-code",
  })
  const ag2 = store.agents.create({
    workspaceId: ws.id,
    name: "codex",
    providerId: "codex",
    permissionPolicy: "readonly",
  })
  const ch = store.channels.create({
    workspaceId: ws.id,
    kind: "channel",
    name: "core",
    leadAgentId: ag.id,
    memberAgentIds: [ag.id],
  })
  return { store, ws, ag, ag2, ch }
}

describe("@heph/store", () => {
  it("deletes a thread with 25,001 nested turn events in under 1s", () => {
    const { store, ws, ch, ag } = setup()
    store.threads.create({ channelId: ch.id, workspaceId: ws.id })
    const thread = store.threads.create({
      channelId: ch.id,
      workspaceId: ws.id,
    })
    const session = store.memberSessions.upsert({
      threadId: thread.id,
      agentProfileId: ag.id,
    })
    const turn = store.turns.start({
      threadId: thread.id,
      memberSessionId: session.id,
    })
    store.turns.complete({ turnId: turn.id, lastSeenSequence: 0 })
    store
      .sql(`
      WITH RECURSIVE rows(i) AS (
        SELECT 0 UNION ALL SELECT i+1 FROM rows WHERE i < 25000
      )
      INSERT INTO turn_events
        (id, turn_id, parent_id, sequence, kind, payload, created_at)
      SELECT 'e'||i, ?, CASE WHEN i > 0 THEN 'e0' END,
        i, 'thinking', '{}', CURRENT_TIMESTAMP FROM rows
    `)
      .run(turn.id)
    const start = performance.now()
    store.threads.delete(thread.id)
    expect(performance.now() - start).toBeLessThan(1000)
    expect(store.sql("SELECT 1 FROM turn_events").get()).toBeUndefined()
    expect(store.threads.get(thread.id)).toBeUndefined()
    store.close()
  })

  it("keeps stop and seen watermarks when stale sessions update", () => {
    const { store, ws, ag, ch } = setup()
    const thread = store.threads.create({
      workspaceId: ws.id,
      channelId: ch.id,
    })
    const key = { threadId: thread.id, agentProfileId: ag.id }
    store.memberSessions.upsert({
      ...key,
      lastSeenSequence: 9,
      stoppedThroughSequence: 8,
    })
    expect(
      store.memberSessions.upsert({
        ...key,
        lastSeenSequence: 1,
        stoppedThroughSequence: 0,
      }),
    ).toMatchObject({ lastSeenSequence: 9, stoppedThroughSequence: 8 })
  })
  it("delivers entire committed batches before nested dispatches", () => {
    const { store, ws } = setup()
    const first: number[] = []
    const second: number[] = []
    store.events.subscribe(({ seq }) => {
      first.push(seq)
      if (first.length === 1) store.workspaces.update(ws.id, { name: "nested" })
    })
    store.events.subscribe(({ seq }) => second.push(seq))
    store.orchestrator.transaction(() => {
      store.workspaces.update(ws.id, { name: "first" })
      store.workspaces.update(ws.id, { name: "second" })
    })
    expect(first).toHaveLength(3)
    expect(first).toEqual([...first].sort((a, b) => a - b))
    expect(second).toEqual(first)
  })
  it("rolls back repository archives and deletes with their parent transaction", () => {
    const { store, ws, ch, ag2 } = setup()
    store.threads.create({ workspaceId: ws.id, channelId: ch.id })
    const thread = store.threads.create({
      workspaceId: ws.id,
      channelId: ch.id,
    })
    const events: StoreDomainEvent[] = []
    store.events.subscribe((event) => events.push(event))
    expect(() =>
      store.orchestrator.transaction(() => {
        store.agents.archive(ag2.id)
        store.threads.delete(thread.id)
        store.workspaces.delete(ws.id)
        throw new Error("rollback batch")
      }),
    ).toThrow("rollback batch")
    expect(store.agents.get(ag2.id)).toEqual(ag2)
    expect(store.threads.get(thread.id)).toEqual(thread)
    expect(store.workspaces.get(ws.id)).toEqual(ws)
    expect(events).toEqual([])
  })
  it("rejects archived channel leads and members", () => {
    const { store, ws, ag, ag2 } = setup()
    store.agents.archive(ag2.id)
    for (const leadAgentId of [ag.id, ag2.id]) {
      expect(() =>
        store.channels.create({
          workspaceId: ws.id,
          name: "new",
          kind: "channel",
          leadAgentId,
          memberAgentIds: [ag.id, ag2.id],
        }),
      ).toThrow(/archived/)
    }
  })
  it("recovers dispatched effects only once and protects terminal effects", () => {
    const store = openStore(":memory:")
    const {
      effectIds: [id],
    } = store.orchestrator.dispatch({
      type: "workspace.create",
      name: "test",
      rootPath: "/tmp/test",
      effects: [{ lane: "worktree", kind: "cleanup", payload: {} }],
    })
    const stale = store.outbox.markDispatched(id)
    expect(stale).toBeTruthy()
    expect(store.outbox.listPending()).toHaveLength(0)
    expect(store.outbox.recoverStaleDispatched()).toBe(1)
    expect(store.outbox.listPending()[0].id).toBe(id)
    const current = store.outbox.markDispatched(id)
    if (!stale || !current) throw new Error("missing claim")
    expect(current).not.toBe(stale)
    expect(store.outbox.markFailed(id, stale, "late")).toBe(false)
    expect(store.outbox.markCompleted(id, stale)).toBe(false)
    expect(store.outbox.markCompleted(id, current)).toBe(true)
    expect(store.outbox.recoverStaleDispatched()).toBe(0)
    expect(() => store.outbox.markFailed(id, current, "late")).toThrow(
      /terminal/,
    )
  })
  it.each(["completed", "failed"] as const)(
    "clears %s task metadata on follow-up",
    (status) => {
      const { store, ws, ag2, ch } = setup()
      const parent = store.threads.create({
        channelId: ch.id,
        workspaceId: ws.id,
      })
      const child = store.threads.create({
        channelId: ch.id,
        workspaceId: ws.id,
        parentThreadId: parent.id,
        relationshipToParent: "subagent",
      })
      const task = store.delegatedTasks.create({
        workspaceId: ws.id,
        parentThreadId: parent.id,
        childThreadId: child.id,
        targetAgentProfileId: ag2.id,
        title: "Clarify schema",
        prompt: "Ask if unsure",
        isolation: "shared",
        mode: "async",
        completionWake: "always",
        permissionPolicy: "ask",
      })

      const tasks = store.delegatedTasks
      tasks.update(task.id, {
        status,
        ...(status === "completed"
          ? { resultSummary: "done" }
          : { errorMessage: "oops" }),
      })
      const note =
        status === "completed"
          ? { resultSummary: "revised" }
          : { errorMessage: "revised" }
      tasks.update(task.id, note)
      expect(tasks.get(task.id)).toMatchObject({ status, ...note })
      expect(() => tasks.update(task.id, { status: "running" })).toThrow()
      expect(() => tasks.update(task.id, { status: "cancelled" })).toThrow()
      const active = tasks.update(task.id, {
        status: "running",
        handoffVersion: task.handoffVersion + 1,
      })
      expect(() =>
        tasks.update(task.id, { handoffVersion: task.handoffVersion }),
      ).toThrow(/version/i)
      expect(() => tasks.update(task.id, { status: "starting" })).toThrow()
      expect(
        tasks.update(task.id, { completionWake: "none" }).completionWake,
      ).toBe("none")
      for (const snapshot of [active, tasks.get(task.id)]) {
        expect(snapshot?.status).toBe("running")
        expect(snapshot?.completedAt).toBeUndefined()
        expect(snapshot?.resultSummary).toBeUndefined()
        expect(snapshot?.errorMessage).toBeUndefined()
      }
      tasks.update(task.id, { status: "cancelled" })
      expect(() => tasks.update(task.id, { status: "running" })).toThrow(
        /cancelled/,
      )
    },
  )
  it("defaults scoped and global agents to ask", () => {
    const { store, ag } = setup()
    expect(ag.permissionPolicy).toBe("ask")
    const global = store.agents.create({
      name: "Default",
      providerId: "codex",
    })
    expect(global.permissionPolicy).toBe("ask")
  })

  it("enforces non-null leadAgentId and blocks removing the channel lead without reassignment", () => {
    const { store, ws, ag, ag2 } = setup()
    const ch = store.channels.create({
      workspaceId: ws.id,
      kind: "channel",
      name: "leads",
      leadAgentId: ag.id,
      memberAgentIds: [ag.id],
    })
    expect(ch.leadAgentId).toBe(ag.id)
    expect(() => store.channels.removeMember(ch.id, ag.id)).toThrow(/lead/i)
    store.channels.addMember(ch.id, ag2.id)
    store.channels.reassignLead(ch.id, ag2.id)
    store.channels.removeMember(ch.id, ag.id)
    const updated = store.channels.get(ch.id)
    expect(updated?.leadAgentId).toBe(ag2.id)
    expect(updated?.memberAgentIds).toEqual([ag2.id])
  })

  it("validates leadAgentId is a member of memberAgentIds on channels.create", () => {
    const { store, ws, ag, ag2 } = setup()
    expect(() =>
      store.channels.create({
        workspaceId: ws.id,
        kind: "channel",
        name: "bad",
        leadAgentId: ag2.id,
        memberAgentIds: [ag.id],
      }),
    ).toThrow(/lead/i)
    expect(() =>
      store.channels.create({
        workspaceId: ws.id,
        kind: "channel",
        name: "empty-lead",
        leadAgentId: "",
        memberAgentIds: [ag.id],
      }),
    ).toThrow()
    expect(
      store.db.prepare("SELECT COUNT(*) AS n FROM channels").get(),
    ).toEqual({ n: 1 })
  })

  it("assigns strictly monotonic sequence numbers per thread", () => {
    const { store, ws, ag, ch } = setup()
    const t1 = store.threads.create({ channelId: ch.id, workspaceId: ws.id })
    const m1 = store.messages.append({
      threadId: t1.id,
      authorType: "human",
      authorLabel: "you",
      body: "hi",
    })
    const m2 = store.messages.append({
      threadId: t1.id,
      authorType: "agent",
      authorLabel: "claude",
      agentProfileId: ag.id,
      body: "hello",
    })
    expect(m1.sequence).toBe(1)
    expect(m2.sequence).toBe(2)
    const t2 = store.threads.create({ channelId: ch.id, workspaceId: ws.id })
    const other = store.messages.append({
      threadId: t2.id,
      authorType: "human",
      authorLabel: "you",
      body: "independent",
    })
    expect(other.sequence).toBe(1)
    expect(() =>
      store.db
        .prepare(
          "INSERT INTO messages (id, thread_id, sequence, author_type, author_label, body, created_at) VALUES ('dup', ?, 1, 'human', 'x', '', 'now')",
        )
        .run(t1.id),
    ).toThrow()
  })

  it("records fork pointers and traverses the fork DAG with turn event counts", () => {
    const { store, ws, ag, ch } = setup()
    const root = store.threads.create({ channelId: ch.id, workspaceId: ws.id })
    const session = store.memberSessions.upsert({
      threadId: root.id,
      agentProfileId: ag.id,
      status: "idle",
    })
    const early = store.turns.start({
      threadId: root.id,
      memberSessionId: session.id,
    })
    store.turnEvents.append({
      turnId: early.id,
      kind: "thinking",
      payload: { step: 1 },
    })
    const forkAt = store.turns.start({
      threadId: root.id,
      memberSessionId: session.id,
    })
    store.turnEvents.append({
      turnId: forkAt.id,
      kind: "text_delta",
      payload: { text: "fork here" },
    })
    const later = store.turns.start({
      threadId: root.id,
      memberSessionId: session.id,
    })
    store.turnEvents.append({
      turnId: later.id,
      kind: "text_delta",
      payload: { text: "later" },
    })
    const child = store.threads.createFork({
      threadId: root.id,
      forkFromTurnId: forkAt.id,
      title: "fork",
    })
    expect(child.parentThreadId).toBe(root.id)
    expect(child.forkFromTurnId).toBe(forkAt.id)
    expect(
      store.threads.getAncestorChain(child.id, forkAt.id).map((t) => t.id),
    ).toEqual([root.id, child.id])
    expect(store.turnEvents.countThroughTurn(child.id, forkAt.id)).toBe(2)
    const grandchild = store.threads.createFork({
      threadId: child.id,
      forkFromTurnId: forkAt.id,
    })
    expect(
      store.threads.getAncestorChain(grandchild.id, forkAt.id).map((t) => t.id),
    ).toEqual([root.id, child.id, grandchild.id])
    // A fork point on an unrelated chain (same store, other workspace) is rejected.
    const ws2 = store.workspaces.create({
      name: "other",
      rootPath: "/tmp/other",
    })
    const ag3 = store.agents.create({
      workspaceId: ws2.id,
      name: "gpt",
      providerId: "codex",
      permissionPolicy: "ask",
    })
    const ch2 = store.channels.create({
      workspaceId: ws2.id,
      kind: "channel",
      name: "c",
      leadAgentId: ag3.id,
      memberAgentIds: [ag3.id],
    })
    const t3 = store.threads.create({ channelId: ch2.id, workspaceId: ws2.id })
    const s3 = store.memberSessions.upsert({
      threadId: t3.id,
      agentProfileId: ag3.id,
    })
    const foreign = store.turns.start({
      threadId: t3.id,
      memberSessionId: s3.id,
    })
    expect(() => store.threads.getAncestorChain(child.id, foreign.id)).toThrow(
      /chain/i,
    )
    expect(() =>
      store.turnEvents.countThroughTurn(child.id, foreign.id),
    ).toThrow(/chain/i)
  })

  it("executes control lane effects immediately even while acp lane is blocked", async () => {
    const pool = new EffectWorkerPool({
      acpConcurrency: 1,
      controlConcurrency: 4,
    })
    let releaseAcp!: () => void
    const blocked = new Promise<void>((resolve) => {
      releaseAcp = resolve
    })
    const acpDone = pool.enqueue("acp", () => blocked)
    const controlResult = await pool.enqueue("control", async () => "stopped")
    expect(controlResult).toBe("stopped")
    releaseAcp()
    await acpDone
    expect(pool.pending()).toBe(0)
  })

  it("drains accepted jobs and refuses new work during shutdown", async () => {
    const pool = new EffectWorkerPool({ worktreeConcurrency: 1 })
    const gate = Promise.withResolvers<void>()
    const first = pool.enqueue("worktree", () => gate.promise)
    const queued = pool.enqueue("worktree", async () => 2)
    const closing = pool.shutdown()
    expect(pool.state).toBe("draining")
    await expect(pool.enqueue("control", async () => 3)).rejects.toThrow()
    gate.resolve()
    await closing
    await first
    expect(await queued).toBe(2)
    expect(pool.state).toBe("closed")
    expect(pool.pending()).toBe(0)
  })

  it("fences timed-out callbacks and leaves queued work recoverable", async () => {
    const pool = new EffectWorkerPool()
    const gate = Promise.withResolvers<void>()
    const seen: string[] = []
    const store = openStore(":memory:", {
      workerPool: pool,
      effectHandler: async ({ kind }) => {
        seen.push(kind)
        await gate.promise
      },
    })
    store.orchestrator.dispatch({
      type: "workspace.create",
      name: "test",
      rootPath: "/tmp/demo",
      effects: ["one", "two"].map((kind) => ({
        lane: "worktree" as const,
        kind,
        payload: {},
      })),
    })
    await pool.shutdown(1)
    expect(pool.state).toBe("closed")
    expect(store.outbox.listPending().map((effect) => effect.kind)).toEqual([
      "two",
    ])
    store.db.close()
    gate.resolve()
    await pool.idle()
    expect(seen).toEqual(["one"])
  })

  it("claims handoff exactly once with an atomic idempotent update", () => {
    const { store, ws, ag, ch } = setup()
    const thread = store.threads.create({
      channelId: ch.id,
      workspaceId: ws.id,
    })
    const session = store.memberSessions.upsert({
      threadId: thread.id,
      agentProfileId: ag.id,
    })
    const turn = store.turns.start({
      threadId: thread.id,
      memberSessionId: session.id,
    })
    expect(turn.handedOff).toBe(false)
    expect(store.turns.claimHandoff(turn.id)).toBe(true)
    expect(store.turns.claimHandoff(turn.id)).toBe(false)
    expect(store.turns.get(turn.id)?.handedOff).toBe(true)
    expect(() => store.turns.claimHandoff("turn_missing")).toThrow(/not found/i)
  })

  it("migrates, deduplicates and resets per-member ACP context usage", () => {
    const { store, ws, ch, ag } = setup()
    const thread = store.threads.create({
      channelId: ch.id,
      workspaceId: ws.id,
    })
    const key = { threadId: thread.id, agentProfileId: ag.id }
    const session = store.memberSessions.upsert({
      ...key,
      acpSessionId: "first",
    })
    store.db.exec(
      `${downgradeToV21} ALTER TABLE member_sessions DROP COLUMN context_usage; PRAGMA user_version = 20;`,
    )
    runMigrations(store.db)
    expect(store.memberSessions.get(session.id)?.contextUsage).toBeUndefined()
    const events: StoreDomainEvent[] = []
    store.events.subscribe((event) => events.push(event))
    const usage = { used: 62400, size: 200000 }
    const updated = store.memberSessions.updateContextUsage(session.id, usage)
    expect(updated.contextUsage).toEqual({
      ...usage,
      updatedAt: expect.any(String),
    })
    expect(store.memberSessions.get(session.id)).toEqual(updated)
    expect(store.memberSessions.updateContextUsage(session.id, usage)).toEqual(
      updated,
    )
    expect(events).toMatchObject([
      { type: "member_session.upserted", payload: { memberSession: updated } },
    ])
    expect(() =>
      store.memberSessions.updateContextUsage(session.id, { used: 1, size: 0 }),
    ).toThrow()
    expect(
      store.memberSessions.upsert({ ...key, acpSessionId: "first" })
        .contextUsage,
    ).toEqual(updated.contextUsage)
    expect(
      store.memberSessions.clearAppliedPersona(session.id).contextUsage,
    ).toEqual(updated.contextUsage)
    expect(
      store.memberSessions.upsert({ ...key, acpSessionId: "second" })
        .contextUsage,
    ).toBeUndefined()
    expect(store.memberSessions.get(session.id)?.contextUsage).toBeUndefined()
    store.memberSessions.updateContextUsage(session.id, { used: 500 })
    store.agents.update(ag.id, { systemPrompt: "New persona" })
    expect(
      store.memberSessions.markPersonaApplied(thread.id, ag.id, "new")
        .contextUsage,
    ).toBeUndefined()
    store.close()
  })

  it("upserts member sessions in place once turns reference them", () => {
    const { store, ws, ag, ch } = setup()
    const thread = store.threads.create({
      channelId: ch.id,
      workspaceId: ws.id,
    })
    const session = store.memberSessions.upsert({
      threadId: thread.id,
      agentProfileId: ag.id,
    })
    const turn = store.turns.start({
      threadId: thread.id,
      memberSessionId: session.id,
      triggerSequence: 1,
    })
    const rowidBefore = store.db
      .prepare("SELECT rowid FROM member_sessions WHERE id = ?")
      .get(session.id)
    // INSERT OR REPLACE would delete the referenced parent row and trip
    // turns.member_session_id's FK here; an in-place upsert must not.
    const updated = store.memberSessions.upsert({
      threadId: thread.id,
      agentProfileId: ag.id,
      status: "waiting_gate",
      acpSessionId: "acp_1",
      lastSeenSequence: 3,
    })
    expect(updated.id).toBe(session.id)
    expect(updated.createdAt).toBe(session.createdAt)
    expect(updated.status).toBe("waiting_gate")
    expect(updated.acpSessionId).toBe("acp_1")
    expect(updated.lastSeenSequence).toBe(3)
    const linked = store.turns.get(turn.id)
    expect(linked?.memberSessionId).toBe(session.id)
    expect(store.memberSessions.listByThread(thread.id)).toHaveLength(1)
    const rowidAfter = store.db
      .prepare("SELECT rowid FROM member_sessions WHERE id = ?")
      .get(session.id)
    // INSERT OR REPLACE re-inserts (new rowid); the update path must not.
    expect(rowidAfter?.rowid).toBe(rowidBefore?.rowid)
  })

  it("projects permission waits across all turns of a member", () => {
    const { store, ws, ag, ch } = setup()
    const thread = store.threads.create({
      workspaceId: ws.id,
      channelId: ch.id,
    })
    const key = { threadId: thread.id, agentProfileId: ag.id }
    const session = store.memberSessions.upsert(key)
    const status = () =>
      store.memberSessions.getByThreadAgent(thread.id, ag.id)?.status
    const start = () =>
      store.turns.start({ ...key, memberSessionId: session.id })
    const raise = (turnId: string) =>
      store.gates.raise({
        workspaceId: ws.id,
        threadId: thread.id,
        turnId,
        kind: "permission",
        title: "Approval",
        payload: { source: "plugin_tool" },
      })
    const first = start()
    expect(status()).toBe("running")
    const a = raise(first.id)
    const second = start()
    expect(status()).toBe("waiting_gate")
    const b = raise(second.id)
    store.gates.resolve(a.id, { outcome: "approved" }, "human")
    expect(status()).toBe("waiting_gate")
    store.gates.resolve(b.id, { outcome: "approved" }, "human")
    expect(status()).toBe("running")
    store.gates.cancel(raise(second.id).id)
    expect(status()).toBe("running")
    store.turns.complete({ turnId: first.id })
    expect(status()).toBe("running")
    store.turns.complete({ turnId: second.id })
    expect(status()).toBe("idle")
    store.close()
  })

  it("waits on a question without changing the permission state of its turn", () => {
    const { store, ws, ag, ch } = setup()
    const { id: threadId } = store.threads.create({
      workspaceId: ws.id,
      channelId: ch.id,
    })
    const key = { threadId, agentProfileId: ag.id }
    const session = store.memberSessions.upsert(key)
    const turn = store.turns.start({ threadId, memberSessionId: session.id })
    const gate = store.gates.raise({
      threadId,
      turnId: turn.id,
      workspaceId: ws.id,
      kind: "question",
      title: "Which file?",
      payload: {},
    })
    expect(store.turns.get(turn.id)?.status).toBe("running")
    expect(store.memberSessions.getByThreadAgent(threadId, ag.id)?.status).toBe(
      "waiting_gate",
    )
    expect(store.memberSessions.upsert({ ...key, status: "idle" }).status).toBe(
      "waiting_gate",
    )
    store.gates.resolve(gate.id, { answer: "README" }, "human")
    expect(store.memberSessions.getByThreadAgent(threadId, ag.id)?.status).toBe(
      "running",
    )
    store.close()
  })

  it.each(["stopped", "error"] as const)(
    "keeps explicit %s while no turn is active",
    (status) => {
      const { store, ws, ag, ch } = setup()
      const { id: threadId } = store.threads.create({
        workspaceId: ws.id,
        channelId: ch.id,
      })
      const key = { threadId, agentProfileId: ag.id }
      const session = store.memberSessions.upsert(key)
      const turn = store.turns.start({ threadId, memberSessionId: session.id })
      store.turns.cancel(turn.id)
      store.memberSessions.upsert({ ...key, status })
      expect(
        store.memberSessions.upsert({ ...key, lastSeenSequence: 2 }).status,
      ).toBe(status)
      store.close()
    },
  )

  it("rejects a turn whose session belongs to another agent or thread", () => {
    const { store, ws, ag, ag2, ch } = setup()
    const thread = () =>
      store.threads.create({ workspaceId: ws.id, channelId: ch.id })
    const threadId = thread().id
    const session = store.memberSessions.upsert({
      threadId,
      agentProfileId: ag.id,
    })
    const memberSessionId = session.id
    expect(() =>
      store.turns.start({ threadId, memberSessionId, agentProfileId: ag2.id }),
    ).toThrow(/agent/)
    expect(() =>
      store.turns.start({ threadId: thread().id, memberSessionId }),
    ).toThrow(/thread/)
    expect(store.memberSessions.getByThreadAgent(threadId, ag.id)?.status).toBe(
      "idle",
    )
    store.close()
  })

  it("waits for all concurrent permission gates and broadcasts each transition once", () => {
    const { store, ws, ch, ag } = setup()
    const thread = store.threads.create({
      workspaceId: ws.id,
      channelId: ch.id,
    })
    const key = { threadId: thread.id, agentProfileId: ag.id }
    const session = store.memberSessions.upsert({ ...key, status: "running" })
    const turn = store.turns.start({
      threadId: thread.id,
      memberSessionId: session.id,
      triggerSequence: 1,
    })
    const transitions: string[] = []
    store.events.subscribe((event) => {
      if (event.type === "turn.updated")
        transitions.push(event.payload.turn.status)
    })
    const raise = (payload: unknown) =>
      store.gates.raise({
        workspaceId: ws.id,
        threadId: thread.id,
        turnId: turn.id,
        kind: "permission",
        title: "Approval",
        payload,
      })
    const first = raise({
      request: {
        options: [{ optionId: "yes", name: "Allow", kind: "allow_once" }],
      },
    })
    const second = raise({ source: "plugin_tool" })
    store.gates.resolve(first.id, { outcome: "approved" }, "human")
    store.memberSessions.upsert({ ...key, status: "running" })
    expect(
      store.memberSessions.getByThreadAgent(thread.id, ag.id)?.status,
    ).toBe("waiting_gate")
    expect(store.turns.get(turn.id)?.status).toBe("waiting_gate")
    store.gates.cancel(second.id)
    expect(
      store.memberSessions.getByThreadAgent(thread.id, ag.id)?.status,
    ).toBe("running")
    expect(store.turns.get(turn.id)?.status).toBe("running")
    expect(transitions).toEqual(["waiting_gate", "running"])
  })

  it.each(["completed", "failed", "cancelled"] as const)(
    "settles a waiting turn as %s without reviving it on late resolution",
    (status) => {
      const { store, ws, ch, ag } = setup()
      const thread = store.threads.create({
        workspaceId: ws.id,
        channelId: ch.id,
      })
      const key = { threadId: thread.id, agentProfileId: ag.id }
      const session = store.memberSessions.upsert({ ...key, status: "running" })
      const turn = store.turns.start({
        threadId: thread.id,
        memberSessionId: session.id,
      })
      const raise = () =>
        store.gates.raise({
          workspaceId: ws.id,
          threadId: thread.id,
          turnId: turn.id,
          kind: "permission",
          title: "Approval",
          payload: {},
        })
      const gates = [raise(), raise()]
      expect(store.turns.get(turn.id)?.status).toBe("waiting_gate")
      const cancelled: string[] = []
      store.events.subscribe((event) => {
        if (event.type === "gate.cancelled")
          cancelled.push(event.payload.gateId)
      })
      if (status === "completed")
        store.turns.complete({ turnId: turn.id, lastSeenSequence: 3 })
      else if (status === "failed") store.turns.fail(turn.id, "failed")
      else store.turns.cancel(turn.id)
      expect(cancelled.sort()).toEqual(gates.map((g) => g.id).sort())
      for (const gate of gates) {
        expect(store.gates.get(gate.id)?.status).toBe("cancelled")
        expect(() => store.gates.resolve(gate.id, {}, "human")).toThrow(
          /not pending/,
        )
      }
      expect(raise).toThrow(/already finished/)
      expect(() => store.turns.cancel(turn.id)).toThrow(/already finished/)
      expect(store.turns.get(turn.id)?.status).toBe(status)
      expect(
        store.memberSessions.getByThreadAgent(thread.id, ag.id),
      ).toMatchObject({
        status: status === "failed" ? "error" : "idle",
        lastSeenSequence: status === "completed" ? 3 : 0,
      })
    },
  )

  it("resolves decision gates only for the human actor", () => {
    const { store, ws, ch } = setup()
    const thread = store.threads.create({
      channelId: ch.id,
      workspaceId: ws.id,
    })
    const gate = store.gates.raise({
      workspaceId: ws.id,
      threadId: thread.id,
      kind: "permission",
      title: "run rm -rf build",
      payload: { command: "rm -rf build" },
    })
    expect(gate.status).toBe("pending")
    expect(store.gates.listPending(ws.id).map((g) => g.id)).toContain(gate.id)
    expect(() => store.gates.resolve(gate.id, { ok: true }, "agent")).toThrow(
      /human/i,
    )
    const resolved = store.gates.resolve(gate.id, { ok: true }, "human")
    expect(resolved.status).toBe("resolved")
    expect(resolved.resolvedBy).toBe("human")
    expect(resolved.resolvedAt).toBeDefined()
    expect(store.gates.listPending(ws.id)).toHaveLength(0)
    const second = store.gates.raise({
      workspaceId: ws.id,
      threadId: thread.id,
      kind: "question",
      title: "which branch?",
      payload: {},
    })
    expect(() =>
      store.gates.resolve(second.id, { ok: true }, "claude"),
    ).toThrow(/human/i)
    const cancelled = store.gates.cancel(second.id)
    expect(cancelled).toBe(true)
    expect(store.gates.get(second.id)?.status).toBe("cancelled")
  })

  it("converges threads DB-first when removing a worktree and emits a full snapshot", () => {
    const { store, ws, ch } = setup()
    const events: StoreDomainEvent[] = []
    store.events.subscribe((ev) => events.push(ev))
    const wt = store.worktrees.create({
      workspaceId: ws.id,
      repoPath: "/tmp/demo/repo",
      path: "/tmp/demo/wt-main",
      branch: "agent/main",
    })
    const thread = store.threads.create({
      channelId: ch.id,
      workspaceId: ws.id,
      repoPath: "/tmp/demo/repo",
      worktreeId: wt.id,
    })
    store.worktrees.remove(wt.id)
    const after = store.threads.get(thread.id)
    expect(after?.worktreeId).toBeUndefined()
    expect(after?.originCwd).toBe("/tmp/demo/wt-main")
    expect(after?.repoPath).toBe("/tmp/demo")
    const removed = store.worktrees.get(wt.id)
    expect(removed?.status).toBe("removed")
    const snapshot = events.find((ev) => ev.type === "worktree.removed")
    expect(snapshot).toBeDefined()
    const payload = snapshot?.payload as {
      worktree: { status: string; path: string; branch: string }
    }
    expect(payload.worktree.status).toBe("removed")
    expect(payload.worktree.path).toBe("/tmp/demo/wt-main")
    expect(payload.worktree.branch).toBe("agent/main")
    expect(() => store.worktrees.remove(wt.id)).toThrow(/removed|not found/i)
    expect(() => store.worktrees.remove("wt_none")).toThrow(/not found/i)
  })

  it("rechecks pending gates, queue claims and runtime holds in worktree.remove", () => {
    const { store, ws, ch, ag } = setup()
    const wt = store.worktrees.create({
      workspaceId: ws.id,
      repoPath: ws.rootPath,
      path: "/tmp/home/worktrees/demo-0123456789ab/review",
      branch: "review",
    })
    const { id: threadId } = store.threads.create({
      workspaceId: ws.id,
      channelId: ch.id,
      worktreeId: wt.id,
    })
    const remove = () => store.worktrees.remove(wt.id)
    const gate = store.gates.raise({
      workspaceId: ws.id,
      threadId,
      kind: "question",
      title: "ready?",
      payload: {},
    })
    expect(remove).toThrow(/pending gate/)
    expect(() => store.threads.reparentFromWorktree(wt.id, ws.id)).toThrow(
      /pending gate/,
    )
    store.gates.cancel(gate.id)
    const row = store.deliveries.enqueue(threadId, {
      kind: "queue",
      requestId: "review",
      body: "continue",
    })
    expect(remove).toThrow(/delivery/)
    store.deliveries.apply(threadId, { op: "pause" })
    expect(remove).toThrow(/delivery/)
    store.deliveries.apply(threadId, { op: "resume" })
    store.deliveries.apply(threadId, { op: "claim" })
    expect(remove).toThrow(/delivery/)
    store.deliveries.apply(threadId, {
      op: "failed",
      id: row.id,
      errorMessage: "closed",
    })
    const hold = (backgroundTaskCount: number) =>
      store.orchestrator.dispatch({
        type: "acp.hold_changed",
        hold: {
          threadId,
          agentProfileId: ag.id,
          heldSince: "2026-12-29",
          handleId: "active",
          backgroundTaskCount,
        },
      })
    hold(1)
    expect(remove).toThrow(/hold/)
    expect(() =>
      store.orchestrator.transaction(() => {
        hold(0)
        throw new Error("rollback")
      }),
    ).toThrow("rollback")
    expect(remove).toThrow(/hold/)
    expect(store.threads.get(threadId)?.worktreeId).toBe(wt.id)
    hold(0)
    expect(remove().status).toBe("removed")
  })

  it("binds an existing thread to an active worktree and converges symmetrically on removal", () => {
    const { store, ws, ch } = setup()
    const wt = store.worktrees.create({
      workspaceId: ws.id,
      repoPath: "/tmp/demo/repo",
      path: "/tmp/home/worktrees/demo-0123456789ab/wt-bind",
      branch: "heph/thread_bind",
      baseRef: "0123456789abcdef0123456789abcdef01234567",
    })
    const thread = store.threads.create({
      channelId: ch.id,
      workspaceId: ws.id,
    })
    expect(thread.worktreeId).toBeUndefined()
    const fork = store.threads.create({
      channelId: ch.id,
      workspaceId: ws.id,
      parentThreadId: thread.id,
      repoPath: wt.path,
    })
    const updates: unknown[] = []
    store.events.subscribe((event) => {
      if (event.type === "thread.updated") updates.push(event.payload.thread)
    })
    const bound = store.threads.bindWorktree(thread.id, wt.id)
    expect(bound.worktreeId).toBe(wt.id)
    expect(bound.repoPath).toBe("/tmp/home/worktrees/demo-0123456789ab/wt-bind")
    const reread = store.threads.get(thread.id)
    expect(reread?.worktreeId).toBe(wt.id)
    expect(reread?.repoPath).toBe(
      "/tmp/home/worktrees/demo-0123456789ab/wt-bind",
    )
    store.worktrees.remove(wt.id)
    const after = store.threads.get(thread.id)
    expect(after?.worktreeId).toBeUndefined()
    expect(after?.originCwd).toBe(
      "/tmp/home/worktrees/demo-0123456789ab/wt-bind",
    )
    expect(after?.repoPath).toBe("/tmp/demo")
    expect(store.worktrees.get(wt.id)?.status).toBe("removed")
    expect(updates[0]).toEqual(bound)
    expect(updates.slice(1)).toEqual(
      expect.arrayContaining([
        after,
        expect.objectContaining({
          id: fork.id,
          repoPath: ws.rootPath,
          originCwd: wt.path,
        }),
      ]),
    )
  })

  it("rejects thread.bindWorktree on missing, removed, or cross-workspace worktrees", () => {
    const { store, ws, ch } = setup()
    const ws2 = store.workspaces.create({
      name: "other",
      rootPath: "/tmp/other",
    })
    const wt = store.worktrees.create({
      workspaceId: ws.id,
      repoPath: "/tmp/demo/repo",
      path: "/tmp/home/worktrees/demo-0123456789ab/wt-guard",
      branch: "heph/thread_guard",
    })
    const thread = store.threads.create({
      channelId: ch.id,
      workspaceId: ws.id,
    })
    const otherAgent = store.agents.create({
      workspaceId: ws2.id,
      name: "pi",
      providerId: "pi",
      permissionPolicy: "ask",
    })
    const otherThread = store.threads.create({
      channelId: store.channels.create({
        workspaceId: ws2.id,
        kind: "channel",
        name: "elsewhere",
        leadAgentId: otherAgent.id,
        memberAgentIds: [otherAgent.id],
      }).id,
      workspaceId: ws2.id,
    })
    expect(() => store.threads.bindWorktree(thread.id, "wt_none")).toThrow(
      /not found/i,
    )
    expect(() => store.threads.bindWorktree("thread_none", wt.id)).toThrow(
      /not found/i,
    )
    expect(() => store.threads.bindWorktree(otherThread.id, wt.id)).toThrow(
      /workspace/i,
    )
    store.worktrees.remove(wt.id)
    expect(() => store.threads.bindWorktree(thread.id, wt.id)).toThrow(
      /not active/i,
    )
  })

  it("advances stoppedThroughSequence monotonically and never regresses", () => {
    const { store, ws, ag, ag2, ch } = setup()
    const thread = store.threads.create({
      channelId: ch.id,
      workspaceId: ws.id,
    })
    const s1 = store.memberSessions.upsert({
      threadId: thread.id,
      agentProfileId: ag.id,
    })
    const s2 = store.memberSessions.upsert({
      threadId: thread.id,
      agentProfileId: ag2.id,
    })
    expect(store.memberSessions.advanceStoppedThrough(thread.id, 5)).toBe(2)
    expect(store.memberSessions.get(s1.id)?.stoppedThroughSequence).toBe(5)
    expect(store.memberSessions.get(s2.id)?.stoppedThroughSequence).toBe(5)
    expect(store.memberSessions.advanceStoppedThrough(thread.id, 3)).toBe(0)
    expect(store.memberSessions.get(s1.id)?.stoppedThroughSequence).toBe(5)
    expect(() =>
      store.memberSessions.advanceStoppedThrough("t_none", 1),
    ).toThrow(/not found/i)
  })

  it("commits state and outbox atomically, emitting events and effects strictly post-commit", async () => {
    const pool = new EffectWorkerPool()
    const seen: string[] = []
    const store = openStore(":memory:", {
      workerPool: pool,
      effectHandler: async (effect) => {
        expect(store.orchestrator.inTransaction).toBe(false)
        seen.push(`effect:${effect.kind}`)
      },
    })
    store.events.subscribe((ev) => {
      expect(store.orchestrator.inTransaction).toBe(false)
      seen.push(`event:${ev.type}`)
    })
    const result = store.orchestrator.dispatch<{ id: string }>({
      type: "workspace.create",
      name: "demo",
      rootPath: "/tmp/demo",
      effects: [
        {
          lane: "worktree",
          kind: "create_dir",
          payload: { path: "/tmp/demo" },
        },
      ],
    })
    expect(result.value.id).toBeDefined()
    expect(result.effectIds).toHaveLength(1)
    await pool.idle()
    expect(seen).toEqual(["event:workspace.created", "effect:create_dir"])
    expect(store.outbox.listPending()).toHaveLength(0)
    expect(store.db.prepare("SELECT status FROM outbox_effects").all()).toEqual(
      [{ status: "done" }],
    )
    expect(() =>
      store.channels.create({
        workspaceId: result.value.id,
        kind: "channel",
        name: "x",
        leadAgentId: "ag_none",
        memberAgentIds: ["ag_none"],
      }),
    ).toThrow()
    expect(
      store.db.prepare("SELECT COUNT(*) AS n FROM channels").get(),
    ).toEqual({ n: 0 })
    expect(store.outbox.listPending()).toHaveLength(0)
    expect(seen).toEqual(["event:workspace.created", "effect:create_dir"])
  })

  it("emits turn.completed with terminal snapshots on turn.fail and turn.cancel", () => {
    const { store, ws, ag, ch } = setup()
    const thread = store.threads.create({
      channelId: ch.id,
      workspaceId: ws.id,
    })
    const session = store.memberSessions.upsert({
      threadId: thread.id,
      agentProfileId: ag.id,
      status: "running",
    })
    const events: StoreDomainEvent[] = []
    store.events.subscribe((ev) => events.push(ev))

    const failing = store.turns.start({
      threadId: thread.id,
      memberSessionId: session.id,
    })
    store.turns.fail(failing.id, "boom")
    const failCompleted = events.find(
      (ev) =>
        ev.type === "turn.completed" &&
        (ev.payload as { turn: { id: string } }).turn.id === failing.id,
    )
    expect(
      (failCompleted?.payload as { turn: { status: string } } | undefined)?.turn
        .status,
    ).toBe("failed")

    const cancelling = store.turns.start({
      threadId: thread.id,
      memberSessionId: session.id,
    })
    store.turns.cancel(cancelling.id)
    const cancelCompleted = events.find(
      (ev) =>
        ev.type === "turn.completed" &&
        (ev.payload as { turn: { id: string } }).turn.id === cancelling.id,
    )
    expect(
      (cancelCompleted?.payload as { turn: { status: string } } | undefined)
        ?.turn.status,
    ).toBe("cancelled")
  })

  it("migrates a populated v1 database to v3 with intact foreign keys", () => {
    const dir = mkdtempSync(join(tmpdir(), "heph-store-v1-v2-"))
    const dbPath = join(dir, "store.db")
    try {
      const legacy = new DatabaseSync(dbPath)
      legacy.exec("PRAGMA journal_mode = WAL")
      legacy.exec("PRAGMA foreign_keys = ON")
      legacy.exec(`
        CREATE TABLE workspaces (
          id TEXT PRIMARY KEY,
          name TEXT NOT NULL,
          root_path TEXT NOT NULL,
          created_at TEXT NOT NULL
        );
        CREATE TABLE agent_profiles (
          id TEXT PRIMARY KEY,
          workspace_id TEXT NOT NULL REFERENCES workspaces(id),
          name TEXT NOT NULL,
          provider_id TEXT NOT NULL,
          description TEXT,
          role TEXT NOT NULL CHECK (role IN ('writer', 'readonly')),
          permission_policy TEXT NOT NULL
            CHECK (permission_policy IN ('ask', 'accept_edits', 'full_access')),
          host_tools_policy TEXT CHECK (host_tools_policy IN ('host', 'agent')),
          created_at TEXT NOT NULL,
          UNIQUE (workspace_id, name)
        );
        CREATE TABLE worktrees (
          id TEXT PRIMARY KEY,
          workspace_id TEXT NOT NULL REFERENCES workspaces(id),
          repo_path TEXT NOT NULL,
          path TEXT NOT NULL,
          branch TEXT NOT NULL,
          base_ref TEXT,
          status TEXT NOT NULL CHECK (status IN ('active', 'removed')),
          created_at TEXT NOT NULL
        );
        CREATE TABLE channels (
          id TEXT PRIMARY KEY,
          workspace_id TEXT NOT NULL REFERENCES workspaces(id),
          kind TEXT NOT NULL CHECK (kind IN ('dm', 'channel')),
          name TEXT NOT NULL,
          lead_agent_id TEXT NOT NULL REFERENCES agent_profiles(id),
          max_auto_hops INTEGER NOT NULL DEFAULT 5,
          created_at TEXT NOT NULL
        );
        CREATE TABLE channel_members (
          channel_id TEXT NOT NULL REFERENCES channels(id),
          agent_id TEXT NOT NULL REFERENCES agent_profiles(id),
          PRIMARY KEY (channel_id, agent_id)
        );
        CREATE TABLE threads (
          id TEXT PRIMARY KEY,
          channel_id TEXT NOT NULL REFERENCES channels(id),
          workspace_id TEXT NOT NULL REFERENCES workspaces(id),
          title TEXT,
          parent_thread_id TEXT REFERENCES threads(id),
          fork_from_turn_id TEXT REFERENCES turns(id),
          repo_path TEXT,
          worktree_id TEXT REFERENCES worktrees(id),
          origin_cwd TEXT,
          created_at TEXT NOT NULL
        );
        CREATE TABLE member_sessions (
          id TEXT PRIMARY KEY,
          thread_id TEXT NOT NULL REFERENCES threads(id),
          agent_profile_id TEXT NOT NULL REFERENCES agent_profiles(id),
          acp_session_id TEXT,
          status TEXT NOT NULL
            CHECK (status IN ('idle', 'running', 'waiting_gate', 'stopped', 'error')),
          last_seen_sequence INTEGER NOT NULL DEFAULT 0 CHECK (last_seen_sequence >= 0),
          stopped_through_sequence INTEGER NOT NULL DEFAULT 0
            CHECK (stopped_through_sequence >= 0),
          pending_fork_prefix TEXT,
          created_at TEXT NOT NULL,
          updated_at TEXT NOT NULL,
          UNIQUE (thread_id, agent_profile_id)
        );
        CREATE TABLE turns (
          id TEXT PRIMARY KEY,
          thread_id TEXT NOT NULL REFERENCES threads(id),
          member_session_id TEXT NOT NULL REFERENCES member_sessions(id),
          agent_profile_id TEXT NOT NULL REFERENCES agent_profiles(id),
          trigger_message_id TEXT REFERENCES messages(id),
          trigger_sequence INTEGER NOT NULL DEFAULT 0 CHECK (trigger_sequence >= 0),
          status TEXT NOT NULL CHECK (
            status IN ('queued', 'running', 'waiting_gate', 'completed', 'failed', 'cancelled')
          ),
          completed_reply TEXT,
          handed_off INTEGER NOT NULL DEFAULT 0 CHECK (handed_off IN (0, 1)),
          token_usage TEXT,
          duration_ms INTEGER,
          artifact_ids TEXT,
          created_at TEXT NOT NULL,
          completed_at TEXT
        );
        CREATE TABLE messages (
          id TEXT PRIMARY KEY,
          thread_id TEXT NOT NULL REFERENCES threads(id),
          sequence INTEGER NOT NULL CHECK (sequence >= 1),
          author_type TEXT NOT NULL
            CHECK (author_type IN ('human', 'agent', 'system', 'gate_resolution')),
          author_label TEXT NOT NULL,
          agent_profile_id TEXT REFERENCES agent_profiles(id),
          body TEXT NOT NULL,
          root_request_id TEXT,
          hop_count INTEGER NOT NULL DEFAULT 0 CHECK (hop_count >= 0),
          attachments TEXT,
          artifact_ids TEXT,
          created_at TEXT NOT NULL,
          UNIQUE (thread_id, sequence)
        );
        CREATE TABLE turn_events (
          id TEXT PRIMARY KEY,
          turn_id TEXT NOT NULL REFERENCES turns(id),
          parent_id TEXT REFERENCES turn_events(id),
          sequence INTEGER NOT NULL CHECK (sequence >= 0),
          kind TEXT NOT NULL CHECK (
            kind IN ('text_delta', 'tool_call', 'tool_result', 'diff', 'plan_step', 'thinking', 'error')
          ),
          payload TEXT NOT NULL,
          created_at TEXT NOT NULL
        );
        CREATE TABLE decision_gates (
          id TEXT PRIMARY KEY,
          workspace_id TEXT NOT NULL REFERENCES workspaces(id),
          thread_id TEXT NOT NULL REFERENCES threads(id),
          turn_id TEXT REFERENCES turns(id),
          kind TEXT NOT NULL CHECK (kind IN ('permission', 'question')),
          status TEXT NOT NULL DEFAULT 'pending'
            CHECK (status IN ('pending', 'resolved', 'cancelled')),
          title TEXT NOT NULL,
          payload TEXT NOT NULL,
          resolution TEXT,
          resolved_by TEXT CHECK (resolved_by = 'human'),
          created_at TEXT NOT NULL,
          resolved_at TEXT
        );
        CREATE TABLE artifacts (
          id TEXT PRIMARY KEY,
          workspace_id TEXT NOT NULL REFERENCES workspaces(id),
          thread_id TEXT NOT NULL REFERENCES threads(id),
          turn_id TEXT REFERENCES turns(id),
          kind TEXT NOT NULL,
          label TEXT NOT NULL,
          uri TEXT NOT NULL,
          metadata TEXT,
          created_at TEXT NOT NULL
        );
        CREATE TABLE outbox_effects (
          id TEXT PRIMARY KEY,
          lane TEXT NOT NULL CHECK (lane IN ('control', 'acp', 'worktree', 'mcp')),
          kind TEXT NOT NULL,
          payload TEXT NOT NULL,
          status TEXT NOT NULL DEFAULT 'pending'
            CHECK (status IN ('pending', 'dispatched', 'done', 'failed')),
          attempts INTEGER NOT NULL DEFAULT 0 CHECK (attempts >= 0),
          last_error TEXT,
          created_at TEXT NOT NULL,
          dispatched_at TEXT
        );
        PRAGMA user_version = 1;
      `)
      legacy
        .prepare(
          "INSERT INTO workspaces (id, name, root_path, created_at) VALUES (?, ?, ?, ?)",
        )
        .run("ws_1", "legacy", "/tmp/legacy", "2026-01-01T00:00:00.000Z")
      legacy
        .prepare(
          "INSERT INTO agent_profiles (id, workspace_id, name, provider_id, description, role, permission_policy, host_tools_policy, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)",
        )
        .run(
          "ag_1",
          "ws_1",
          "Reviewer",
          "claude-code",
          "reviews diffs",
          "readonly",
          "ask",
          "agent",
          "2026-01-01T00:00:00.000Z",
        )
      legacy
        .prepare(
          "INSERT INTO channels (id, workspace_id, kind, name, lead_agent_id, max_auto_hops, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)",
        )
        .run(
          "ch_1",
          "ws_1",
          "dm",
          "Reviewer",
          "ag_1",
          5,
          "2026-01-01T00:00:00.000Z",
        )
      legacy
        .prepare(
          "INSERT INTO channel_members (channel_id, agent_id) VALUES (?, ?)",
        )
        .run("ch_1", "ag_1")
      legacy
        .prepare(
          "INSERT INTO threads (id, channel_id, workspace_id, title, created_at) VALUES (?, ?, ?, ?, ?)",
        )
        .run("th_1", "ch_1", "ws_1", "init", "2026-01-01T00:00:00.000Z")
      legacy
        .prepare(
          "INSERT INTO member_sessions (id, thread_id, agent_profile_id, acp_session_id, status, last_seen_sequence, stopped_through_sequence, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)",
        )
        .run(
          "ms_1",
          "th_1",
          "ag_1",
          "acp_legacy",
          "idle",
          1,
          0,
          "2026-01-01T00:00:00.000Z",
          "2026-01-01T00:00:00.000Z",
        )
      legacy
        .prepare(
          "INSERT INTO messages (id, thread_id, sequence, author_type, author_label, agent_profile_id, body, hop_count, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)",
        )
        .run(
          "msg_1",
          "th_1",
          1,
          "agent",
          "Reviewer",
          "ag_1",
          "legacy message",
          0,
          "2026-01-01T00:00:00.000Z",
        )
      legacy
        .prepare(
          "INSERT INTO turns (id, thread_id, member_session_id, agent_profile_id, trigger_message_id, trigger_sequence, status, completed_reply, handed_off, created_at, completed_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
        )
        .run(
          "turn_1",
          "th_1",
          "ms_1",
          "ag_1",
          "msg_1",
          1,
          "completed",
          "done",
          0,
          "2026-01-01T00:00:00.000Z",
          "2026-01-01T00:00:01.000Z",
        )
      legacy.close()

      const store = openStore(dbPath)
      expect(store.db.prepare("PRAGMA user_version").get()).toEqual({
        user_version: 22,
      })
      expect(
        store.db.prepare("PRAGMA table_info(automations)").all(),
      ).toContainEqual(
        expect.objectContaining({
          name: "action",
          notnull: 1,
          dflt_value: "'run_thread'",
        }),
      )
      for (const table of ["work_todos", "automation_runs"]) {
        expect(
          store.db
            .prepare(`PRAGMA table_info(${table})`)
            .all()
            .map((row) => row.name),
        ).toEqual(
          expect.arrayContaining([
            "execution_attempt_id",
            "execution_phase",
            "execution_message_id",
            "execution_agent_id",
            "execution_turn_id",
            "thread_id",
            "worktree_id",
          ]),
        )
      }
      expect(store.db.prepare("PRAGMA foreign_keys").get()).toEqual({
        foreign_keys: 1,
      })
      expect(store.db.prepare("PRAGMA foreign_key_check").all()).toEqual([])
      expect(store.workspaces.get("ws_1")?.name).toBe("legacy")
      expect(store.agents.get("ag_1")?.name).toBe("Reviewer")
      expect(store.channels.get("ch_1")?.leadAgentId).toBe("ag_1")
      expect(store.threads.get("th_1")?.title).toBe("init")
      expect(store.threads.get("th_1")?.rootThreadId).toBe("th_1")
      expect(store.messages.get("msg_1")?.body).toBe("legacy message")
      expect(store.turns.get("turn_1")?.completedReply).toBe("done")
      expect(store.memberSessions.get("ms_1")?.needsSessionReset).toBe(false)
      expect(
        store.memberSessions.get("ms_1")?.appliedPersonaHash,
      ).toBeUndefined()

      // Inline UNIQUE (workspace_id, name) is replaced by partial unique index.
      expect(store.agents.get("ag_1")?.permissionPolicy).toBe("readonly")
      store.agents.archive("ag_1")
      const replacement = store.agents.create({
        workspaceId: "ws_1",
        name: "Reviewer",
        providerId: "codex",
        permissionPolicy: "readonly",
      })
      expect(replacement.name).toBe("Reviewer")
      store.db.close()
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it("archives agents with history, emits agent_profile.updated, and allows reusing active names", () => {
    const { store, ws, ag, ch } = setup()
    const reviewer = store.agents.create({
      workspaceId: ws.id,
      name: "Reviewer",
      providerId: "codex",
      permissionPolicy: "readonly",
    })
    store.channels.addMember(ch.id, reviewer.id)
    const dm = store.channels.create({
      workspaceId: ws.id,
      kind: "dm",
      name: "Reviewer DM",
      leadAgentId: reviewer.id,
      memberAgentIds: [reviewer.id],
    })
    const dmThread = store.threads.create({
      channelId: dm.id,
      workspaceId: ws.id,
    })
    store.messages.append({
      threadId: dmThread.id,
      authorType: "agent",
      authorLabel: "Reviewer",
      agentProfileId: reviewer.id,
      body: "LGTM",
    })
    expect(() =>
      store.agents.create({
        workspaceId: ws.id,
        name: "Reviewer",
        providerId: "codex",
        permissionPolicy: "readonly",
      }),
    ).toThrow(/UNIQUE/i)

    const events: StoreDomainEvent[] = []
    store.events.subscribe((ev) => events.push(ev))
    const archived = store.agents.archive(reviewer.id)
    expect(archived.archivedAt).toBeDefined()
    expect(archived.updatedAt).toBe(archived.archivedAt)
    expect(events.some((ev) => ev.type === "agent_profile.removed")).toBe(false)
    const updatedEv = events.find((ev) => ev.type === "agent_profile.updated")
    expect(updatedEv).toBeDefined()
    expect(
      (
        updatedEv?.payload as
          | {
              agentProfile: { id: string; archivedAt?: string }
            }
          | undefined
      )?.agentProfile.archivedAt,
    ).toBe(archived.archivedAt)
    const channelUpdatedEvents = events.filter(
      (ev) => ev.type === "channel.updated",
    )
    expect(channelUpdatedEvents).toHaveLength(1)
    expect(
      (
        channelUpdatedEvents[0]?.payload as
          | { channel: { id: string; memberAgentIds: string[] } }
          | undefined
      )?.channel,
    ).toMatchObject({ id: ch.id, memberAgentIds: [ag.id] })

    expect(
      store.agents.listByWorkspace(ws.id).map((agent) => agent.name),
    ).not.toContain("Reviewer")
    expect(
      store.agents
        .listByWorkspace(ws.id, { includeArchived: true })
        .map((agent) => agent.name),
    ).toContain("Reviewer")
    expect(store.channels.get(ch.id)?.memberAgentIds).toEqual([ag.id])
    expect(store.channels.get(dm.id)?.memberAgentIds).toEqual([reviewer.id])
    expect(() => store.agents.archive(reviewer.id)).toThrow(/archived/i)

    const nextReviewer = store.agents.create({
      workspaceId: ws.id,
      name: "Reviewer",
      providerId: "claude-code",
      permissionPolicy: "readonly",
    })
    expect(nextReviewer.id).not.toBe(reviewer.id)
    expect(nextReviewer.archivedAt).toBeUndefined()
    expect(
      store.agents
        .listByWorkspace(ws.id)
        .filter((agent) => agent.name === "Reviewer"),
    ).toHaveLength(1)
  })

  it("blocks archiving an active non-DM channel lead until reassigned", () => {
    const { store, ag, ag2, ch } = setup()
    store.channels.addMember(ch.id, ag2.id)
    expect(() => store.agents.archive(ag.id)).toThrow(/lead/i)
    expect(store.agents.get(ag.id)?.archivedAt).toBeUndefined()
    store.channels.reassignLead(ch.id, ag2.id)
    const archived = store.agents.archive(ag.id)
    expect(archived.archivedAt).toBeDefined()
    expect(store.channels.get(ch.id)?.memberAgentIds).toEqual([ag2.id])
  })

  it("marks member sessions for reset without clearing acpSessionId when persona fields change", () => {
    const { store, ws, ag, ag2, ch } = setup()
    const thread = store.threads.create({
      channelId: ch.id,
      workspaceId: ws.id,
    })
    const s1 = store.memberSessions.upsert({
      threadId: thread.id,
      agentProfileId: ag.id,
      status: "waiting_gate",
      acpSessionId: "s1",
    })
    const s2 = store.memberSessions.upsert({
      threadId: thread.id,
      agentProfileId: ag2.id,
      status: "idle",
      acpSessionId: "s2",
    })
    expect(s1.needsSessionReset).toBe(false)

    // Cosmetic fields do not trigger session reset.
    store.agents.update(ag.id, {
      name: "claude-renamed",
      description: "updated bio",
      avatar: { kind: "notionists", seed: "claude-2", bgTone: "teal" },
    })
    expect(store.memberSessions.get(s1.id)?.needsSessionReset).toBe(false)

    // Changing systemPrompt flags reset while preserving acpSessionId and status.
    store.agents.update(ag.id, { systemPrompt: "Be concise." })
    const afterPrompt = store.memberSessions.get(s1.id)
    expect(afterPrompt?.acpSessionId).toBe("s1")
    expect(afterPrompt?.status).toBe("waiting_gate")
    expect(afterPrompt?.needsSessionReset).toBe(true)
    expect(store.memberSessions.get(s2.id)?.needsSessionReset).toBe(false)

    // markPersonaApplied clears the flag and records the hash.
    const applied = store.memberSessions.markPersonaApplied(
      thread.id,
      ag.id,
      "hash-abc",
    )
    expect(applied.needsSessionReset).toBe(false)
    expect(applied.appliedPersonaHash).toBe("hash-abc")
    expect(applied.acpSessionId).toBe("s1")

    const compacted = store.memberSessions.clearAppliedPersona(s1.id)
    expect(compacted.appliedPersonaHash).toBeUndefined()
    expect(compacted.needsSessionReset).toBe(false)
    expect(compacted.acpSessionId).toBe("s1")
    expect(store.memberSessions.get(s1.id)).toEqual(compacted)

    // Changing providerId / permissionPolicy / hostToolsPolicy also flags reset.
    store.agents.update(ag.id, { providerId: "codex" })
    expect(store.memberSessions.get(s1.id)?.needsSessionReset).toBe(true)
    expect(store.memberSessions.get(s1.id)?.acpSessionId).toBe("s1")

    store.memberSessions.markPersonaApplied(thread.id, ag.id, "hash-def")
    store.agents.update(ag.id, { permissionPolicy: "readonly" })
    expect(store.memberSessions.get(s1.id)?.needsSessionReset).toBe(true)

    store.memberSessions.markPersonaApplied(thread.id, ag.id, "hash-ghi")
    store.agents.update(ag.id, { permissionPolicy: "full_access" })
    expect(store.memberSessions.get(s1.id)?.needsSessionReset).toBe(true)

    store.memberSessions.markPersonaApplied(thread.id, ag.id, "hash-jkl")
    store.agents.update(ag.id, { hostToolsPolicy: "agent" })
    expect(store.memberSessions.get(s1.id)?.needsSessionReset).toBe(true)
  })

  it("persists global defaults across projects and restores archived profiles", () => {
    const { store, ws } = setup()
    const agent = store.agents.create({
      name: "Architect",
      providerId: "codex",
      defaultModel: "m1",
      defaultConfigOptions: { effort: "high" },
    })
    expect(store.agents.listByWorkspace(ws.id)).toContainEqual(agent)
    expect(store.agents.listByWorkspace()).toContainEqual(agent)
    store.agents.archive(agent.id)
    expect(store.agents.listByWorkspace()).toEqual([])
    store.agents.unarchive(agent.id)
    expect(
      store.agents.update(agent.id, { defaultModel: null }).defaultModel,
    ).toBeUndefined()
    expect(store.agents.get(agent.id)?.defaultConfigOptions).toEqual({
      effort: "high",
    })
  })
  it("guards hard-delete for referenced agents and removes unreferenced ones", () => {
    const { store, ws, ch } = setup()
    const referenced = store.agents.create({
      workspaceId: ws.id,
      name: "HasMsg",
      providerId: "claude-code",
      permissionPolicy: "readonly",
    })
    const thread = store.threads.create({
      channelId: ch.id,
      workspaceId: ws.id,
    })
    store.messages.append({
      threadId: thread.id,
      authorType: "agent",
      authorLabel: "HasMsg",
      agentProfileId: referenced.id,
      body: "history",
    })
    expect(() => store.agents.remove(referenced.id)).toThrow(/archive/i)

    const withTurn = store.agents.create({
      workspaceId: ws.id,
      name: "HasTurn",
      providerId: "codex",
      permissionPolicy: "ask",
    })
    const session = store.memberSessions.upsert({
      threadId: thread.id,
      agentProfileId: withTurn.id,
    })
    store.turns.start({
      threadId: thread.id,
      memberSessionId: session.id,
    })
    expect(() => store.agents.remove(withTurn.id)).toThrow(/archive/i)

    const unreferenced = store.agents.create({
      workspaceId: ws.id,
      name: "Disposable",
      providerId: "pi",
      permissionPolicy: "readonly",
    })
    const events: StoreDomainEvent[] = []
    store.events.subscribe((ev) => events.push(ev))
    store.agents.remove(unreferenced.id)
    expect(store.agents.get(unreferenced.id)).toBeUndefined()
    expect(events.some((ev) => ev.type === "agent_profile.removed")).toBe(true)
  })

  it("updates workspace name without altering rootPath and rejects empty names", () => {
    const { store, ws } = setup()
    const events: StoreDomainEvent[] = []
    store.events.subscribe((ev) => events.push(ev))
    expect(() => store.workspaces.update(ws.id, { name: "" })).toThrow()
    expect(() => store.workspaces.update(ws.id, { name: "   " })).toThrow()

    const updated = store.workspaces.update(ws.id, {
      name: "renamed",
      ...({ rootPath: "/tmp/evil" } as object),
    })
    expect(updated.name).toBe("renamed")
    expect(updated.rootPath).toBe("/tmp/demo")
    expect(store.workspaces.get(ws.id)?.rootPath).toBe("/tmp/demo")
    expect(events.map((ev) => ev.type)).toEqual(["workspace.updated"])
  })

  it("lists decision gates filtered by workspace, status, and limit newest-first", () => {
    const { store, ws, ch } = setup()
    const ws2 = store.workspaces.create({
      name: "ws2",
      rootPath: "/tmp/ws2",
    })
    const agOther = store.agents.create({
      workspaceId: ws2.id,
      name: "other",
      providerId: "codex",
      permissionPolicy: "ask",
    })
    const ch2 = store.channels.create({
      workspaceId: ws2.id,
      kind: "channel",
      name: "c2",
      leadAgentId: agOther.id,
      memberAgentIds: [agOther.id],
    })
    const t1 = store.threads.create({ channelId: ch.id, workspaceId: ws.id })
    const t2 = store.threads.create({ channelId: ch2.id, workspaceId: ws2.id })

    const g1 = store.gates.raise({
      workspaceId: ws.id,
      threadId: t1.id,
      kind: "permission",
      title: "oldest",
      payload: {},
    })
    const g2 = store.gates.raise({
      workspaceId: ws.id,
      threadId: t1.id,
      kind: "question",
      title: "middle",
      payload: {},
    })
    const g3 = store.gates.raise({
      workspaceId: ws2.id,
      threadId: t2.id,
      kind: "permission",
      title: "other-ws",
      payload: {},
    })
    const g4 = store.gates.raise({
      workspaceId: ws.id,
      threadId: t1.id,
      kind: "permission",
      title: "newest",
      payload: {},
    })
    store.db
      .prepare("UPDATE decision_gates SET created_at = ? WHERE id = ?")
      .run("2026-01-01T00:00:01.000Z", g1.id)
    store.db
      .prepare("UPDATE decision_gates SET created_at = ? WHERE id = ?")
      .run("2026-01-01T00:00:02.000Z", g2.id)
    store.db
      .prepare("UPDATE decision_gates SET created_at = ? WHERE id = ?")
      .run("2026-01-01T00:00:03.000Z", g3.id)
    store.db
      .prepare("UPDATE decision_gates SET created_at = ? WHERE id = ?")
      .run("2026-01-01T00:00:04.000Z", g4.id)

    store.gates.resolve(g2.id, { answer: "main" }, "human")
    store.gates.cancel(g4.id)

    expect(store.gates.list().map((g) => g.id)).toEqual([
      g4.id,
      g3.id,
      g2.id,
      g1.id,
    ])
    expect(
      store.gates.list({ workspaceId: ws.id, status: "all" }).map((g) => g.id),
    ).toEqual([g4.id, g2.id, g1.id])
    expect(
      store.gates
        .list({ workspaceId: ws.id, status: "pending" })
        .map((g) => g.id),
    ).toEqual([g1.id])
    expect(
      store.gates
        .list({ workspaceId: ws.id, status: "resolved" })
        .map((g) => g.id),
    ).toEqual([g2.id])
    expect(
      store.gates
        .list({ workspaceId: ws.id, status: "cancelled" })
        .map((g) => g.id),
    ).toEqual([g4.id])
    expect(store.gates.list({ limit: 2 }).map((g) => g.id)).toEqual([
      g4.id,
      g3.id,
    ])
  })

  it("migrates a populated v2 database to v3 and backfills fork relationship and rootThreadId", () => {
    const dir = mkdtempSync(join(tmpdir(), "heph-store-v2-v3-"))
    const dbPath = join(dir, "store.db")
    try {
      const v2 = new DatabaseSync(dbPath)
      v2.exec("PRAGMA journal_mode = WAL")
      v2.exec("PRAGMA foreign_keys = ON")
      v2.exec(`
        CREATE TABLE workspaces (
          id TEXT PRIMARY KEY,
          name TEXT NOT NULL,
          root_path TEXT NOT NULL,
          created_at TEXT NOT NULL
        );
        CREATE TABLE agent_templates (
          id TEXT PRIMARY KEY,
          name TEXT NOT NULL,
          provider_id TEXT NOT NULL,
          description TEXT,
          system_prompt TEXT,
          avatar TEXT,
          role TEXT NOT NULL CHECK (role IN ('writer', 'readonly')),
          permission_policy TEXT NOT NULL
            CHECK (permission_policy IN ('ask', 'accept_edits', 'full_access')),
          host_tools_policy TEXT CHECK (host_tools_policy IN ('host', 'agent')),
          created_at TEXT NOT NULL,
          updated_at TEXT NOT NULL
        );
        CREATE TABLE agent_profiles (
          id TEXT PRIMARY KEY,
          workspace_id TEXT NOT NULL REFERENCES workspaces(id),
          template_id TEXT REFERENCES agent_templates(id) ON DELETE SET NULL,
          name TEXT NOT NULL,
          provider_id TEXT NOT NULL,
          description TEXT,
          system_prompt TEXT,
          avatar TEXT,
          role TEXT NOT NULL CHECK (role IN ('writer', 'readonly')),
          permission_policy TEXT NOT NULL
            CHECK (permission_policy IN ('ask', 'accept_edits', 'full_access')),
          host_tools_policy TEXT CHECK (host_tools_policy IN ('host', 'agent')),
          created_at TEXT NOT NULL,
          updated_at TEXT,
          archived_at TEXT
        );
        CREATE TABLE worktrees (
          id TEXT PRIMARY KEY,
          workspace_id TEXT NOT NULL REFERENCES workspaces(id),
          repo_path TEXT NOT NULL,
          path TEXT NOT NULL,
          branch TEXT NOT NULL,
          base_ref TEXT,
          status TEXT NOT NULL CHECK (status IN ('active', 'removed')),
          created_at TEXT NOT NULL
        );
        CREATE TABLE channels (
          id TEXT PRIMARY KEY,
          workspace_id TEXT NOT NULL REFERENCES workspaces(id),
          kind TEXT NOT NULL CHECK (kind IN ('dm', 'channel')),
          name TEXT NOT NULL,
          lead_agent_id TEXT NOT NULL REFERENCES agent_profiles(id),
          max_auto_hops INTEGER NOT NULL DEFAULT 5,
          created_at TEXT NOT NULL
        );
        CREATE TABLE channel_members (
          channel_id TEXT NOT NULL REFERENCES channels(id),
          agent_id TEXT NOT NULL REFERENCES agent_profiles(id),
          PRIMARY KEY (channel_id, agent_id)
        );
        CREATE TABLE threads (
          id TEXT PRIMARY KEY,
          channel_id TEXT NOT NULL REFERENCES channels(id),
          workspace_id TEXT NOT NULL REFERENCES workspaces(id),
          title TEXT,
          parent_thread_id TEXT REFERENCES threads(id),
          fork_from_turn_id TEXT REFERENCES turns(id),
          repo_path TEXT,
          worktree_id TEXT REFERENCES worktrees(id),
          origin_cwd TEXT,
          created_at TEXT NOT NULL
        );
        CREATE TABLE member_sessions (
          id TEXT PRIMARY KEY,
          thread_id TEXT NOT NULL REFERENCES threads(id),
          agent_profile_id TEXT NOT NULL REFERENCES agent_profiles(id),
          acp_session_id TEXT,
          status TEXT NOT NULL
            CHECK (status IN ('idle', 'running', 'waiting_gate', 'stopped', 'error')),
          last_seen_sequence INTEGER NOT NULL DEFAULT 0 CHECK (last_seen_sequence >= 0),
          stopped_through_sequence INTEGER NOT NULL DEFAULT 0
            CHECK (stopped_through_sequence >= 0),
          pending_fork_prefix TEXT,
          needs_session_reset INTEGER NOT NULL DEFAULT 0
            CHECK (needs_session_reset IN (0, 1)),
          applied_persona_hash TEXT,
          created_at TEXT NOT NULL,
          updated_at TEXT NOT NULL,
          UNIQUE (thread_id, agent_profile_id)
        );
        CREATE TABLE turns (
          id TEXT PRIMARY KEY,
          thread_id TEXT NOT NULL REFERENCES threads(id),
          member_session_id TEXT NOT NULL REFERENCES member_sessions(id),
          agent_profile_id TEXT NOT NULL REFERENCES agent_profiles(id),
          trigger_message_id TEXT REFERENCES messages(id),
          trigger_sequence INTEGER NOT NULL DEFAULT 0 CHECK (trigger_sequence >= 0),
          status TEXT NOT NULL CHECK (
            status IN ('queued', 'running', 'waiting_gate', 'completed', 'failed', 'cancelled')
          ),
          completed_reply TEXT,
          handed_off INTEGER NOT NULL DEFAULT 0 CHECK (handed_off IN (0, 1)),
          token_usage TEXT,
          duration_ms INTEGER,
          artifact_ids TEXT,
          created_at TEXT NOT NULL,
          completed_at TEXT
        );
        CREATE TABLE messages (
          id TEXT PRIMARY KEY,
          thread_id TEXT NOT NULL REFERENCES threads(id),
          sequence INTEGER NOT NULL CHECK (sequence >= 1),
          author_type TEXT NOT NULL
            CHECK (author_type IN ('human', 'agent', 'system', 'gate_resolution')),
          author_label TEXT NOT NULL,
          agent_profile_id TEXT REFERENCES agent_profiles(id),
          body TEXT NOT NULL,
          root_request_id TEXT,
          hop_count INTEGER NOT NULL DEFAULT 0 CHECK (hop_count >= 0),
          attachments TEXT,
          artifact_ids TEXT,
          created_at TEXT NOT NULL,
          UNIQUE (thread_id, sequence)
        );
        CREATE TABLE turn_events (
          id TEXT PRIMARY KEY,
          turn_id TEXT NOT NULL REFERENCES turns(id),
          parent_id TEXT REFERENCES turn_events(id),
          sequence INTEGER NOT NULL CHECK (sequence >= 0),
          kind TEXT NOT NULL CHECK (
            kind IN ('text_delta', 'tool_call', 'tool_result', 'diff', 'plan_step', 'thinking', 'error')
          ),
          payload TEXT NOT NULL,
          created_at TEXT NOT NULL
        );
        CREATE TABLE decision_gates (
          id TEXT PRIMARY KEY,
          workspace_id TEXT NOT NULL REFERENCES workspaces(id),
          thread_id TEXT NOT NULL REFERENCES threads(id),
          turn_id TEXT REFERENCES turns(id),
          kind TEXT NOT NULL CHECK (kind IN ('permission', 'question')),
          status TEXT NOT NULL DEFAULT 'pending'
            CHECK (status IN ('pending', 'resolved', 'cancelled')),
          title TEXT NOT NULL,
          payload TEXT NOT NULL,
          resolution TEXT,
          resolved_by TEXT CHECK (resolved_by = 'human'),
          created_at TEXT NOT NULL,
          resolved_at TEXT
        );
        CREATE TABLE artifacts (
          id TEXT PRIMARY KEY,
          workspace_id TEXT NOT NULL REFERENCES workspaces(id),
          thread_id TEXT NOT NULL REFERENCES threads(id),
          turn_id TEXT REFERENCES turns(id),
          kind TEXT NOT NULL,
          label TEXT NOT NULL,
          uri TEXT NOT NULL,
          metadata TEXT,
          created_at TEXT NOT NULL
        );
        CREATE TABLE outbox_effects (
          id TEXT PRIMARY KEY,
          lane TEXT NOT NULL CHECK (lane IN ('control', 'acp', 'worktree', 'mcp')),
          kind TEXT NOT NULL,
          payload TEXT NOT NULL,
          status TEXT NOT NULL DEFAULT 'pending'
            CHECK (status IN ('pending', 'dispatched', 'done', 'failed')),
          attempts INTEGER NOT NULL DEFAULT 0 CHECK (attempts >= 0),
          last_error TEXT,
          created_at TEXT NOT NULL,
          dispatched_at TEXT
        );
        PRAGMA user_version = 2;
      `)
      v2.prepare(
        "INSERT INTO workspaces (id, name, root_path, created_at) VALUES (?, ?, ?, ?)",
      ).run("ws_v2", "v2-ws", "/tmp/v2", "2026-01-01T00:00:00.000Z")
      v2.prepare(
        "INSERT INTO agent_profiles (id, workspace_id, name, provider_id, role, permission_policy, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
      ).run(
        "ag_v2",
        "ws_v2",
        "Lead",
        "claude-code",
        "writer",
        "ask",
        "2026-01-01T00:00:00.000Z",
        "2026-01-01T00:00:00.000Z",
      )
      v2.prepare(
        "INSERT INTO channels (id, workspace_id, kind, name, lead_agent_id, max_auto_hops, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)",
      ).run(
        "ch_v2",
        "ws_v2",
        "channel",
        "main",
        "ag_v2",
        5,
        "2026-01-01T00:00:00.000Z",
      )
      v2.prepare(
        "INSERT INTO channel_members (channel_id, agent_id) VALUES (?, ?)",
      ).run("ch_v2", "ag_v2")
      v2.prepare(
        "INSERT INTO threads (id, channel_id, workspace_id, title, created_at) VALUES (?, ?, ?, ?, ?)",
      ).run("th_root", "ch_v2", "ws_v2", "root", "2026-01-01T00:00:00.000Z")
      v2.prepare(
        "INSERT INTO member_sessions (id, thread_id, agent_profile_id, status, last_seen_sequence, stopped_through_sequence, needs_session_reset, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)",
      ).run(
        "ms_v2",
        "th_root",
        "ag_v2",
        "idle",
        0,
        0,
        0,
        "2026-01-01T00:00:00.000Z",
        "2026-01-01T00:00:00.000Z",
      )
      v2.prepare(
        "INSERT INTO turns (id, thread_id, member_session_id, agent_profile_id, trigger_sequence, status, handed_off, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
      ).run(
        "turn_v2",
        "th_root",
        "ms_v2",
        "ag_v2",
        1,
        "completed",
        0,
        "2026-01-01T00:00:00.000Z",
      )
      v2.prepare(
        "INSERT INTO threads (id, channel_id, workspace_id, title, parent_thread_id, fork_from_turn_id, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)",
      ).run(
        "th_fork",
        "ch_v2",
        "ws_v2",
        "fork",
        "th_root",
        "turn_v2",
        "2026-01-01T00:00:01.000Z",
      )
      v2.exec(`
        INSERT INTO agent_templates (
          id, name, provider_id, role, permission_policy, created_at, updated_at
        ) SELECT 'tpl_v2', name, provider_id, 'readonly', 'full_access',
                 created_at, updated_at FROM agent_profiles WHERE id = 'ag_v2';
        UPDATE agent_profiles SET template_id = 'tpl_v2' WHERE id = 'ag_v2';
      `)
      v2.close()

      const store = openStore(dbPath)
      expect(store.db.prepare("PRAGMA user_version").get()).toEqual({
        user_version: 22,
      })
      expect(store.db.prepare("PRAGMA foreign_key_check").all()).toEqual([])
      expect(store.agents.get("tpl_v2")?.permissionPolicy).toBe("readonly")
      expect(store.agents.get("ag_v2")).toMatchObject({
        permissionPolicy: "ask",
      })
      const root = store.threads.get("th_root")
      expect(root?.rootThreadId).toBe("th_root")
      expect(root?.relationshipToParent).toBeUndefined()
      const fork = store.threads.get("th_fork")
      expect(fork?.relationshipToParent).toBe("fork")
      expect(fork?.rootThreadId).toBeUndefined()
      expect(store.delegatedTasks.listActive("ws_v2")).toEqual([])
      expect(store.delegatedQuestions.listByWorkspace("ws_v2")).toEqual([])
      expect(store.contextHandoffs.latestVersion("th_root", "ag_v2")).toBe(0)
      store.db.close()
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it("tracks thread rootThreadId, fork inheritance, and setActiveAgent validation", () => {
    const { store, ws, ag, ag2, ch } = setup()
    const ws2 = store.workspaces.create({
      name: "other",
      rootPath: "/tmp/other",
    })
    const foreignAgent = store.agents.create({
      workspaceId: ws2.id,
      name: "foreign",
      providerId: "codex",
      permissionPolicy: "ask",
    })
    const archivedAgent = store.agents.create({
      workspaceId: ws.id,
      name: "retired",
      providerId: "pi",
      permissionPolicy: "readonly",
    })
    store.agents.archive(archivedAgent.id)

    const root = store.threads.create({
      channelId: ch.id,
      workspaceId: ws.id,
      permissionPolicyCeiling: "readonly",
    })
    expect(root.rootThreadId).toBe(root.id)
    expect(root.relationshipToParent).toBeUndefined()

    const session = store.memberSessions.upsert({
      threadId: root.id,
      agentProfileId: ag.id,
    })
    const turn = store.turns.start({
      threadId: root.id,
      memberSessionId: session.id,
    })
    const fork = store.threads.createFork({
      threadId: root.id,
      forkFromTurnId: turn.id,
      title: "branch",
    })
    expect(fork.relationshipToParent).toBe("fork")
    expect(fork.rootThreadId).toBe(root.id)
    expect(fork.permissionPolicyCeiling).toBe("readonly")

    const implicitFork = store.threads.create({
      channelId: ch.id,
      workspaceId: ws.id,
      parentThreadId: fork.id,
      forkFromTurnId: turn.id,
    })
    expect(implicitFork.relationshipToParent).toBe("fork")
    expect(implicitFork.rootThreadId).toBe(root.id)

    const subagent = store.threads.create({
      channelId: ch.id,
      workspaceId: ws.id,
      parentThreadId: root.id,
      relationshipToParent: "subagent",
      activeAgentProfileId: ag2.id,
    })
    expect(subagent.relationshipToParent).toBe("subagent")
    expect(subagent.rootThreadId).toBe(root.id)
    expect(subagent.activeAgentProfileId).toBe(ag2.id)

    const events: StoreDomainEvent[] = []
    store.events.subscribe((ev) => events.push(ev))

    expect(() =>
      store.threads.setActiveAgent(root.id, foreignAgent.id),
    ).toThrow(/workspace/i)
    expect(() =>
      store.threads.setActiveAgent(root.id, archivedAgent.id),
    ).toThrow(/archived/i)

    const updated = store.threads.setActiveAgent(root.id, ag2.id)
    expect(updated.activeAgentProfileId).toBe(ag2.id)
    expect(store.threads.get(root.id)?.activeAgentProfileId).toBe(ag2.id)
    const threadUpdated = events.find((ev) => ev.type === "thread.updated")
    expect(threadUpdated).toBeDefined()
    expect(
      (
        threadUpdated?.payload as
          | { thread: { id: string; activeAgentProfileId?: string } }
          | undefined
      )?.thread,
    ).toMatchObject({ id: root.id, activeAgentProfileId: ag2.id })

    // bindWorktree and reparentFromWorktree preserve v3 columns.
    const wt = store.worktrees.create({
      workspaceId: ws.id,
      repoPath: "/tmp/demo/repo",
      path: "/tmp/demo/wt-v3",
      branch: "heph/v3",
    })
    const bound = store.threads.bindWorktree(root.id, wt.id)
    expect(bound.activeAgentProfileId).toBe(ag2.id)
    expect(bound.rootThreadId).toBe(root.id)
    expect(bound.permissionPolicyCeiling).toBe("readonly")
    expect(() => store.threads.reparentFromWorktree(wt.id, ws.id)).toThrow(
      /active turn/,
    )
    expect(store.threads.get(root.id)?.worktreeId).toBe(wt.id)
    store.turns.complete({ turnId: turn.id })
    store.threads.reparentFromWorktree(wt.id, ws.id)
    const reparented = store.threads.get(root.id)
    expect(reparented?.worktreeId).toBeUndefined()
    expect(reparented?.activeAgentProfileId).toBe(ag2.id)
    expect(reparented?.rootThreadId).toBe(root.id)
    expect(reparented?.permissionPolicyCeiling).toBe("readonly")
  })

  it("compares original delivery fields after edits, ignoring nested key order", () => {
    const { store, ws, ch } = setup()
    const thread = store.threads.create({
      workspaceId: ws.id,
      channelId: ch.id,
    })
    const request = {
      kind: "queue" as const,
      requestId: "submission",
      body: "original",
      attachments: ["a", "b"],
      executionConfig: {
        model: "engine",
        configOptions: { reasoning: "high" },
      },
    }
    const row = store.deliveries.enqueue(thread.id, request)
    store.deliveries.apply(thread.id, {
      op: "edit",
      id: row.id,
      revision: row.revision,
      body: "edited",
    })
    expect(
      store.deliveries.enqueue(thread.id, {
        ...request,
        executionConfig: {
          configOptions: { reasoning: "high" },
          model: "engine",
        },
      }),
    ).toMatchObject({ id: row.id, body: "edited", revision: 2 })
    expect(() =>
      store.deliveries.enqueue(thread.id, {
        ...request,
        body: "edited",
        attachments: ["b", "a"],
      }),
    ).toThrow(/request_conflict.*attachments, body/)
    expect(store.deliveries.list(thread.id)).toHaveLength(1)
  })

  it("reserves one child and protects a queued writer through worktree provisioning", () => {
    const { store, ws, ch, ag2 } = setup()
    const parent = store.threads.create({
      workspaceId: ws.id,
      channelId: ch.id,
    })
    const reserve = () =>
      store.delegatedTasks.reserve({
        workspaceId: ws.id,
        parentThreadId: parent.id,
        targetAgentProfileId: ag2.id,
        title: "write",
        prompt: "submit",
        isolation: "worktree",
        mode: "async",
        completionWake: "always",
        permissionPolicy: "ask",
        repoPath: ws.rootPath,
        clientRequestId: "same",
      })
    const { task, created } = reserve()
    expect(created).toBe(true)
    expect(reserve()).toEqual({ task, created: false })
    expect(
      store.threads
        .listByChannel(ch.id)
        .filter((thread) => thread.parentThreadId === parent.id),
    ).toHaveLength(1)
    const wt = store.worktrees.create({
      workspaceId: ws.id,
      repoPath: ws.rootPath,
      path: "/tmp/demo/wt",
      branch: "writer",
    })
    store.threads.bindWorktree(parent.id, wt.id)
    expect(() => store.worktrees.remove(wt.id)).toThrow(/active delegated task/)
    store.threads.bindWorktree(task.childThreadId, wt.id)
    expect(() => store.worktrees.remove(wt.id)).toThrow(/active delegated task/)
    store.delegatedTasks.update(task.id, { worktreeId: wt.id })
    expect(() => store.worktrees.remove(wt.id)).toThrow(/active delegated task/)
    expect(store.threads.get(task.childThreadId)?.worktreeId).toBe(wt.id)
    store.delegatedTasks.update(task.id, { status: "cancelled" })
    store.worktrees.remove(wt.id)
    expect(store.threads.get(task.childThreadId)?.worktreeId).toBeUndefined()
  })

  it("manages delegated tasks with clientRequestId idempotency and lifecycle updates", () => {
    const { store, ws, ag, ag2, ch } = setup()
    const parent = store.threads.create({
      channelId: ch.id,
      workspaceId: ws.id,
    })
    const child1 = store.threads.create({
      channelId: ch.id,
      workspaceId: ws.id,
      parentThreadId: parent.id,
      relationshipToParent: "subagent",
    })
    const child2 = store.threads.create({
      channelId: ch.id,
      workspaceId: ws.id,
      parentThreadId: parent.id,
      relationshipToParent: "subagent",
    })
    const wt = store.worktrees.create({
      workspaceId: ws.id,
      repoPath: "/tmp/demo/repo",
      path: "/tmp/demo/wt-task",
      branch: "heph/task",
    })
    const events: StoreDomainEvent[] = []
    store.events.subscribe((ev) => events.push(ev))

    const t1 = store.delegatedTasks.create({
      workspaceId: ws.id,
      parentThreadId: parent.id,
      childThreadId: child1.id,
      targetAgentProfileId: ag2.id,
      title: "Audit store",
      prompt: "Check migration v3",
      isolation: "worktree",
      mode: "async",
      completionWake: "always",
      permissionPolicy: "readonly",
      worktreeId: wt.id,
      clientRequestId: "req-1",
    })
    expect(t1.status).toBe("queued")
    expect(t1.handoffVersion).toBe(1)
    expect(t1.worktreeId).toBe(wt.id)

    // Duplicate (parentThreadId, clientRequestId) returns existing row without extra event.
    const retry = {
      workspaceId: ws.id,
      parentThreadId: parent.id,
      childThreadId: child1.id,
      targetAgentProfileId: ag2.id,
      title: "Audit store",
      prompt: "Check migration v3",
      isolation: "worktree",
      mode: "async",
      completionWake: "always",
      permissionPolicy: "readonly",
      worktreeId: wt.id,
      clientRequestId: "req-1",
    } as const
    expect(() =>
      store.delegatedTasks.create({
        ...retry,
        title: "Audit store retry",
        permissionPolicy: "ask",
      }),
    ).toThrow(/request_conflict.*permissionPolicy, title/)
    const dup = store.delegatedTasks.create(retry)
    expect(dup.id).toBe(t1.id)
    expect(
      events.filter((ev) => ev.type === "delegated_task.created"),
    ).toHaveLength(1)

    const t2 = store.delegatedTasks.create({
      workspaceId: ws.id,
      parentThreadId: parent.id,
      childThreadId: child2.id,
      targetAgentProfileId: ag.id,
      title: "Write tests",
      prompt: "Cover v3 repos",
      isolation: "shared",
      mode: "wait",
      status: "running",
      completionWake: "settled_only",
      permissionPolicy: "accept_edits",
    })

    expect(store.delegatedTasks.getByChildThread(child1.id)?.id).toBe(t1.id)
    expect(
      store.delegatedTasks.getByClientRequestId(parent.id, "req-1")?.id,
    ).toBe(t1.id)
    expect(
      store.delegatedTasks.listByParent(parent.id).map((t) => t.id),
    ).toEqual([t1.id, t2.id])
    expect(store.delegatedTasks.listActive(ws.id).map((t) => t.id)).toEqual([
      t1.id,
      t2.id,
    ])
    expect(store.delegatedTasks.listByWorkspace(ws.id)).toHaveLength(2)

    const completed = store.delegatedTasks.update(t1.id, {
      status: "completed",
      resultSummary: "All checks green",
      handoffVersion: 2,
      worktreeId: null,
    })
    expect(completed.status).toBe("completed")
    expect(completed.resultSummary).toBe("All checks green")
    expect(completed.handoffVersion).toBe(2)
    expect(completed.worktreeId).toBeUndefined()
    expect(completed.completedAt).toBeDefined()
    expect(store.delegatedTasks.listActive(ws.id).map((t) => t.id)).toEqual([
      t2.id,
    ])
    expect(
      events.filter((ev) => ev.type === "delegated_task.updated"),
    ).toHaveLength(1)
  })

  it("handles delegated question raise/answer/cancel while keeping decision gates human-only", () => {
    const { store, ws, ag2, ch } = setup()
    const parent = store.threads.create({
      channelId: ch.id,
      workspaceId: ws.id,
    })
    const child = store.threads.create({
      channelId: ch.id,
      workspaceId: ws.id,
      parentThreadId: parent.id,
      relationshipToParent: "subagent",
    })
    const task = store.delegatedTasks.create({
      workspaceId: ws.id,
      parentThreadId: parent.id,
      childThreadId: child.id,
      targetAgentProfileId: ag2.id,
      title: "Clarify schema",
      prompt: "Ask if unsure",
      isolation: "shared",
      mode: "async",
      completionWake: "always",
      permissionPolicy: "ask",
    })
    const events: StoreDomainEvent[] = []
    store.events.subscribe((ev) => events.push(ev))

    const q1 = store.delegatedQuestions.raise({
      workspaceId: ws.id,
      taskId: task.id,
      parentThreadId: parent.id,
      childThreadId: child.id,
      question: "Use partial index?",
      options: ["Yes", { label: "No", description: "Full unique" }],
      context: { table: "delegated_tasks" },
    })
    const q2 = store.delegatedQuestions.raise({
      workspaceId: ws.id,
      taskId: task.id,
      parentThreadId: parent.id,
      childThreadId: child.id,
      question: "Need human confirmation?",
    })
    const q3 = store.delegatedQuestions.raise({
      workspaceId: ws.id,
      taskId: task.id,
      parentThreadId: parent.id,
      childThreadId: child.id,
      question: "Cancel me",
    })
    expect(
      store.delegatedQuestions.listPendingByParent(parent.id).map((q) => q.id),
    ).toEqual([q1.id, q2.id, q3.id])
    expect(
      store.delegatedQuestions.listPendingByChild(child.id).map((q) => q.id),
    ).toEqual([q1.id, q2.id, q3.id])

    const a1 = store.delegatedQuestions.answer(q1.id, "Yes", "lead_agent")
    expect(a1.status).toBe("answered")
    expect(a1.answeredBy).toBe("lead_agent")
    expect(a1.answeredAt).toBeDefined()

    const a2 = store.delegatedQuestions.answer(q2.id, "Confirmed", "human")
    expect(a2.status).toBe("answered")
    expect(a2.answeredBy).toBe("human")
    expect(() =>
      store.delegatedQuestions.answer(q3.id, "   ", "human"),
    ).toThrow()

    expect(store.delegatedQuestions.cancel(q3.id)).toBe(true)
    expect(store.delegatedQuestions.cancel(q3.id)).toBe(false)
    expect(store.delegatedQuestions.cancel(q1.id)).toBe(false)
    expect(store.delegatedQuestions.get(q3.id)?.status).toBe("cancelled")
    expect(store.delegatedQuestions.listPendingByParent(parent.id)).toEqual([])
    expect(store.delegatedQuestions.listByWorkspace(ws.id)).toHaveLength(3)
    expect(
      store.delegatedQuestions.listByWorkspace(ws.id, "answered"),
    ).toHaveLength(2)

    expect(events.map((ev) => ev.type)).toEqual([
      "delegated_question.raised",
      "delegated_question.raised",
      "delegated_question.raised",
      "delegated_question.answered",
      "delegated_question.answered",
      "delegated_question.cancelled",
    ])

    // DecisionGate invariant remains strictly human-only.
    const gate = store.gates.raise({
      workspaceId: ws.id,
      threadId: child.id,
      kind: "permission",
      title: "Delete file?",
      payload: {},
    })
    expect(() =>
      store.gates.resolve(gate.id, { ok: true }, "lead_agent"),
    ).toThrow(/human/i)
  })

  it("supersedes only pending switches for the same thread and target", () => {
    const { store, ws, ag, ag2, ch } = setup()
    const thread = store.threads.create({
      workspaceId: ws.id,
      channelId: ch.id,
    })
    const input = {
      workspaceId: ws.id,
      threadId: thread.id,
      targetAgentProfileId: ag.id,
      strategy: "full_summary" as const,
      coveredFromSeq: 0,
      coveredToSeq: 1,
      renderedText: "summary",
    }
    const repo = store.contextHandoffs
    const old = repo.record(input)
    const other = repo.record({ ...input, targetAgentProfileId: ag2.id })
    const fork = repo.record({ ...input, strategy: "fork_delta" })
    repo.record({ ...input, deliveryStatus: "inline" })
    expect(repo.listPendingForTarget(thread.id, ag.id)).toEqual([old, fork])
    const updates: StoreDomainEvent[] = []
    store.events.subscribe((event) => {
      if (event.type === "context_handoff.updated") updates.push(event)
    })
    const next = repo.record({ ...input, strategy: "provider_switch_delta" })
    expect(repo.markDelivered(old.id)).toMatchObject({
      deliveryStatus: "superseded",
      supersededById: next.id,
    })
    expect(updates).toMatchObject([
      {
        payload: { contextHandoff: { id: old.id, supersededById: next.id } },
      },
    ])
    expect(repo.listPendingForTarget(thread.id, ag.id)).toEqual([fork, next])
    expect(repo.listPendingForTarget(thread.id, ag2.id)).toEqual([other])
    expect(repo.listByThread(thread.id)).toHaveLength(5)
  })

  it("auto-increments context handoff versions per (thread, agent) and records delivery once", () => {
    const { store, ws, ag, ag2, ch } = setup()
    const thread = store.threads.create({
      channelId: ch.id,
      workspaceId: ws.id,
    })
    const events: StoreDomainEvent[] = []
    store.events.subscribe((ev) => events.push(ev))

    expect(store.contextHandoffs.latestVersion(thread.id, ag.id)).toBe(0)
    const h1 = store.contextHandoffs.record({
      workspaceId: ws.id,
      threadId: thread.id,
      targetAgentProfileId: ag.id,
      strategy: "delegation_bundle",
      coveredFromSeq: 0,
      coveredToSeq: 3,
      omittedMessageIds: ["m_2"],
      renderedText: "v1 bundle",
    })
    const h2 = store.contextHandoffs.record({
      workspaceId: ws.id,
      threadId: thread.id,
      targetAgentProfileId: ag.id,
      strategy: "provider_switch_delta",
      coveredFromSeq: 4,
      coveredToSeq: 6,
      renderedText: "v2 delta",
      baseAcpSessionId: "original",
    })
    const otherAgent = store.contextHandoffs.record({
      workspaceId: ws.id,
      threadId: thread.id,
      targetAgentProfileId: ag2.id,
      strategy: "fork_delta",
      coveredFromSeq: 0,
      coveredToSeq: 2,
      renderedText: "ag2 v1",
    })

    expect(h1.version).toBe(1)
    expect(h1.deliveryStatus).toBe("pending")
    expect(h2.version).toBe(2)
    expect(otherAgent.version).toBe(1)
    expect(store.contextHandoffs.latestVersion(thread.id, ag.id)).toBe(2)
    expect(store.contextHandoffs.latestVersion(thread.id, ag2.id)).toBe(1)
    expect(
      store.contextHandoffs
        .listByThreadAgent(thread.id, ag.id)
        .map((h) => h.version),
    ).toEqual([1, 2])

    const delivered = store.contextHandoffs.markDelivered(
      h2.id,
      "acp_sess_42",
      "turn1",
    )
    expect(delivered.deliveryStatus).toBe("delivered")
    expect(store.contextHandoffs.markDelivered(h2.id, "retry")).toEqual(
      delivered,
    )
    expect(
      events.filter((ev) => ev.type === "context_handoff.updated"),
    ).toMatchObject([{ payload: { contextHandoff: delivered } }])
    expect(delivered.targetAcpSessionId).toBe("acp_sess_42")
    expect(
      store.contextHandoffs.listByThreadAgent(thread.id, ag.id)[1],
    ).toMatchObject({
      id: h2.id,
      deliveryStatus: "delivered",
      deliveredTurnId: "turn1",
      baseAcpSessionId: "original",
      targetAcpSessionId: "acp_sess_42",
    })
    expect(
      events.filter((ev) => ev.type === "context_handoff.recorded"),
    ).toHaveLength(3)
  })
})

describe("lifecycle projections", () => {
  it.each(["thread", "workspace"])(
    "deletes a populated %s atomically",
    (scope) => {
      const { store, ws, ch, ag } = setup()
      const other = store.workspaces.create({
        name: "other",
        rootPath: "/tmp/other",
      })
      const base = { workspaceId: ws.id, channelId: ch.id }
      const root = store.threads.create(base)
      const fork = store.threads.create({
        ...base,
        parentThreadId: root.id,
        relationshipToParent: "fork",
      })
      const wt = store.worktrees.create({
        workspaceId: ws.id,
        repoPath: ws.rootPath,
        path: "/tmp/demo-task",
        branch: "task",
      })
      const task = store.threads.create({
        ...base,
        parentThreadId: fork.id,
        relationshipToParent: "subagent",
        worktreeId: wt.id,
      })
      store.delegatedTasks.create({
        workspaceId: ws.id,
        parentThreadId: fork.id,
        childThreadId: task.id,
        targetAgentProfileId: ag.id,
        title: "test",
        prompt: "test",
        isolation: "worktree",
        mode: "async",
        completionWake: "always",
        permissionPolicy: "ask",
        worktreeId: wt.id,
        clientRequestId: "task-1",
      })
      const session = store.memberSessions.upsert({
        threadId: task.id,
        agentProfileId: ag.id,
        status: "idle",
      })
      const turn = store.turns.start({
        threadId: task.id,
        memberSessionId: session.id,
      })
      store.turnEvents.append({
        turnId: turn.id,
        kind: "thinking",
        payload: {},
      })
      store.messages.append({
        threadId: task.id,
        authorType: "human",
        authorLabel: "you",
        body: "test",
      })
      store.gates.raise({
        workspaceId: ws.id,
        threadId: task.id,
        kind: "permission",
        title: "test",
        payload: {},
      })
      const events: StoreDomainEvent[] = []
      store.events.subscribe((ev) => events.push(ev))
      if (scope === "thread") {
        expect(() => store.threads.delete(root.id)).toThrow(
          "Cannot delete the main root thread",
        )
        expect(events).toEqual([])
        expect(store.threads.delete(fork.id)).toEqual({
          deletedThreadId: fork.id,
          deletedChildThreadIds: [task.id],
          worktreeIds: [wt.id],
        })
        expect(store.threads.get(root.id)).toBeDefined()
        for (const threadId of [fork.id, task.id]) {
          expect(events).toContainEqual(
            expect.objectContaining({
              type: "thread.deleted",
              payload: { threadId, channelId: ch.id },
            }),
          )
        }
        expect(() => store.threads.delete(fork.id)).toThrow()
      } else {
        expect(store.workspaces.delete(ws.id)).toEqual({
          deletedWorkspaceId: ws.id,
        })
        expect(events).toContainEqual(
          expect.objectContaining({
            type: "workspace.deleted",
            payload: { workspaceId: ws.id },
          }),
        )
        expect(store.workspaces.get(ws.id)).toBeUndefined()
        expect(() => store.workspaces.delete(ws.id)).toThrow()
        for (const table of [
          "channels",
          "threads",
          "channel_members",
          "agent_profiles",
          "worktrees",
        ]) {
          expect(store.db.prepare(`SELECT * FROM ${table}`).all()).toEqual([])
        }
      }
      expect(store.workspaces.get(other.id)).toBeDefined()
      expect(store.threads.get(fork.id)).toBeUndefined()
      expect(store.threads.get(task.id)).toBeUndefined()
      for (const table of [
        "delegated_tasks",
        "member_sessions",
        "turns",
        "turn_events",
        "messages",
        "decision_gates",
      ]) {
        expect(store.db.prepare(`SELECT * FROM ${table}`).all()).toEqual([])
      }
      expect(store.db.prepare("PRAGMA foreign_key_check").all()).toEqual([])
    },
  )

  it("restores the channel lead and clears DM selection on archive while retaining subagent history", () => {
    const { store, ws, ch, ag, ag2 } = setup()
    store.channels.addMember(ch.id, ag2.id)
    const dm = store.channels.create({
      workspaceId: ws.id,
      kind: "dm",
      name: "private",
      leadAgentId: ag2.id,
      memberAgentIds: [ag2.id],
    })
    const base = {
      workspaceId: ws.id,
      channelId: ch.id,
      activeAgentProfileId: ag2.id,
    }
    const root = store.threads.create(base)
    const child = store.threads.create({
      ...base,
      parentThreadId: root.id,
      relationshipToParent: "subagent",
    })
    const direct = store.threads.create({ ...base, channelId: dm.id })
    const events: StoreDomainEvent[] = []
    store.events.subscribe((ev) => events.push(ev))
    store.agents.archive(ag2.id)
    expect(store.threads.get(root.id)?.activeAgentProfileId).toBe(ag.id)
    expect(store.threads.get(direct.id)?.activeAgentProfileId).toBeUndefined()
    expect(store.threads.get(child.id)?.activeAgentProfileId).toBe(ag2.id)
    for (const id of [root.id, direct.id]) {
      expect(events).toContainEqual(
        expect.objectContaining({
          type: "thread.updated",
          payload: { thread: store.threads.get(id) },
        }),
      )
    }
  })
})

it("promotes a DM in place, renames it and deletes only its threads", () => {
  const { store, ws, ag, ag2, ch } = setup()
  const workspaceId = ws.id
  const { id: channelId } = store.channels.create({
    workspaceId,
    kind: "dm",
    name: "solo",
    leadAgentId: ag.id,
    memberAgentIds: [ag.id],
  })
  const root = store.threads.create({ workspaceId, channelId })
  const child = store.threads.create({
    workspaceId,
    channelId,
    parentThreadId: root.id,
  })
  const keep = store.threads.create({ workspaceId, channelId: ch.id })
  const events: StoreDomainEvent[] = []
  store.events.subscribe((event) => events.push(event))
  store.channels.addMember(channelId, ag2.id)
  expect(store.channels.get(channelId)).toMatchObject({
    kind: "channel",
    leadAgentId: ag.id,
    memberAgentIds: expect.arrayContaining([ag.id, ag2.id]),
  })
  expect(() => store.channels.rename(channelId, "  ")).toThrow()
  store.channels.rename(channelId, " team ")
  expect(store.channels.get(channelId)?.name).toBe("team")
  expect(events.at(-1)).toMatchObject({
    type: "channel.updated",
    payload: { channel: { name: "team" } },
  })
  store.channels.delete(channelId)
  expect(events.at(-1)).toMatchObject({
    type: "channel.deleted",
    payload: { channelId, workspaceId },
  })
  expect(store.channels.get(channelId)).toBeUndefined()
  expect(store.threads.get(root.id)).toBeUndefined()
  expect(store.threads.get(child.id)).toBeUndefined()
  expect(store.threads.get(keep.id)).toBeDefined()
  expect(() => store.channels.delete(channelId)).toThrow()
  expect(() => store.channels.rename(channelId, "missing")).toThrow()
})

describe("message search", () => {
  function fixture() {
    const { store, ws, ch } = setup()
    const thread = store.threads.create({
      channelId: ch.id,
      workspaceId: ws.id,
      title: "Release",
    })
    const append = (body: string) =>
      store.messages.append({
        threadId: thread.id,
        authorType: "human",
        authorLabel: "you",
        body,
      })
    return { store, ws, ch, thread, append }
  }

  it("returns jump metadata and bounded context for mixed-language matches", () => {
    const { store, ws, ch, thread, append } = fixture()
    const message = append(
      `${"a".repeat(200)}  中文\n  Hello  ${"b".repeat(200)}`,
    )
    const hits = store.messages.search({ query: "  HELLO " })
    expect(hits).toEqual([
      {
        messageId: message.id,
        channelId: ch.id,
        threadId: thread.id,
        workspaceId: ws.id,
        sequence: 1,
        authorLabel: "you",
        channelTitle: "core",
        threadTitle: "Release",
        snippet: expect.stringContaining("中文 Hello"),
        createdAt: message.createdAt,
      },
    ])
    expect(hits[0].snippet.length).toBeLessThanOrEqual(160)
    expect(store.messages.search({ query: "中文" })).toMatchObject([
      { messageId: message.id, snippet: expect.stringContaining("中文") },
    ])
  })

  it("searches channel and thread titles within a workspace, newest first", () => {
    const { store, ws, append } = fixture()
    for (let i = 0; i < 101; i++) append(`turn ${i}`)
    expect(
      store.messages
        .search({ query: "CORE", workspaceId: ws.id, limit: 2 })
        .map((hit) => hit.snippet),
    ).toEqual(["turn 100", "turn 99"])
    expect(
      store.messages.search({ query: "release", workspaceId: "other" }),
    ).toEqual([])
    expect(store.messages.search({ query: "release" })).toHaveLength(30)
    expect(store.messages.search({ query: "release", limit: 0 })).toHaveLength(
      1,
    )
    expect(
      store.messages.search({ query: "release", limit: 101 }),
    ).toHaveLength(100)
  })

  it("treats LIKE metacharacters literally and skips blank queries", () => {
    const { store, append } = fixture()
    append("unrelated")
    for (const query of ["%", "_", "\\"]) {
      const message = append(`literal ${query}`)
      expect(
        store.messages.search({ query }).map((hit) => hit.messageId),
      ).toEqual([message.id])
    }
    expect(store.messages.search({ query: " \t " })).toEqual([])
  })
})

it("validates and pages structured notices with committed event sequences", () => {
  const { store, ws, ch } = setup()
  const threadId = store.threads.create({
    workspaceId: ws.id,
    channelId: ch.id,
  }).id
  const input = {
    threadId,
    authorType: "system" as const,
    authorLabel: "System",
    body: "fallback",
  }
  const notice = {
    kind: "context_handoff" as const,
    toVersion: 2,
    preview: "summary",
  }
  const events: StoreDomainEvent[] = []
  store.events.subscribe((event) => events.push(event))
  const first = store.messages.append({ ...input, notice })
  expect(store.messages.get(first.id)?.notice).toEqual(notice)
  expect(events[0]).toMatchObject({
    type: "message.appended",
    payload: { message: { notice } },
  })
  expect(() =>
    store.messages.append({ ...input, notice: { ...notice, toVersion: -1 } }),
  ).toThrow()
  const last = store.messages.append(input)
  expect(store.messages.listPageByThread(threadId, { limit: 1 })).toEqual({
    messages: [first],
    hasMore: true,
  })
  expect(
    store.messages.listPageByThread(threadId, {
      afterSequence: first.sequence,
      limit: 1,
    }),
  ).toEqual({ messages: [last], hasMore: false })
  expect(() =>
    store.orchestrator.transaction(() => {
      store.messages.append(input)
      throw Error("rollback")
    }),
  ).toThrow("rollback")
  expect(
    store.db.prepare("SELECT MAX(seq) AS seq FROM domain_events").get()?.seq,
  ).toBe(events.at(-1)?.seq)
  store.db.close()
})

describe("usage.aggregate", () => {
  it("preserves reported totals and cache counters, grouping by model and UTC day", () => {
    const { store, ws, ag, ch } = setup()
    const thread = store.threads.create({
      workspaceId: ws.id,
      channelId: ch.id,
    })
    const session = store.memberSessions.upsert({
      threadId: thread.id,
      agentProfileId: ag.id,
    })
    const metadata = {
      inputTokens: 10,
      outputTokens: 3,
      totalTokens: 17,
      cacheReadTokens: 5,
      cacheWriteTokens: 4,
      modelId: "alpha",
    }
    const dates = ["2026-01-01T23:59:59.000Z", "2026-01-02T00:00:00.000Z"]
    for (const [index, createdAt] of dates.entries()) {
      const turn = store.turns.start({
        threadId: thread.id,
        memberSessionId: session.id,
      })
      const tokenUsage =
        index === 0 ? metadata : { inputTokens: 4, outputTokens: 1 }
      expect(
        store.turns.complete({ turnId: turn.id, tokenUsage, durationMs: 42 })
          .tokenUsage,
      ).toEqual(tokenUsage)
      store.db
        .prepare("UPDATE turns SET created_at = ? WHERE id = ?")
        .run(createdAt, turn.id)
    }
    const counts = {
      inputTokens: 14,
      outputTokens: 4,
      cacheReadTokens: 5,
      cacheWriteTokens: 4,
      totalTokens: 22,
      turnCount: 2,
    }
    const result = store.usage.aggregate({})
    expect(result.totals).toEqual({
      ...counts,
      totalTokens: 22,
      durationMs: 84,
    })
    expect(result.byDay).toMatchObject([
      { date: "2026-01-01", inputTokens: 10, cacheReadTokens: 5 },
      { date: "2026-01-02", inputTokens: 4, cacheReadTokens: 0 },
    ])
    expect(result.byWorkspace).toEqual([
      { ...counts, workspaceId: ws.id, workspaceName: ws.name },
    ])
    expect(result.byAgent).toEqual([{ ...counts, providerId: ag.providerId }])
    expect(result.byModel).toMatchObject([
      { modelId: "alpha", totalTokens: 17 },
      { modelId: "unknown", totalTokens: 5 },
    ])
    expect(result.topThreads).toEqual([
      {
        threadId: thread.id,
        channelId: ch.id,
        workspaceId: ws.id,
        workspaceName: ws.name,
        title: ch.name,
        lastActivityAt: dates[1],
        turnCount: 2,
        inputTokens: 14,
        outputTokens: 4,
        totalTokens: 22,
      },
    ])
    expect(
      store.usage.aggregate({
        workspaceId: ws.id,
        sinceIso: "2026-01-02T01:00:00+01:00",
      }).totals,
    ).toMatchObject({ turnCount: 1, totalTokens: 5 })
    const extended = store.usage.aggregate({
      workspaceId: ws.id,
      sinceIso: "2026-01-02T00:00:00Z",
      dailySinceIso: "2026-01-01T00:00:00Z",
    })
    expect(extended).toEqual({
      ...store.usage.aggregate({
        workspaceId: ws.id,
        sinceIso: "2026-01-02T00:00:00Z",
      }),
      byDay: result.byDay,
    })
    expect(store.usage.aggregate({ workspaceId: "other" })).toEqual({
      totals: {
        inputTokens: 0,
        outputTokens: 0,
        totalTokens: 0,
        cacheReadTokens: 0,
        cacheWriteTokens: 0,
        turnCount: 0,
        durationMs: 0,
      },
      byDay: [],
      byWorkspace: [],
      byAgent: [],
      byModel: [],
      costBuckets: [],
      topThreads: [],
    })
    store.db.close()
  })

  it("combines Antigravity profiles across projects while retaining reported models for pricing", () => {
    const { store, ws } = setup()
    const other = store.workspaces.create({
      name: "other",
      rootPath: "/tmp/other",
    })
    const providerId = "antigravity"
    const counters = {
      inputTokens: 1,
      outputTokens: 2,
      cacheReadTokens: 3,
      cacheWriteTokens: 4,
    }
    for (const workspaceId of [ws.id, other.id]) {
      const agent = store.agents.create({
        workspaceId,
        name: "Gravity",
        providerId,
      })
      const channel = store.channels.create({
        workspaceId,
        kind: "channel",
        name: "gravity",
        leadAgentId: agent.id,
        memberAgentIds: [agent.id],
      })
      const thread = store.threads.create({
        workspaceId,
        channelId: channel.id,
      })
      const session = store.memberSessions.upsert({
        threadId: thread.id,
        agentProfileId: agent.id,
      })
      for (const modelId of workspaceId === ws.id
        ? [" gemini-2.5-pro ", "gemini-2.5-pro", "gemini-2.5-pro-thinking"]
        : ["gemini-2.5-pro"]) {
        const turn = store.turns.start({
          threadId: thread.id,
          memberSessionId: session.id,
        })
        store.turns.complete({
          turnId: turn.id,
          tokenUsage: { ...counters, modelId },
        })
      }
    }
    const result = store.usage.aggregate()
    expect(result.byAgent).toEqual([
      {
        providerId,
        inputTokens: 4,
        outputTokens: 8,
        cacheReadTokens: 12,
        cacheWriteTokens: 16,
        totalTokens: 40,
        turnCount: 4,
      },
    ])
    expect(result.byModel).toMatchObject([
      { modelId: "gemini-2.5-pro", totalTokens: 30 },
      { modelId: "gemini-2.5-pro-thinking", totalTokens: 10 },
    ])
    expect(result.byWorkspace.map((row) => row.totalTokens)).toEqual([30, 10])
    const bucket = {
      ...counters,
      providerId,
      modelId: "gemini-2.5-pro",
      turnCount: 1,
      totalTokens: 10,
    }
    expect(result.costBuckets).toHaveLength(3)
    expect(result.costBuckets).toEqual(
      expect.arrayContaining([
        {
          ...bucket,
          workspaceId: ws.id,
          turnCount: 2,
          totalTokens: 20,
          inputTokens: 2,
          outputTokens: 4,
          cacheReadTokens: 6,
          cacheWriteTokens: 8,
        },
        { ...bucket, workspaceId: ws.id, modelId: "gemini-2.5-pro-thinking" },
        { ...bucket, workspaceId: other.id },
      ]),
    )
    store.db.close()
  })

  it("counts activity despite invalid metadata and ranks only the 20 busiest threads", () => {
    const { store, ws, ag, ch } = setup()
    const invalid = [
      null,
      "{",
      "null",
      '{"inputTokens":"7","outputTokens":-1,"modelId":42}',
    ]
    for (let i = 0; i < 25; i++) {
      const thread = store.threads.create({
        workspaceId: ws.id,
        channelId: ch.id,
        title: String(i),
      })
      const session = store.memberSessions.upsert({
        threadId: thread.id,
        agentProfileId: ag.id,
      })
      const turn = store.turns.start({
        threadId: thread.id,
        memberSessionId: session.id,
      })
      store.db
        .prepare("UPDATE turns SET token_usage = ? WHERE id = ?")
        .run(
          i < invalid.length
            ? invalid[i]
            : JSON.stringify({ inputTokens: i, outputTokens: 0 }),
          turn.id,
        )
    }
    const result = store.usage.aggregate({})
    expect(result.totals).toMatchObject({
      turnCount: 25,
      totalTokens: 294,
      durationMs: 0,
    })
    expect(result.topThreads.map((row) => row.title)).toEqual(
      Array.from({ length: 20 }, (_, i) => String(24 - i)),
    )
    store.db.close()
  })
})

describe("v7 automation persistence", () => {
  function fixture() {
    const { store, ws, ag, ch } = setup()
    const common = {
      workspaceId: ws.id,
      agentProfileId: ag.id,
      prompt: "review",
      isolation: "worktree",
    } as const
    const input = {
      ...common,
      name: "nightly",
      enabled: true,
      scheduleKind: "cron",
      cronExpr: "0 0 * * *",
      timezone: "UTC",
      precheckCmd: "test -f README.md",
    } as const
    const automation = store.automations.create(input)
    const run = {
      automationId: automation.id,
      workspaceId: ws.id,
      status: "queued",
      trigger: "schedule",
    } as const
    const todo = {
      ...common,
      title: "check docs",
      priority: "high",
      status: "backlog",
      sourceRef: "issue/1",
    } as const
    return { store, ws, ch, input, automation, run, todo }
  }

  it("invalidates changed parent resources only after commit, including FK updates", () => {
    const { store, ws, ch, todo, run, automation } = fixture()
    store.threads.create({ workspaceId: ws.id, channelId: ch.id })
    const thread = store.threads.create({
      workspaceId: ws.id,
      channelId: ch.id,
    })
    const events: StoreDomainEvent[] = []
    store.events.subscribe((event) => events.push(event))
    const task = store.todos.create({ ...todo, sourceThreadId: thread.id })
    const changed = (type: string, entityId: string) =>
      expect.objectContaining({
        type,
        workspaceId: ws.id,
        payload: { entityId },
      })
    const taskChanged = changed("work_todo.changed", task.id)
    const automationChanged = changed("automation.changed", automation.id)
    expect(events.splice(0)).toEqual([taskChanged])
    const addNote = () =>
      store.todos.addNote({
        todoId: task.id,
        authorKind: "human",
        authorLabel: "Me",
        body: "review",
      })
    expect(() =>
      store.orchestrator.transaction(() => {
        addNote()
        store.automations.delete(automation.id)
        throw new Error("rollback")
      }),
    ).toThrow("rollback")
    expect(events).toEqual([])
    expect(store.todos.listNotes(task.id)).toEqual([])
    const execution = store.automationRuns.create(run)
    expect(events.splice(0)).toEqual([automationChanged])
    store.orchestrator.transaction(() => {
      store.automationRuns.update(execution.id, { status: "running" })
      store.automations.update(automation.id, { enabled: false })
      expect(events).toEqual([])
    })
    expect(events.splice(0)).toEqual([automationChanged])
    addNote()
    store.todos.update(task.id, { title: "updated" })
    expect(events.splice(0)).toEqual([taskChanged, taskChanged])
    store.threads.delete(thread.id)
    expect(events.splice(0)).toContainEqual(taskChanged)
    store.todos.delete(task.id)
    store.automations.delete(automation.id)
    expect(events).toEqual([taskChanged, automationChanged])
    store.db.close()
  })

  const downgrade = `
${downgradeToV21}
CREATE TABLE agent_templates AS SELECT * FROM agent_profiles WHERE 0;
ALTER TABLE worktrees DROP COLUMN checkout_identity;
DROP TABLE message_deliveries;
ALTER TABLE delegated_tasks DROP COLUMN detached_at;
ALTER TABLE channels DROP COLUMN origin_json;
ALTER TABLE channels DROP COLUMN pinned_at;
ALTER TABLE channels DROP COLUMN archived_at;
ALTER TABLE channels DROP COLUMN last_read_seq;
ALTER TABLE threads DROP COLUMN origin_json;
ALTER TABLE threads DROP COLUMN pinned_at;
ALTER TABLE threads DROP COLUMN archived_at;
ALTER TABLE threads DROP COLUMN last_read_seq;

    ALTER TABLE automations DROP COLUMN model;
    ALTER TABLE automations DROP COLUMN config_options_json;
    ALTER TABLE automation_runs DROP COLUMN model;
    ALTER TABLE messages DROP COLUMN delegation_targets_json;
    ALTER TABLE messages DROP COLUMN execution_config_json;
    DROP TABLE memory_entries;
    DROP TABLE bot_suggestions;
    DROP TABLE bot_check_ins;
    DROP INDEX idx_delegated_tasks_target_workspace;
    ALTER TABLE delegated_tasks DROP COLUMN target_workspace_id;
    DROP INDEX idx_workspaces_bot_agent;
    ALTER TABLE workspaces DROP COLUMN bot_agent_id;
    ALTER TABLE workspaces DROP COLUMN kind;
    ALTER TABLE agent_profiles DROP COLUMN pinned_at;
    ALTER TABLE agent_profiles DROP COLUMN bot_config_json;
    DROP TRIGGER late_turn_event;
    DROP INDEX idx_turn_compaction;
    ALTER TABLE turns DROP COLUMN compaction_cursor;
    DROP INDEX idx_outbox_retention;
    ALTER TABLE outbox_effects DROP COLUMN settled_at;
    ALTER TABLE member_sessions DROP COLUMN context_usage;
    PRAGMA user_version = 10;
  `

  it("folds duplicate templates into distinct global profiles without disturbing workspace references", () => {
    const { store, ws, ch } = fixture()
    store.db.exec(downgrade)
    for (const id of ["one", "two"])
      store
        .sql(
          "INSERT INTO agent_templates (id,name,provider_id,permission_policy,created_at,updated_at) VALUES (?, 'Shared','codex','ask','2026','2026')",
        )
        .run(id)
    runMigrations(store.db)
    expect(store.agents.listByWorkspace().map((a) => a.name)).toEqual([
      "Shared",
      "Shared (2)",
    ])
    expect(store.channels.get(ch.id)?.workspaceId).toBe(ws.id)
    expect(store.db.prepare("PRAGMA foreign_key_check").all()).toEqual([])
  })
  it("migrates v10 schedules and snapshots model independently of later edits", () => {
    const { store, automation, input, run } = fixture()
    store.db.exec(downgrade)
    runMigrations(store.db)
    expect(store.automations.get(automation.id)).toEqual(automation)
    const configOptions = { effort: "low" }
    const item = store.automations.create({
      ...input,
      model: "  small ",
      configOptions,
    })
    expect(store.automations.get(item.id)).toMatchObject({
      model: "small",
      configOptions,
    })
    const history = store.automationRuns.create({
      ...run,
      automationId: item.id,
      model: item.model,
    })
    store.automations.update(item.id, { configOptions: { thinking: "high" } })
    expect(store.automations.get(item.id)?.configOptions).toEqual({
      thinking: "high",
    })
    store.automations.update(item.id, { model: null, configOptions: null })
    expect(store.automations.get(item.id)).not.toHaveProperty("model")
    expect(store.automations.get(item.id)).not.toHaveProperty("configOptions")
    expect(store.automationRuns.get(history.id)?.model).toBe("small")
    for (const key of [
      "mode",
      "permissionPolicy",
      "sandbox",
      "approval",
      "env",
      "args",
    ])
      expect(() =>
        store.automations.update(item.id, {
          configOptions: { [key]: "full_access" },
        }),
      ).toThrow()
    expect(() => store.automations.update(item.id, { model: " " })).toThrow()
    expect(() =>
      store.automations.update(item.id, {
        action: "enqueue_todo",
        model: "small",
      }),
    ).toThrow(/enqueue_todo/)
  })

  it("claims only an enabled due occurrence, once, with atomic rollback", () => {
    const {
      store,
      automation: { id, agentProfileId },
    } = fixture()
    const due = "2000-01-01T00:00:00.000Z"
    const next = "2100-01-01T00:00:00.000Z"
    const claim = () => store.automationRuns.claimScheduledRun(id, due, next)
    store.automations.update(id, { nextRunAt: due, enabled: false })
    expect(claim().run).toBeNull()
    store.automations.update(id, { nextRunAt: next, enabled: true })
    expect(claim().run).toBeNull()
    expect(
      store.automationRuns.claimScheduledRun(
        id,
        next,
        "2101-01-01T00:00:00.000Z",
      ).run,
    ).toBeNull()
    store.automations.update(id, { nextRunAt: due })
    store.db.exec(`
      CREATE TRIGGER reject_schedule BEFORE UPDATE ON automations
      BEGIN SELECT RAISE(ABORT, 'injected schedule failure'); END;
    `)
    expect(claim).toThrow("injected schedule failure")
    expect(store.automationRuns.listActive()).toEqual([])
    expect(store.automations.get(id)?.nextRunAt).toBe(due)
    store.db.exec("DROP TRIGGER reject_schedule")

    const result = claim()
    expect(result.automation?.nextRunAt).toBe(next)
    expect(result.run).toMatchObject({
      automationId: id,
      scheduledFor: due,
      trigger: "schedule",
      status: "queued",
      executionPhase: "provisioning",
      executionAgentId: agentProfileId,
      executionAttemptId: expect.any(String),
    })
    expect(claim().run).toBeNull()
    store.automations.update(id, { nextRunAt: due })
    expect(claim().run).toBeNull()
    expect(store.automationRuns.listByAutomation(id)).toEqual([result.run])
    expect(store.automations.get(id)?.nextRunAt).toBe(next)
    store.close()
  })

  it("round trips schedules, clears optional fields and cascades run history", () => {
    const { store, ws, ch, automation, run } = fixture()
    expect(store.automations.list()).toEqual([automation])
    expect(store.automations.list("other")).toEqual([])
    const edited = store.automations.update(automation.id, {
      enabled: false,
      precheckCmd: null,
    })
    expect(edited.enabled).toBe(false)
    expect(edited.precheckCmd).toBeUndefined()
    expect(store.automations.get(automation.id)).toEqual(edited)
    const thread = store.threads.create({
      workspaceId: ws.id,
      channelId: ch.id,
    })
    const queued = store.automationRuns.create(run)
    expect(store.automationRuns.listActive()).toEqual([queued])
    const running = store.automationRuns.update(queued.id, {
      status: "running",
      channelId: ch.id,
      threadId: thread.id,
    })
    expect(store.automationRuns.findRunningByThread(thread.id)).toEqual(running)
    const paused = store.automationRuns.update(running.id, {
      status: "queued",
      executionPhase: "dispatching",
    })
    expect(store.automationRuns.findRunningByThread(thread.id)).toEqual(paused)
    const finished = store.automationRuns.update(queued.id, {
      status: "failed",
      error: "aborted",
      finishedAt: new Date().toISOString(),
    })
    expect(store.automationRuns.findRunningByThread(thread.id)).toBeUndefined()
    expect(store.automationRuns.listActive()).toEqual([])
    const next = store.automationRuns.create({ ...run, trigger: "manual" })
    expect(store.automationRuns.listByAutomation(automation.id)).toEqual([
      next,
      finished,
    ])
    expect(store.automationRuns.listByAutomation(automation.id, 1)).toEqual([
      next,
    ])
    expect(store.automations.delete(automation.id)).toBe(true)
    expect(store.automations.get(automation.id)).toBeUndefined()
    expect(store.automationRuns.get(next.id)).toBeUndefined()
    expect(store.automationRuns.listByAutomation(automation.id)).toEqual([])
  })

  it("backfills v7 cards with and without an agent", () => {
    const { store, todo, automation } = fixture()
    const assigned = store.todos.create(todo)
    const unassigned = store.todos.create({
      ...todo,
      agentProfileId: undefined,
    })
    store.db.exec(`
      ${downgrade}
      ALTER TABLE automations DROP COLUMN action;
      DROP INDEX idx_automation_runs_worktree;
      DROP INDEX idx_work_todos_created_by_agent;
      DROP INDEX idx_work_todos_source_channel;
      DROP INDEX idx_work_todos_source_thread;
      ALTER TABLE automation_runs DROP COLUMN worktree_id;
      DROP TABLE work_todo_notes;
      DROP INDEX idx_work_todos_assignee;
      ALTER TABLE work_todos DROP COLUMN assignee_kind;
      ALTER TABLE work_todos DROP COLUMN created_by_kind;
      ALTER TABLE work_todos DROP COLUMN created_by_agent_id;
      ALTER TABLE work_todos DROP COLUMN source_channel_id;
      ALTER TABLE work_todos DROP COLUMN source_thread_id;
      PRAGMA user_version = 7;
    `)
    for (const table of ["work_todos", "automation_runs"]) {
      for (const field of [
        "attempt_id",
        "phase",
        "message_id",
        "agent_id",
        "turn_id",
      ])
        store.db.exec(`ALTER TABLE ${table} DROP COLUMN execution_${field}`)
    }
    runMigrations(store.db)
    expect(store.automations.get(automation.id)?.action).toBe("run_thread")
    expect(() =>
      store.db.exec("UPDATE automations SET action = 'unknown'"),
    ).toThrow(/CHECK/)
    expect(store.todos.list({ assigneeKind: "agent" })).toEqual([assigned])
    expect(store.todos.list({ assigneeKind: "unassigned" })).toEqual([
      unassigned,
    ])
  })

  it("retains provenance, validates note authors and cascades activity", () => {
    const { store, todo, ch, ws } = fixture()
    store.threads.create({ workspaceId: ws.id, channelId: ch.id })
    const thread = store.threads.create({
      workspaceId: ws.id,
      channelId: ch.id,
    })
    const task = store.todos.create({
      ...todo,
      agentProfileId: undefined,
      assigneeKind: "human",
      prompt: undefined,
      createdByKind: "agent",
      createdByAgentId: todo.agentProfileId,
      sourceChannelId: ch.id,
      sourceThreadId: thread.id,
    })
    expect(task.prompt).toBe("")
    expect(store.todos.update(task.id, { status: "running" })).toMatchObject({
      ...task,
      updatedAt: expect.any(String),
      status: "running",
    })
    const human = store.todos.addNote({
      todoId: task.id,
      authorKind: "human",
      authorLabel: "Me",
      body: "Please review",
    })
    const note = {
      todoId: task.id,
      authorKind: "agent",
      authorLabel: "Claude",
      authorAgentId: todo.agentProfileId,
      body: "Reviewed",
    } as const
    const agent = store.todos.addNote(note)
    const other = store.workspaces.create({
      name: "other",
      rootPath: "/tmp/other",
    })
    const foreign = store.agents.create({
      workspaceId: other.id,
      name: "remote",
      providerId: "codex",
    })
    expect(() =>
      store.todos.addNote({ ...note, authorAgentId: foreign.id }),
    ).toThrow(/outside workspace/)
    expect(store.todos.listNotes(task.id)).toEqual([human, agent])
    store.threads.delete(thread.id)
    expect(store.todos.get(task.id)?.sourceThreadId).toBeUndefined()
    store.todos.delete(task.id)
    expect(store.todos.listNotes(task.id)).toEqual([])
  })

  it("settles only linked agent attempts atomically when deleting a paused thread", () => {
    const { store, ws, ch, automation, run, todo } = fixture()
    const scope = { workspaceId: ws.id, channelId: ch.id }
    store.threads.create(scope)
    const { id: parentThreadId } = store.threads.create(scope)
    const { id: threadId } = store.threads.create({ ...scope, parentThreadId })
    const binding = {
      threadId,
      executionPhase: "dispatching",
      executionAgentId: todo.agentProfileId,
    } as const
    const paused = store.automationRuns.create({
      ...run,
      ...binding,
      executionAttemptId: "run",
      executionMessageId: "run",
    })
    const changes = store.todos.create({
      ...todo,
      ...binding,
      status: "running",
      executionAttemptId: "changes",
      executionMessageId: "changes",
    })
    for (const messageId of ["run", "changes"]) {
      store.deliveries.enqueue(threadId, {
        kind: "queue",
        agentProfileId: todo.agentProfileId,
        requestId: messageId,
        messageId,
        body: "pending",
      })
    }
    store.deliveries.apply(threadId, { op: "pause" })
    const provisioning = store.todos.create({
      ...todo,
      status: "running",
      executionPhase: "provisioning",
    })
    const manual = store.todos.create({
      ...todo,
      status: "running",
      assigneeKind: "human",
      sourceThreadId: threadId,
    })
    expect(() =>
      store.orchestrator.transaction(() => {
        store.threads.delete(threadId)
        throw new Error("undo deletion")
      }),
    ).toThrow("undo deletion")
    expect(store.automationRuns.get(paused.id)).toEqual(paused)
    expect(store.todos.get(changes.id)).toEqual(changes)
    store.threads.delete(parentThreadId)
    expect(store.automationRuns.get(paused.id)).toMatchObject({
      status: "cancelled",
      finishedAt: expect.any(String),
    })
    expect(store.automations.get(automation.id)).toMatchObject({
      lastStatus: "cancelled",
      lastRunAt: paused.startedAt,
    })
    expect(store.todos.get(changes.id)?.status).toBe("cancelled")
    expect(store.todos.get(changes.id)?.executionPhase).toBeUndefined()
    expect(store.todos.get(provisioning.id)).toEqual(provisioning)
    expect(store.todos.get(manual.id)?.status).toBe("running")
    // A poll that observed the paused queue before deletion can finish later.
    store.automationRuns.update(paused.id, {
      status: "queued",
      executionPhase: "dispatching",
    })
    expect(store.automationRuns.listActive()).toEqual([])
  })

  it("uses committed results before thread deletion without replacing a newer run summary", () => {
    const { store, ws, ch, automation, run, todo } = fixture()
    const scope = { workspaceId: ws.id, channelId: ch.id }
    store.threads.create(scope)
    const { id: threadId } = store.threads.create(scope)
    const { id: messageId } = store.messages.append({
      threadId,
      authorType: "human",
      authorLabel: "Me",
      body: "review",
    })
    const { id: memberSessionId } = store.memberSessions.upsert({
      threadId,
      agentProfileId: todo.agentProfileId,
    })
    const { id: turnId } = store.turns.start({
      threadId,
      memberSessionId,
      triggerMessageId: messageId,
    })
    store.turns.complete({
      turnId,
      tokenUsage: { inputTokens: 1, outputTokens: 1, modelId: "used" },
    })
    const binding = {
      threadId,
      status: "running",
      executionPhase: "running",
      executionAgentId: todo.agentProfileId,
      executionAttemptId: messageId,
      executionMessageId: messageId,
    } as const
    const earlier = store.automationRuns.create({ ...run, ...binding })
    const newer = store.automationRuns.create({ ...run, status: "failed" })
    store.automations.update(automation.id, {
      lastStatus: "failed",
      lastRunAt: newer.startedAt,
    })
    const steered = store.todos.create({
      ...todo,
      ...binding,
      executionTurnId: turnId,
      executionMessageId: "steer",
    })
    const rejected = store.todos.create({
      ...todo,
      ...binding,
      executionMessageId: "next",
      executionAttemptId: "next",
    })
    const { id } = store.deliveries.enqueue(threadId, {
      kind: "queue",
      agentProfileId: todo.agentProfileId,
      requestId: "next",
      messageId: "next",
      body: "next",
    })
    store.deliveries.apply(threadId, { op: "claim" })
    store.deliveries.apply(threadId, {
      op: "failed",
      id,
      errorMessage: "Unavailable",
    })
    store.threads.delete(threadId)
    expect(store.automationRuns.get(earlier.id)).toMatchObject({
      status: "completed",
      executionTurnId: turnId,
      model: "used",
    })
    expect(store.automations.get(automation.id)?.lastStatus).toBe("failed")
    expect(store.todos.get(steered.id)?.status).toBe("review")
    expect(store.todos.get(rejected.id)?.status).toBe("failed")
  })

  it("filters to-dos and detaches deleted threads before workspace deletion", () => {
    const { store, ws, ch, automation, run, todo } = fixture()
    const backlog = store.todos.create(todo)
    expect(store.todos.list({ workspaceId: ws.id, status: "backlog" })).toEqual(
      [backlog],
    )
    expect(store.todos.list({ workspaceId: "other" })).toEqual([])
    expect(store.todos.delete(backlog.id)).toBe(true)
    expect(store.todos.get(backlog.id)).toBeUndefined()
    store.threads.create({ workspaceId: ws.id, channelId: ch.id })
    const thread = store.threads.create({
      workspaceId: ws.id,
      channelId: ch.id,
    })
    const links = {
      threadId: thread.id,
      channelId: ch.id,
      status: "running",
    } as const
    const active = store.automationRuns.create({ ...run, ...links })
    const task = store.todos.create({ ...todo, ...links })
    expect(store.todos.findRunningByThread(thread.id)).toEqual(task)
    const done = store.todos.update(task.id, {
      status: "done",
      completedAt: new Date().toISOString(),
      sourceRef: null,
    })
    expect(store.todos.list({ status: "done" })).toEqual([done])
    expect(store.todos.findRunningByThread(thread.id)).toBeUndefined()
    store.threads.delete(thread.id)
    expect(store.todos.get(task.id)?.threadId).toBeUndefined()
    expect(store.automationRuns.get(active.id)?.threadId).toBeUndefined()
    store.workspaces.delete(ws.id)
    expect(store.automations.get(automation.id)).toBeUndefined()
    expect(store.automationRuns.get(active.id)).toBeUndefined()
    expect(store.todos.list()).toEqual([])
    expect(store.db.prepare("PRAGMA foreign_key_check").all()).toEqual([])
  })

  it.each([{ assigneeKind: "human" }, { isolation: "shared" }] as const)(
    "drops execution bindings on %o and keeps the source",
    (patch) => {
      const { store, todo, ch, ws } = fixture()
      const thread = store.threads.create({
        workspaceId: ws.id,
        channelId: ch.id,
      })
      const task = store.todos.create({ ...todo, sourceThreadId: thread.id })
      const binding = {
        channelId: ch.id,
        threadId: thread.id,
        executionAgentId: todo.agentProfileId,
        executionMessageId: "message",
        executionTurnId: "turn",
        executionAttemptId: "attempt",
      }
      store.todos.update(task.id, { ...binding, status: "review" })
      expect(store.todos.get(task.id)).toMatchObject(binding)
      store.todos.update(task.id, patch)
      const stored = store.todos.get(task.id)
      expect(stored?.sourceThreadId).toBe(thread.id)
      for (const key of Object.keys(binding))
        expect(stored).not.toHaveProperty(key)
    },
  )

  it("clears stale agent references when transferring ownership", () => {
    const { store, todo } = fixture()
    const task = store.todos.create({ ...todo, assigneeKind: "human" })
    expect(task.agentProfileId).toBeUndefined()
    expect(
      store.todos.update(task.id, { agentProfileId: todo.agentProfileId }),
    ).toMatchObject({
      assigneeKind: "agent",
      agentProfileId: todo.agentProfileId,
    })
    expect(
      store.todos.update(task.id, { assigneeKind: "unassigned" })
        .agentProfileId,
    ).toBeUndefined()
  })

  it("protects required agents but clears optional todo assignments", () => {
    const { store, ws, automation, todo } = fixture()
    const agent = store.agents.create({
      workspaceId: ws.id,
      name: "runner",
      providerId: "codex",
    })
    store.automations.update(automation.id, { agentProfileId: agent.id })
    const task = store.todos.create({ ...todo, agentProfileId: agent.id })
    expect(() => store.agents.remove(agent.id)).toThrow(
      /referenced by automations/,
    )
    store.automations.delete(automation.id)
    store.agents.remove(agent.id)
    expect(store.todos.get(task.id)).toEqual({
      ...task,
      updatedAt: expect.any(String),
      assigneeKind: "unassigned",
      agentProfileId: undefined,
    })
  })

  it("rejects broken and cross-workspace references and rolls back batches", () => {
    const { store, input, run, todo, automation } = fixture()
    const other = store.workspaces.create({
      name: "other",
      rootPath: "/tmp/other",
    })
    expect(() =>
      store.automations.create({ ...input, workspaceId: other.id }),
    ).toThrow(/foreign key/i)
    expect(() =>
      store.automationRuns.create({ ...run, workspaceId: other.id }),
    ).toThrow(/foreign key/i)
    expect(() =>
      store.automationRuns.create({ ...run, automationId: "missing" }),
    ).toThrow(/foreign key/i)
    for (const field of [
      "channelId",
      "threadId",
      "agentProfileId",
      "createdByAgentId",
      "sourceChannelId",
      "sourceThreadId",
      "worktreeId",
    ]) {
      expect(() => store.todos.create({ ...todo, [field]: "missing" })).toThrow(
        /foreign key/i,
      )
    }
    expect(() =>
      store.orchestrator.transaction(() => {
        store.automations.update(automation.id, { enabled: false })
        store.automationRuns.create(run)
        store.todos.create(todo)
        throw new Error("rollback")
      }),
    ).toThrow("rollback")
    expect(store.automations.get(automation.id)).toEqual(automation)
    expect(store.automationRuns.listActive()).toEqual([])
    expect(store.todos.list()).toEqual([])
  })
})
