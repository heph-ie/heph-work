import { chmodSync, existsSync } from "node:fs"
import { DatabaseSync } from "node:sqlite"
import type { EffectWorkerPool } from "./effect-worker.js"
import { runMigrations } from "./migrations.js"
import type { EffectHandler } from "./orchestrator.js"
import { HephStore } from "./repositories.js"

export interface OpenStoreOptions {
  /** Optional pool that drains committed outbox effects after commit. */
  workerPool?: EffectWorkerPool
  /** Handler executed per drained outbox effect on its declared lane. */
  effectHandler?: EffectHandler
}

/**
 * Open the event-sourced store. File-backed databases run in WAL mode;
 * `:memory:` keeps SQLite's default (memory) journal, which is expected.
 * Foreign keys are always enforced and `PRAGMA user_version` migrations
 * apply idempotently.
 */
export function openStore(
  dbPath: string,
  options: OpenStoreOptions = {},
): HephStore {
  const db = new DatabaseSync(dbPath)
  try {
    db.exec("PRAGMA foreign_keys = ON")
    if (dbPath !== ":memory:") {
      // SQLite inherits the database mode when creating new sidecars.
      chmodSync(dbPath, 0o600)
      db.exec("PRAGMA busy_timeout = 5000")
    }
    // Set the file format before WAL or migrations create the first table.
    if (
      !db
        .prepare("SELECT 1 FROM sqlite_schema WHERE type='table' LIMIT 1")
        .get()
    )
      db.exec("PRAGMA auto_vacuum = INCREMENTAL")
    if (dbPath !== ":memory:") {
      db.exec(`
        PRAGMA journal_mode = WAL;
        PRAGMA synchronous = NORMAL;
        PRAGMA temp_store = MEMORY;
        PRAGMA cache_size = -64000;
        PRAGMA journal_size_limit = 67108864;
      `)
      if (process.platform === "darwin")
        db.exec("PRAGMA checkpoint_fullfsync = ON")
      for (const suffix of ["-wal", "-shm"]) {
        const path = dbPath + suffix
        if (existsSync(path)) chmodSync(path, 0o600)
      }
    }
    runMigrations(db)
    return new HephStore(db, options)
  } catch (error) {
    db.close()
    throw error
  }
}
