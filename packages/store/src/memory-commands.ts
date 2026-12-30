import { randomUUID } from "node:crypto"
import {
  BotCheckInStateSchema,
  containsSecretLike,
  isSimilarForgottenMemory,
  normalizeMemoryKey,
} from "@heph/protocol"
import {
  BotCheckInsRepo,
  MemoriesRepo,
  mapBotSuggestion,
  mapMemoryEntry,
  suggestionExpiryCutoff,
} from "./memory.js"
import {
  now,
  type Orchestrator,
  type Row,
  type StoreCommand,
} from "./orchestrator.js"

type Command<T extends StoreCommand["type"]> = Extract<
  StoreCommand,
  { type: T }
>

function written(row: Row | undefined) {
  if (!row) throw new Error("Expected a row from RETURNING")
  return row
}

function rejectSecrets(...parts: string[]) {
  if (containsSecretLike(parts.join("\n")))
    throw new Error("Cannot store secret-like values")
}

export function applyMemoryChange(
  db: Orchestrator,
  command: Command<
    "memory.save" | "memory.forget" | "memory.restore" | "memory.delete"
  >,
) {
  const memories = new MemoriesRepo(db)
  let prior = command.id ? memories.get(command.id) : undefined
  const timestamp = now()
  if (command.type !== "memory.save") {
    if (!prior) throw new Error("Memory entry not found")
    if (command.type === "memory.delete") {
      db.sql("DELETE FROM memory_entries WHERE id = ?").run(command.id)
      return prior
    }
    const forget = command.type === "memory.forget"
    const status = forget ? "forgotten" : "active"
    if (prior.status === status) return prior
    return mapMemoryEntry(
      written(
        db
          .sql(`UPDATE memory_entries SET status = ?, forgotten_at = ?,
        updated_at = ? WHERE id = ? RETURNING *`)
          .get(status, forget ? timestamp : null, timestamp, command.id),
      ),
    )
  }

  if (command.id && !prior) throw new Error("Memory entry not found")
  const { agentProfileId, workspaceId, scope, title, body, createdBy } = command
  rejectSecrets(title, body)
  if (
    prior &&
    (prior.agentProfileId !== agentProfileId ||
      prior.workspaceId !== workspaceId)
  )
    throw new Error("Memory entry belongs to another scope")
  if (prior?.status === "forgotten")
    throw new Error("Restore forgotten memory before editing it")
  if (createdBy === "agent") {
    const entries = memories.list({
      scope,
      agentProfileId,
      workspaceId,
      includeForgotten: true,
    })
    if (isSimilarForgottenMemory(command, entries, Date.now()))
      throw new Error("Cannot re-add a recently forgotten memory")
    const active = entries.filter((entry) => entry.status === "active")
    const key = normalizeMemoryKey(title, "")
    prior ??= active.find(
      (entry) => normalizeMemoryKey(entry.title, "") === key,
    )
    if (!prior && active.length >= 100)
      throw new Error("Maximum of 100 active memories per scope")
  }
  return mapMemoryEntry(
    written(
      db
        .sql(`INSERT INTO memory_entries
      (id, scope, agent_profile_id, workspace_id, category, title, body,
       source_thread_id, created_by, status, created_at, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'active', ?, ?)
      ON CONFLICT(id) DO UPDATE SET category = excluded.category,
        title = excluded.title, body = excluded.body, updated_at = excluded.updated_at
      RETURNING *`)
        .get(
          prior?.id ?? randomUUID(),
          scope,
          agentProfileId ?? null,
          workspaceId ?? null,
          command.category ?? prior?.category ?? "fact",
          title,
          body,
          command.sourceThreadId ?? null,
          createdBy,
          timestamp,
          timestamp,
        ),
    ),
  )
}

export function createSuggestion(
  db: Orchestrator,
  command: Command<"bot_suggestion.create">,
) {
  const { agentProfileId, checkInRunId, title, why, ask } = command
  rejectSecrets(title, why, ask)
  if (
    checkInRunId &&
    db
      .sql(`SELECT 1 FROM bot_suggestions
    WHERE check_in_run_id = ? LIMIT 1 OFFSET 2`)
      .get(checkInRunId)
  )
    throw new Error("Maximum of 3 suggestions per run")

  const key = normalizeMemoryKey(title, "")
  const daysAgo = (days: number) =>
    new Date(Date.now() - days * 86_400_000).toISOString()
  const duplicate = db
    .sql(`SELECT status FROM bot_suggestions
    WHERE agent_profile_id = ? AND dedup_key = ? AND (
      (status = 'open' AND created_at >= ?) OR
      (status = 'dismissed' AND resolved_at > ?) OR
      (status = 'started' AND resolved_at > ?)) LIMIT 1`)
    .get(
      agentProfileId,
      key,
      suggestionExpiryCutoff(),
      daysAgo(30),
      daysAgo(14),
    )
  if (duplicate) throw new Error(`Duplicate suggestion (${duplicate.status})`)

  return mapBotSuggestion(
    written(
      db
        .sql(`INSERT INTO bot_suggestions
      (id, agent_profile_id, target_workspace_id, source_thread_id,
       check_in_run_id, title, why, ask, dedup_key, status, created_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'open', ?) RETURNING *`)
        .get(
          randomUUID(),
          agentProfileId,
          command.targetWorkspaceId ?? null,
          command.sourceThreadId ?? null,
          checkInRunId ?? null,
          title,
          why,
          ask,
          key,
          now(),
        ),
    ),
  )
}

export function resolveSuggestion(
  db: Orchestrator,
  command: Command<"bot_suggestion.resolve">,
) {
  const row = db
    .sql(`UPDATE bot_suggestions SET status = ?, resolved_at = ?
    WHERE id = ? AND status = 'open' AND (created_at >= ? OR ? = 'expired')
    RETURNING *`)
    .get(
      command.status,
      now(),
      command.id,
      suggestionExpiryCutoff(),
      command.status,
    )
  if (!row) throw new Error("Suggestion not found, expired or already resolved")
  return mapBotSuggestion(row)
}

export function expireSuggestions(db: Orchestrator) {
  return db
    .sql(`UPDATE bot_suggestions SET status = 'expired', resolved_at = ?
    WHERE status = 'open' AND created_at < ? RETURNING *`)
    .all(now(), suggestionExpiryCutoff())
    .map(mapBotSuggestion)
}

export function recordCheckIn(
  db: Orchestrator,
  command: Command<"bot_check_in.record">,
) {
  const { agentProfileId, patch } = command
  const state = BotCheckInStateSchema.parse({
    agentProfileId,
    lastStatus: "idle",
    ...new BotCheckInsRepo(db).get(agentProfileId),
    ...patch,
    updatedAt: now(),
  })
  db.sql(`INSERT INTO bot_check_ins
    (agent_profile_id, initial_since, last_checked_at, last_checked_id,
     last_triggered_at, last_status,
     last_summary, last_error, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(agent_profile_id) DO UPDATE SET
      initial_since = excluded.initial_since,
      last_checked_at = excluded.last_checked_at,
      last_checked_id = excluded.last_checked_id,
      last_triggered_at = excluded.last_triggered_at,
      last_status = excluded.last_status,
      last_summary = excluded.last_summary,
      last_error = excluded.last_error,
      updated_at = excluded.updated_at`).run(
    agentProfileId,
    state.initialSince ?? null,
    state.lastCheckedAt ?? null,
    state.lastCheckedId ?? null,
    state.lastTriggeredAt ?? null,
    state.lastStatus,
    state.lastSummary ?? null,
    state.lastError ?? null,
    state.updatedAt,
  )
  return state
}
