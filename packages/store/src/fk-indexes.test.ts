import { mkdtempSync, rmSync, statSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { DatabaseSync } from "node:sqlite"
import { expect, it } from "vitest"
import { openStore } from "./db.js"

it("indexes every child key, including composite foreign keys", () => {
  const store = openStore(":memory:")
  try {
    const tables = store.sql(
      "SELECT name FROM sqlite_master WHERE type='table'",
    )
    const missing: string[] = []
    for (const { name } of tables.all()) {
      const keys = store
        .sql(
          'SELECT id, "from" FROM pragma_foreign_key_list(?) ORDER BY id, seq',
        )
        .all(name)
      const primary = store
        .sql("SELECT name FROM pragma_table_info(?) WHERE pk > 0 ORDER BY pk")
        .all(name)
      const prefixes = [primary.map((row) => row.name)]
      const indexes = store
        .sql(`
        SELECT i.name, i.partial, m.sql FROM pragma_index_list(?) i
        LEFT JOIN sqlite_master m ON m.name = i.name AND m.type = 'index'
      `)
        .all(name)
      for (const index of indexes) {
        const columns = store
          .sql("SELECT name FROM pragma_index_info(?) ORDER BY seqno")
          .all(index.name)
          .map((row) => row.name)
        // Partial indexes that exclude any referencing row are insufficient.
        if (
          index.partial &&
          !String(index.sql).endsWith(`WHERE ${columns[0]} IS NOT NULL`)
        )
          continue
        prefixes.push(columns)
      }
      for (const rows of Object.values(
        Object.groupBy(keys, (row) => String(row.id)),
      )) {
        if (!rows) continue
        const fk = rows.map((row) => row.from)
        if (!prefixes.some((cols) => fk.every((col, i) => cols[i] === col)))
          missing.push(`${name}(${fk.join(", ")})`)
      }
    }
    expect(missing).toEqual([])
    expect(
      store
        .sql(`SELECT "unique", partial FROM pragma_index_list('workspaces')
      WHERE name = 'idx_workspaces_bot_agent'`)
        .get(),
    ).toEqual({ unique: 1, partial: 1 })
    const plan = store
      .sql("EXPLAIN QUERY PLAN DELETE FROM turn_events WHERE turn_id = ?")
      .all("turn")
      .map((row) => row.detail)
      .join("\n")
    expect(plan).toMatch(
      /SEARCH turn_events .*idx_turn_events_parent .*parent_id=/,
    )
    expect(plan).not.toMatch(/SCAN turn_events/)
  } finally {
    store.close()
  }
})

it("secures SQLite files, applies connection policy and truncates WAL on close", () => {
  const dir = mkdtempSync(join(tmpdir(), "store-policy-"))
  const path = join(dir, "store.db")
  const store = openStore(path)
  // Keep another connection open so SQLite cannot unlink the WAL on close.
  const reader = new DatabaseSync(path)
  try {
    reader.prepare("SELECT count(*) FROM workspaces").get()
    const expected = {
      auto_vacuum: 2,
      journal_mode: "wal",
      foreign_keys: 1,
      synchronous: 1,
      busy_timeout: 5000,
      temp_store: 2,
      cache_size: -64000,
      journal_size_limit: 67108864,
      ...(process.platform === "darwin" && { checkpoint_fullfsync: 1 }),
    }
    for (const [key, value] of Object.entries(expected)) {
      expect(
        Object.values(store.sql(`PRAGMA ${key}`).get() ?? {}),
        key,
      ).toEqual([value])
    }
    for (const suffix of ["", "-wal", "-shm"]) {
      expect(statSync(path + suffix).mode & 0o777).toBe(0o600)
    }
    expect(statSync(`${path}-wal`).size).toBeGreaterThan(0)
    store.close()
    expect(statSync(`${path}-wal`).size).toBe(0)
    store.close()
  } finally {
    reader.close()
    store.close()
    rmSync(dir, { recursive: true, force: true })
  }
})

it("leaves an existing database's vacuum policy unchanged", () => {
  const dir = mkdtempSync(join(tmpdir(), "store-existing-"))
  const path = join(dir, "store.db")
  try {
    const legacy = new DatabaseSync(path)
    try {
      legacy.exec("PRAGMA auto_vacuum = FULL; CREATE TABLE existing(id TEXT)")
    } finally {
      legacy.close()
    }
    const store = openStore(path)
    try {
      expect(store.sql("PRAGMA auto_vacuum").get()?.auto_vacuum).toBe(1)
    } finally {
      store.close()
    }
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})
