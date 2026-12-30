import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { expect, it, onTestFinished } from "vitest"
import {
  compactHistoricalTurns,
  compactTurn,
  type HephStore,
  openStore,
  pruneDomainEvents,
  pruneOutboxEffects,
} from "./index.js"

function fixture(path = ":memory:") {
  const store = openStore(path)
  onTestFinished(() => store.close())
  const workspace = store.workspaces.create({
    name: "test",
    rootPath: tmpdir(),
  })
  const workspaceId = workspace.id
  const agent = store.agents.create({
    workspaceId,
    name: "test",
    providerId: "codex",
  })
  const channel = store.channels.create({
    workspaceId,
    name: "main",
    kind: "channel",
    leadAgentId: agent.id,
    memberAgentIds: [agent.id],
  })
  const { id: threadId } = store.threads.create({
    workspaceId,
    channelId: channel.id,
  })
  const session = store.memberSessions.upsert({
    threadId,
    agentProfileId: agent.id,
  })
  const start = () =>
    store.turns.start({ threadId, memberSessionId: session.id }).id
  return { store, start, workspaceId }
}

function fileFixture() {
  const dir = mkdtempSync(join(tmpdir(), "heph-compact-"))
  onTestFinished(() => rmSync(dir, { recursive: true, force: true }))
  const path = join(dir, "store.db")
  return { ...fixture(path), path }
}

function changes(store: HephStore) {
  return store.sql("SELECT total_changes() AS n").get()?.n
}

it.each(["complete", "fail", "cancel"] as const)(
  "compacts within turn.%s and keeps the first row's identity",
  (command) => {
    const { store, start } = fixture()
    const turnId = start()
    const chunks = ["中", "\n", " 🦊", "é\u0000"]
    const events = chunks.map((text) =>
      store.turnEvents.append({
        turnId,
        kind: "text_delta",
        payload: { text },
      }),
    )
    expect(compactTurn(store, turnId)).toBe(0)
    expect(store.turnEvents.listByTurn(turnId)).toEqual(events)
    const settle = () =>
      command === "complete"
        ? store.turns.complete({ turnId })
        : store.turns[command](turnId)
    expect(() =>
      store.orchestrator.transaction(() => {
        settle()
        expect(store.turnEvents.listByTurn(turnId)).toHaveLength(1)
        throw new Error("undo")
      }),
    ).toThrow("undo")
    expect(store.turnEvents.listByTurn(turnId)).toEqual(events)
    settle()
    expect(store.turnEvents.listByTurn(turnId)).toEqual([
      { ...events[0], payload: { text: chunks.join("") } },
    ])
    const before = changes(store)
    expect(compactTurn(store, turnId)).toBe(0)
    expect(changes(store)).toBe(before)
  },
)

it("respects parent references, speakers, custom content and structural boundaries", () => {
  const { store, start } = fixture()
  const turnId = start()
  const delta = (payload: unknown, parentId?: string) =>
    store.turnEvents.append({ turnId, parentId, kind: "text_delta", payload })
  const thought = (payload: unknown) =>
    store.turnEvents.append({ turnId, kind: "thinking", payload })
  const plain = { text: "a" }
  const first = delta(plain)
  const parent = delta(plain)
  const sibling = delta(plain)
  const nested = delta(plain, parent.id)
  delta({ text: "b" }, parent.id)
  const boundaries = [
    delta(plain, sibling.id),
    delta({ ...plain, author: "A" }),
    delta({ ...plain, author: "B" }),
    delta({ ...plain, speakerId: "A" }),
    delta({ ...plain, speakerId: "B" }),
    delta({ ...plain, notice: true }),
    delta({ ...plain, notice: true }),
    thought({ content: { type: "image", data: "a" } }),
    thought({ content: { type: "image", data: "b" } }),
    thought({ ...plain, messageId: "x" }),
    thought({ ...plain, messageId: "y" }),
    thought(plain),
    store.turnEvents.append({ turnId, kind: "tool_call", payload: {} }),
    thought(plain),
  ]
  store.turns.complete({ turnId })
  expect(store.turnEvents.listByTurn(turnId)).toEqual([
    first,
    parent,
    sibling,
    { ...nested, payload: { text: "ab" } },
    ...boundaries,
  ])
  expect(store.sql("PRAGMA foreign_key_check").all()).toEqual([])
})

