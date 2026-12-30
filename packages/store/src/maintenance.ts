import { isDeepStrictEqual } from "node:util"
import type { HephStore } from "./repositories.js"

function record(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value)
}

const fields = new Set([
  "text",
  "content",
  "author",
  "authorId",
  "speaker",
  "speakerId",
  "agentProfileId",
  "messageId",
  "sessionUpdate",
])

// Only the two provider shapes whose rendering is plain concatenation.
// Unknown fields (including notices and annotations) are hard boundaries.
export function streamFragment(kind: string, payload: unknown) {
  if (
    (kind !== "thinking" && kind !== "text_delta") ||
    !record(payload) ||
    Object.keys(payload).some((key) => !fields.has(key))
  )
    return
  const { text, content, ...metadata } = payload
  if (!("content" in payload) && typeof text === "string") {
    return {
      text,
      metadata: { nested: false, ...metadata },
      withText: (text: string) => ({ ...payload, text }),
    }
  }
  if (
    kind === "thinking" &&
    !("text" in payload) &&
    record(content) &&
    content.type === "text" &&
    typeof content.text === "string" &&
    Object.keys(content).length === 2
  ) {
    return {
      text: content.text,
      metadata: { nested: true, ...metadata },
      withText: (text: string) => ({
        ...payload,
        content: { ...content, text },
      }),
    }
  }
}

interface Row {
  id: string
  kind: string
  parent_id: string | null
  payload: string
  created_at: string
  referenced: number
}

function fragment(row: Row) {
  if (row.referenced || (row.kind !== "thinking" && row.kind !== "text_delta"))
    return
  try {
    return streamFragment(row.kind, JSON.parse(row.payload))
  } catch {
    // Historical provider data may not be valid JSON.
    return
  }
}

function plan(rows: Row[], interruptions: string[]) {
  let cut = 0
  const updates: { id: string; payload: string }[] = []
  const absorbed: string[] = []
  let first: Row | undefined
  let head: ReturnType<typeof fragment>
  let text = ""
  let merged = false
  function finish() {
    if (first && head && merged)
      updates.push({
        id: first.id,
        payload: JSON.stringify(head.withText(text)),
      })
  }
  for (const row of rows) {
    const interrupted = row.created_at >= interruptions[cut]
    while (row.created_at >= interruptions[cut]) cut++
    const part = fragment(row)
    if (
      !interrupted &&
      part &&
      head &&
      first &&
      row.kind === first.kind &&
      row.parent_id === first.parent_id &&
      isDeepStrictEqual(head.metadata, part.metadata)
    ) {
      text += part.text
      merged = true
      absorbed.push(row.id)
    } else {
      finish()
      first = row
      head = part
      text = part?.text ?? ""
      merged = false
    }
  }
  finish()
  return { updates, absorbed, anchor: first?.id ?? "" }
}

