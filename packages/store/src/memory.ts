import {
  type BotCheckInState,
  BotCheckInStateSchema,
  type BotSuggestion,
  BotSuggestionSchema,
  type MemoryEntry,
  MemoryEntrySchema,
  type MemoryScope,
} from "@heph/protocol"
import type { Orchestrator, Row, StoreCommand } from "./orchestrator.js"

type Input<T extends StoreCommand["type"]> = Omit<
  Extract<StoreCommand, { type: T }>,
  "type" | "effects"
>

// These flat tables use snake_case throughout and NULL for optional fields.
function fields(row: Row) {
  const result: Row = {}
  for (const [name, value] of Object.entries(row)) {
    if (value !== null)
      result[name.replace(/_([a-z])/g, (_, letter) => letter.toUpperCase())] =
        value
  }
  return result
}

export function mapMemoryEntry(row: Row) {
  return MemoryEntrySchema.parse(fields(row))
}

export function mapBotSuggestion(row: Row) {
  return BotSuggestionSchema.parse(fields(row))
}

export function mapBotCheckIn(row: Row) {
  return BotCheckInStateSchema.parse(fields(row))
}

export class MemoriesRepo {
  constructor(private readonly orchestrator: Orchestrator) {}

  get(id: string) {
    const row = this.orchestrator
      .sql("SELECT * FROM memory_entries WHERE id = ?")
      .get(id)
    return row && mapMemoryEntry(row)
  }

  list(input: {
    scope: MemoryScope
    agentProfileId?: string
    workspaceId?: string
    includeForgotten?: boolean
  }) {
    const bot = input.scope === "bot"
    const id = bot ? input.agentProfileId : input.workspaceId
    if (!id || (bot ? input.workspaceId : input.agentProfileId) !== undefined)
      throw new Error("Expected one memory owner matching scope")
    const column = bot ? "agent_profile_id" : "workspace_id"
    return this.orchestrator
      .sql(`
      SELECT * FROM memory_entries WHERE ${column} = ?
      ${input.includeForgotten ? "" : "AND status = 'active'"}
      ORDER BY updated_at DESC, rowid DESC
    `)
      .all(id)
      .map(mapMemoryEntry)
  }

  /** Complete snapshot, including forgotten entries for restore and delete. */
  listAll() {
    return this.orchestrator
      .sql("SELECT * FROM memory_entries ORDER BY updated_at DESC, rowid DESC")
      .all()
      .map(mapMemoryEntry)
  }

  save(input: Input<"memory.save">) {
    return this.orchestrator.dispatch<MemoryEntry>({
      ...input,
      type: "memory.save",
    }).value
  }

  forget(id: string) {
    return this.orchestrator.dispatch<MemoryEntry>({
      type: "memory.forget",
      id,
    }).value
  }

  restore(id: string) {
    return this.orchestrator.dispatch<MemoryEntry>({
      type: "memory.restore",
      id,
    }).value
  }

  delete(id: string) {
    return this.orchestrator.dispatch<MemoryEntry>({
      type: "memory.delete",
      id,
    }).value
  }
}

export function suggestionExpiryCutoff() {
  return new Date(Date.now() - 72 * 3_600_000).toISOString()
}

export class BotSuggestionsRepo {
  constructor(private readonly orchestrator: Orchestrator) {}

  get(id: string) {
    const row = this.orchestrator
      .sql("SELECT * FROM bot_suggestions WHERE id = ?")
      .get(id)
    return row && mapBotSuggestion(row)
  }

  list({
    agentProfileId,
    includeResolved,
  }: {
    agentProfileId?: string
    includeResolved?: boolean
  } = {}) {
    // A snapshot may hold a read transaction. Only the sweep persists expiry.
    const current = includeResolved
      ? "(status <> 'open' OR created_at >= ?)"
      : "status = 'open' AND created_at >= ?"
    return this.orchestrator
      .sql(`
      SELECT * FROM bot_suggestions WHERE ${current}
      ${agentProfileId === undefined ? "" : "AND agent_profile_id = ?"}
      ORDER BY created_at DESC, rowid DESC
    `)
      .all(
        suggestionExpiryCutoff(),
        ...(agentProfileId === undefined ? [] : [agentProfileId]),
      )
      .map(mapBotSuggestion)
  }

  expire() {
    const stale = this.orchestrator
      .sql(
        "SELECT 1 FROM bot_suggestions WHERE status = 'open' AND created_at < ? LIMIT 1",
      )
      .get(suggestionExpiryCutoff())
    if (!stale) return []
    return this.orchestrator.dispatch<BotSuggestion[]>({
      type: "bot_suggestion.expire",
    }).value
  }

  create(input: Input<"bot_suggestion.create">) {
    return this.orchestrator.dispatch<BotSuggestion>({
      ...input,
      type: "bot_suggestion.create",
    }).value
  }

  resolve(id: string, status: Exclude<BotSuggestion["status"], "open">) {
    return this.orchestrator.dispatch<BotSuggestion>({
      type: "bot_suggestion.resolve",
      id,
      status,
    }).value
  }
}

export class BotCheckInsRepo {
  constructor(private readonly orchestrator: Orchestrator) {}

  get(agentProfileId: string) {
    const row = this.orchestrator
      .sql("SELECT * FROM bot_check_ins WHERE agent_profile_id = ?")
      .get(agentProfileId)
    return row && mapBotCheckIn(row)
  }

  list() {
    return this.orchestrator
      .sql("SELECT * FROM bot_check_ins ORDER BY updated_at DESC, rowid DESC")
      .all()
      .map(mapBotCheckIn)
  }

  record(agentProfileId: string, patch: Input<"bot_check_in.record">["patch"]) {
    return this.orchestrator.dispatch<BotCheckInState>({
      type: "bot_check_in.record",
      agentProfileId,
      patch,
    }).value
  }
}