it("resumes a bounded historical pass after reopening and leaves live turns alone", () => {
  const { store, start, path } = fileFixture()
  const ids = ["completed", "cancelled", "failed", "waiting_gate"].map(
    (status) => {
      const turnId = start()
      for (const text of ["A", "B"]) {
        store.turnEvents.append({ turnId, kind: "thinking", payload: { text } })
      }
      // Simulate legacy rows without invoking the new settlement hook.
      store
        .sql("UPDATE turns SET status = ?, completed_at = ? WHERE id = ?")
        .run(
          status,
          status === "waiting_gate" ? null : new Date().toISOString(),
          turnId,
        )
      return turnId
    },
  )
  const pass = { maxTurnsPerPass: 1, maxMsPerPass: 100 }
  expect(compactHistoricalTurns(store, pass)).toMatchObject({
    processed: 1,
    done: false,
  })
  expect(store.sql("SELECT COUNT(*) AS n FROM turn_events").get()?.n).toBe(7)
  store.close()
  const reopened = openStore(path)
  onTestFinished(() => reopened.close())
  for (let i = 0; i < 2; i++) {
    expect(compactHistoricalTurns(reopened, pass).processed).toBe(1)
  }
  expect(compactHistoricalTurns(reopened, pass)).toMatchObject({
    processed: 0,
    done: true,
  })
  for (const id of ids.slice(0, 3)) {
    expect(reopened.turnEvents.listByTurn(id)).toMatchObject([
      { payload: { text: "AB" } },
    ])
  }
  expect(reopened.turnEvents.listByTurn(ids[3])).toHaveLength(2)
  const before = changes(reopened)
  expect(compactHistoricalTurns(reopened, pass).processed).toBe(0)
  expect(changes(reopened)).toBe(before)
})

it("retains the latest domain events and keeps the snapshot fence monotonic", () => {
  const { store, workspaceId } = fixture()
  const seq = () => store.readSnapshot((value) => value)
  const max = seq()
  expect(pruneDomainEvents(store, { keepLatest: 2 })).toBe(max - 2)
  expect(store.sql("SELECT seq FROM domain_events ORDER BY seq").all()).toEqual(
    [{ seq: max - 1 }, { seq: max }],
  )
  pruneDomainEvents(store, { keepLatest: 0 })
  expect(seq()).toBe(max)
  store.workspaces.update(workspaceId, { name: "renamed" })
  expect(seq()).toBe(max + 1)
})

it("only expires terminal outbox effects, using settlement time before legacy timestamps", () => {
  const { store } = fixture()
  const ago = (days: number) =>
    new Date(Date.now() - days * 86_400_000).toISOString()
  const insert = store.sql(`
    INSERT INTO outbox_effects
      (id, lane, kind, payload, status, created_at, dispatched_at, settled_at)
    VALUES (?, 'control', 'test', '{}', ?, ?, ?, ?)
  `)
  insert.run("pending", "pending", ago(60), null, null)
  insert.run("running", "dispatched", ago(60), ago(60), null)
  insert.run("recent", "done", ago(60), ago(60), ago(6))
  insert.run("old", "done", ago(60), ago(60), ago(8))
  insert.run("retry", "failed", ago(60), ago(60), ago(29))
  insert.run("expired", "failed", ago(60), ago(60), ago(31))
  insert.run("legacy", "done", ago(60), ago(1), null)
  insert.run("stale", "failed", ago(60), null, null)
  const retention = { completedRetentionDays: 7, failedRetentionDays: 30 }
  expect(pruneOutboxEffects(store, retention)).toBe(3)
  expect(pruneOutboxEffects(store, retention)).toBe(0)
  expect(
    store
      .sql("SELECT id FROM outbox_effects ORDER BY id")
      .all()
      .map((row) => row.id),
  ).toEqual(["legacy", "pending", "recent", "retry", "running"])
})

// Compare the two streams independently for every turn, including UTF-8,
// whitespace and fragment order. No production parser participates here.
function streams(store: HephStore) {
  return store
    .sql(`
    SELECT turn_id, kind, group_concat(
      coalesce(json_extract(payload,'$.content.text'),
               json_extract(payload,'$.text')), '' ORDER BY sequence, rowid
    ) AS text
    FROM turn_events GROUP BY turn_id, kind ORDER BY turn_id, kind
  `)
    .all()
}