// The caller owns the transaction. Re-read the final survivor on the next
// page so a run crossing a page boundary still retains its original ID.
export function compactSettledEvents(
  store: Pick<HephStore, "sql">,
  turnId: string,
  cursor?: string | null,
) {
  const size = cursor === undefined ? -1 : 512
  const start =
    cursor &&
    store
      .sql(
        "SELECT sequence,rowid FROM turn_events WHERE id = ? AND turn_id = ?",
      )
      .get(cursor, turnId)
  const rows = store
    .sql(`
    SELECT e.id,e.kind,e.parent_id,e.created_at,
      CASE WHEN e.kind IN ('thinking','text_delta') THEN e.payload END AS payload,
      EXISTS(SELECT 1 FROM turn_events c WHERE c.parent_id=e.id) AS referenced
    FROM turn_events e WHERE turn_id=? AND sequence >= ?
      AND (sequence > ? OR e.rowid >= ?)
    ORDER BY sequence,e.rowid LIMIT ?`)
    .all(
      turnId,
      start ? start.sequence : 0,
      start ? start.sequence : -1,
      start ? start.rowid : 0,
      size,
    ) as unknown as Row[]
  if (!rows.length) return { deleted: 0, next: "" }
  // Match the workbench's timestamp cuts for human interruptions. These
  // messages live outside turn_events and would otherwise disappear as cuts.
  const interruptions = store
    .sql(`SELECT created_at FROM messages
    WHERE thread_id=(SELECT thread_id FROM turns WHERE id=?)
      AND author_type='human' AND created_at > ? AND created_at <= ?
    ORDER BY created_at`)
    .all(turnId, rows[0].created_at, rows[rows.length - 1].created_at)
    .map((row) => String(row.created_at))
  const { updates, absorbed, anchor } = plan(rows, interruptions)
  if (absorbed.length) {
    const update = store.sql("UPDATE turn_events SET payload=? WHERE id=?")
    for (const row of updates) update.run(row.payload, row.id)
    store
      .sql(
        "DELETE FROM turn_events WHERE id IN (SELECT value FROM json_each(?))",
      )
      .run(JSON.stringify(absorbed))
  }
  return { deleted: absorbed.length, next: rows.length === size ? anchor : "" }
}

const settled = "status IN ('completed','failed','cancelled')"

export function compactTurn(store: HephStore, turnId: string) {
  return store.orchestrator.transaction(() => {
    if (!store.sql(`SELECT 1 FROM turns WHERE id=? AND ${settled}`).get(turnId))
      return 0
    return compactSettledEvents(store, turnId).deleted
  })
}

export function compactHistoricalTurns(
  store: HephStore,
  {
    maxTurnsPerPass = 3,
    maxMsPerPass = 40,
  }: { maxTurnsPerPass?: number; maxMsPerPass?: number } = {},
) {
  const deadline = performance.now() + maxMsPerPass
  const pending = store.sql(`SELECT id,compaction_cursor FROM turns
    WHERE ${settled} AND compaction_cursor IS NOT '' ORDER BY id LIMIT 1`)
  let processed = 0
  while (processed < maxTurnsPerPass && performance.now() < deadline) {
    const turn = pending.get()
    if (!turn) return { done: true, processed }
    const id = String(turn.id)
    const next = store.orchestrator.transaction(() => {
      const { next } = compactSettledEvents(
        store,
        id,
        turn.compaction_cursor as string | null,
      )
      store.sql("UPDATE turns SET compaction_cursor=? WHERE id=?").run(next, id)
      return next
    })
    // A large turn can span many pages. Always yield after a full page.
    if (next) break
    processed++
  }
  return { done: !pending.get(), processed }
}

export function pruneDomainEvents(
  store: HephStore,
  { keepLatest = 50000, limit = -1 } = {},
) {
  return Number(
    store
      .sql(`DELETE FROM domain_events WHERE seq IN (
    SELECT seq FROM domain_events WHERE seq <=
      (SELECT MAX(seq) FROM domain_events) - ? ORDER BY seq LIMIT ?
  )`)
      .run(Math.max(1, keepLatest), limit).changes,
  )
}

export function pruneOutboxEffects(
  store: HephStore,
  { completedRetentionDays = 7, failedRetentionDays = 30, limit = -1 } = {},
) {
  const now = Date.now()
  const cutoff = (days: number) => new Date(now - days * 86400000).toISOString()
  return Number(
    store
      .sql(`DELETE FROM outbox_effects WHERE rowid IN (
    SELECT rowid FROM outbox_effects WHERE status IN ('done','failed')
      AND status='done' AND COALESCE(settled_at,dispatched_at,created_at) < ?
    UNION ALL
    SELECT rowid FROM outbox_effects WHERE status IN ('done','failed')
      AND status='failed' AND COALESCE(settled_at,dispatched_at,created_at) < ?
    LIMIT ?
  )`)
      .run(cutoff(completedRetentionDays), cutoff(failedRetentionDays), limit)
      .changes,
  )
}
