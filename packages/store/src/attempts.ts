import {
  type ExecutionBinding,
  type MessageDelivery,
  reconcileExecution,
  type Turn,
} from "@heph/protocol"
import type { Orchestrator, Row } from "./orchestrator.js"

type LinkedAttempt = ExecutionBinding & {
  id: string
  threadId: string
  automationId: string | null
  startedAt: string | null
}

/** Called before the FK cascade removes all evidence needed by the pollers. */
export function settleDeletedThreadAttempts(
  store: Orchestrator,
  ids: string[],
  mapTurn: (row: Row) => Turn,
) {
  if (!ids.length) return
  const fields = `id, thread_id AS threadId, execution_agent_id AS executionAgentId,
    execution_message_id AS executionMessageId, execution_turn_id AS executionTurnId`
  const linked = "thread_id IN (SELECT value FROM json_each(:ids))"
  const attempts = store
    .sql(`
    SELECT ${fields}, automation_id AS automationId, started_at AS startedAt
      FROM automation_runs WHERE ${linked} AND status IN ('queued','running')
    UNION ALL
    SELECT ${fields}, NULL, NULL FROM work_todos
      WHERE ${linked} AND status = 'running' AND assignee_kind = 'agent'
  `)
    .all({ ":ids": JSON.stringify(ids) }) as unknown as LinkedAttempt[]
  const now = new Date().toISOString()
  for (const attempt of attempts) {
    const { threadId, executionTurnId, executionMessageId, id, automationId } =
      attempt
    const turns = store
      .sql(`SELECT * FROM turns WHERE thread_id = ?
      AND (id = ? OR trigger_message_id = ?) ORDER BY rowid`)
      .all(threadId, executionTurnId ?? null, executionMessageId ?? null)
      .map(mapTurn)
    const deliveries = store
      .sql(`SELECT payload FROM message_deliveries
      WHERE thread_id = ? AND json_extract(payload, '$.messageId') = ?`)
      .all(threadId, executionMessageId ?? null)
      .map((row) => JSON.parse(String(row.payload)) as MessageDelivery)
    const state = reconcileExecution(attempt, turns, deliveries)
    // Deletion makes any remaining queued or in-flight work non-resumable.
    const status =
      state?.status === "completed" || state?.status === "failed"
        ? state.status
        : "cancelled"
    if (!automationId) {
      store
        .sql(`UPDATE work_todos SET status = ?, execution_phase = NULL,
        updated_at = ? WHERE id = ?`)
        .run(status === "completed" ? "review" : status, now, id)
      continue
    }
    store
      .sql(`UPDATE automation_runs SET status = ?, finished_at = ?,
      execution_turn_id = COALESCE(?, execution_turn_id),
      model = COALESCE(?, model), error = COALESCE(?, error) WHERE id = ?`)
      .run(
        status,
        now,
        state?.turn?.id ?? null,
        state?.turn?.tokenUsage?.modelId ?? null,
        state?.error ?? null,
        id,
      )
    store
      .sql(`UPDATE automations SET last_status = ?, last_run_at = ?, updated_at = ?
      WHERE id = ? AND ? = (SELECT id FROM automation_runs
        WHERE automation_id = automations.id ORDER BY started_at DESC, rowid DESC LIMIT 1)`)
      .run(status, attempt.startedAt, now, automationId, id)
  }
}