it("compacts 153,535 production-shaped fragments in bounded idle passes", {
  timeout: 30000,
}, () => {
  const { store, start } = fileFixture()
  const seed = start()
  store
    .sql(`
    WITH RECURSIVE ids(i) AS (
      VALUES(1) UNION ALL SELECT i+1 FROM ids WHERE i < 750
    )
    INSERT INTO turns
      (id, thread_id, member_session_id, agent_profile_id, status,
       created_at, completed_at)
    SELECT printf('turn-%04d',i), thread_id, member_session_id, agent_profile_id,
           'completed', created_at, created_at
    FROM turns, ids WHERE id=?
  `)
    .run(seed)
  // One long turn spans multiple cursor pages. All remaining turns have
  // 201 fragments split between reasoning and assistant prose.
  store
    .sql(`
    WITH RECURSIVE chunks(i) AS (
      VALUES(0) UNION ALL SELECT i+1 FROM chunks WHERE i < 2985
    )
    INSERT INTO turn_events (id, turn_id, sequence, kind, payload, created_at)
    SELECT id || '-' || i, id, i,
      CASE WHEN i < 100 THEN 'thinking' ELSE 'text_delta' END,
      CASE WHEN i < 100 THEN json_object(
        'messageId',id,'sessionUpdate','agent_thought_chunk',
        'content',json_object('type','text','text',? || i))
      ELSE json_object('messageId',id,'author','assistant','text',? || i) END,
      created_at
    FROM turns CROSS JOIN chunks
    WHERE status='completed' AND (i < 201 OR id='turn-0001')
  `)
    .run("思考🧠 \n".repeat(24), "reply 答复 \r\n".repeat(17))
  const count = () =>
    store.sql("SELECT COUNT(*) AS n FROM turn_events").get()?.n
  expect(count()).toBe(153535)
  const before = streams(store)
  expect(before).toHaveLength(1500)
  let passes = 0
  let slowest = 0
  for (;;) {
    const t = performance.now()
    const { processed, done } = compactHistoricalTurns(store, {
      maxTurnsPerPass: 3,
      maxMsPerPass: 40,
    })
    slowest = Math.max(slowest, performance.now() - t)
    expect(processed).toBeLessThanOrEqual(3)
    expect(++passes).toBeLessThan(1000)
    if (done) break
  }
  expect(passes).toBeGreaterThanOrEqual(250)
  // Leave headroom for concurrent test workers and GC pauses.
  expect(slowest).toBeLessThan(250)
  expect(count()).toBe(1500)
  expect(streams(store)).toEqual(before)
  expect(store.sql("PRAGMA foreign_key_check").all()).toEqual([])
})

it("resumes a run with tied sequences across reopen and revisits late text", () => {
  const { store, start, path } = fileFixture()
  const turnId = start()
  store.turns.complete({ turnId })
  store
    .sql(`WITH RECURSIVE chunks(n) AS (
    VALUES(1) UNION ALL SELECT n+1 FROM chunks WHERE n < 600
  )
  INSERT INTO turn_events (id,turn_id,sequence,kind,payload,created_at)
  SELECT 'chunk-' || n, ?, 0, 'text_delta', json_object('text',printf('%d ',n)), '2026'
  FROM chunks`)
    .run(turnId)
  expect(compactHistoricalTurns(store, { maxMsPerPass: 1000 }).done).toBe(false)
  const remaining = store.turnEvents.listByTurn(turnId).length
  expect(remaining).toBeGreaterThan(1)
  expect(remaining).toBeLessThan(600)
  store.close()
  const reopened = openStore(path)
  onTestFinished(() => reopened.close())
  expect(compactHistoricalTurns(reopened).done).toBe(true)
  const text = Array.from({ length: 600 }, (_, i) => `${i + 1} `).join("")
  expect(reopened.turnEvents.listByTurn(turnId)).toMatchObject([
    { id: "chunk-1", payload: { text } },
  ])
  reopened.turnEvents.append({
    turnId,
    kind: "text_delta",
    payload: { text: "end" },
  })
  expect(compactHistoricalTurns(reopened).processed).toBe(1)
  expect(reopened.turnEvents.listByTurn(turnId)).toMatchObject([
    { id: "chunk-1", payload: { text: `${text}end` } },
  ])
})

it("keeps human interruptions between otherwise compatible runs", () => {
  const { store, start } = fixture()
  const turnId = start()
  const turn = store.turns.get(turnId)
  if (!turn) throw new Error("missing turn")
  for (const text of ["a", "b", "c", "d"])
    store.turnEvents.append({ turnId, kind: "text_delta", payload: { text } })
  const human = store.messages.append({
    threadId: turn.threadId,
    authorType: "human",
    authorLabel: "You",
    body: "wait",
  })
  store
    .sql(`UPDATE turn_events SET created_at=CASE WHEN sequence<2
    THEN '2020-01-01T00:00:00.000Z' ELSE ? END WHERE turn_id=?`)
    .run(human.createdAt, turnId)
  store.turns.complete({ turnId })
  expect(store.turnEvents.listByTurn(turnId).map((row) => row.payload)).toEqual(
    [{ text: "ab" }, { text: "cd" }],
  )
})
