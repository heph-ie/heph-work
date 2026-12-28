import { lstatSync, realpathSync } from "node:fs"
import { homedir } from "node:os"
import { join } from "node:path"
import { DatabaseSync } from "node:sqlite"
import { matchesScope, type ScopeEntry } from "../scope.js"
import type { ScanProgress, Transcript } from "../types.js"
import { Turns } from "./jsonl.js"

function columns(db: DatabaseSync, table: string) {
  return new Set(
    db
      .prepare(`PRAGMA table_info(${table})`)
      .all()
      .map((row) => row.name),
  )
}

function messageQuery(db: DatabaseSync, v2: boolean) {
  const message = v2 ? "session_message" : "message"
  const part = v2 ? "session_part" : "part"
  const messageColumns = columns(db, message)
  const partColumns = columns(db, part)
  const role = v2 ? "m.type" : "json_extract(m.data, '$.role')"
  const partType = v2 ? "p.type" : "json_extract(p.data, '$.type')"
  const messageOrder = ["seq", "time_created", "id"]
    .filter((key) => messageColumns.has(key))
    .map((key) => `m.${key}`)
  const partOrder = ["ordinal", "time_created", "id"]
    .filter((key) => partColumns.has(key))
    .map((key) => `p.${key}`)
  const parts = `(
    SELECT group_concat(json_extract(p.data, '$.text'), char(10)
      ${partOrder.length ? `ORDER BY ${partOrder.join(", ")}` : ""})
    FROM ${part} p
    WHERE p.message_id = m.id AND json_valid(p.data)
      AND ${partType} = 'text'
      AND json_extract(p.data, '$.synthetic') IS NOT 1
  )`
  const text = "nullif(json_extract(m.data, '$.text'), '')"
  const content = "nullif(json_extract(m.data, '$.content'), '')"
  const body = v2
    ? `CASE WHEN m.type = 'user' THEN coalesce(${text}, ${content})
    ELSE coalesce(nullif(${parts}, ''), ${content}, ${text}) END`
    : parts
  return db.prepare(`
    SELECT ${role} AS role, ${body} AS body
    FROM ${message} m
    WHERE m.session_id = ? AND (m.data IS NULL OR json_valid(m.data))
      AND ${role} IN ('user', 'assistant')
    ORDER BY ${messageOrder.join(", ")}
  `)
}

function readSessions(
  db: DatabaseSync,
  v2: boolean,
  scopePaths: ScopeEntry[],
  id: string | null,
  results: Map<string, Transcript>,
  v2Ids: Set<string>,
) {
  const table = v2 ? "session_v2" : "session"
  const fields = columns(db, table)
  const sessions = db.prepare(`
    SELECT id, directory, ${fields.has("path") ? "path" : "NULL AS path"},
      ${fields.has("title") ? "title" : "NULL AS title"},
      time_created, time_updated
    FROM ${table}
    WHERE parent_id IS NULL AND time_archived IS NULL
    ${id === null ? "" : "AND id = ?"}
  `)
  const messagesFor = messageQuery(db, v2)
  for (const row of sessions.iterate(...(id === null ? [] : [id]))) {
    const cwd = row.directory || row.path
    if (
      typeof row.id !== "string" ||
      !row.id ||
      (!v2 && v2Ids.has(row.id)) ||
      typeof cwd !== "string" ||
      !matchesScope(cwd, scopePaths)
    )
      continue
    const turns = new Turns(id === null)
    for (const { role, body } of messagesFor.iterate(row.id)) {
      if (
        (role !== "user" && role !== "assistant") ||
        typeof body !== "string" ||
        !body.trim()
      )
        continue
      turns.add(role, body.trim())
    }
    if (!turns.count) continue
    const title =
      (typeof row.title === "string" && row.title.trim()) ||
      turns.firstUser ||
      row.id
    const updated = new Date(Number(row.time_updated ?? row.time_created))
    results.set(row.id, {
      source: "opencode",
      locator: `opencode:${row.id}`,
      externalSessionId: row.id,
      cwd,
      title: title.slice(0, 200),
      updatedAt: Number.isFinite(updated.getTime())
        ? updated.toISOString()
        : new Date(0).toISOString(),
      coverage: turns.coverage,
      messageCount: turns.count,
      messages: turns.messages,
    })
  }
}

export function openCode(
  dbPath = join(homedir(), ".local/share/opencode/opencode.db"),
  scopePaths: ScopeEntry[],
  locator?: string,
  progress?: ScanProgress,
): Transcript[] {
  if (locator !== undefined && !/^opencode:[^/\\\0\s:]+$/.test(locator))
    return []
  const id = locator?.slice("opencode:".length) ?? null
  const results = new Map<string, Transcript>()
  let db: DatabaseSync | undefined
  try {
    if (!lstatSync(dbPath).isFile()) return []
    db = new DatabaseSync(realpathSync.native(dbPath), { readOnly: true })
    // Read v2 exclusions and legacy rows from the same snapshot.
    db.exec("BEGIN")
    const tables = new Set(
      db
        .prepare("SELECT name FROM sqlite_master WHERE type = 'table'")
        .all()
        .map((row) => row.name),
    )
    const v2Ids = new Set<string>()
    if (tables.has("session_v2")) {
      for (const row of db.prepare("SELECT id FROM session_v2").iterate())
        if (typeof row.id === "string") v2Ids.add(row.id)
    }
    for (const v2 of [true, false]) {
      const required = v2
        ? ["session_v2", "session_message", "session_part"]
        : ["session", "message", "part"]
      if (!required.every((name) => tables.has(name))) {
        if (progress && tables.has(required[0])) progress.skippedCount++
        continue
      }
      try {
        readSessions(db, v2, scopePaths, id, results, v2Ids)
        if (progress) progress.available = true
      } catch {
        if (progress) progress.skippedCount++
      }
    }
    db.exec("COMMIT")
  } catch (error) {
    if (progress && (error as NodeJS.ErrnoException).code !== "ENOENT")
      progress.skippedCount++
    return []
  } finally {
    db?.close()
  }
  return [...results.values()]
}
