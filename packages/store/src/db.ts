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
  db.exec("PRAGMA journal_mode = WAL")
  db.exec("PRAGMA foreign_keys = ON")
  runMigrations(db)
  return new HephStore(db, options)
}
