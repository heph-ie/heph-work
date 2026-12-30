import {
  isTurnTerminal,
  type MemberSession,
  type StoreDomainEvent,
  type Thread,
  type Turn,
} from "@heph/protocol"
import {
  mapMemberSession,
  now,
  type Orchestrator,
  type OutboxRecord,
  type Row,
  type StoreCommand,
} from "./orchestrator.js"

export interface SessionCommandContext {
  db: Orchestrator
  mustWorkspace(id: string): void
  mustAgent(id: string): void
  mustThread(id: string): Thread
  mustTurn(id: string): Turn
  insert(table: string, row: Record<string, string | number | null>): void
  event(
    type: StoreDomainEvent["type"],
    workspaceId: string,
    payload: Record<string, unknown>,
  ): StoreDomainEvent
  effectsOf(command: StoreCommand): OutboxRecord[]
}

export function projectMemberSessionStatus(
  db: Orchestrator,
  member: Pick<MemberSession, "threadId" | "agentProfileId">,
  fallback: MemberSession["status"],
): MemberSession["status"] {
  const activity = db
    .sql(`
    SELECT MAX(CASE WHEN t.status = 'waiting_gate' OR EXISTS (
      SELECT 1 FROM decision_gates g
      WHERE g.turn_id = t.id AND g.status = 'pending'
    ) THEN 2 ELSE 1 END) AS priority
    FROM turns t WHERE t.thread_id = ? AND t.agent_profile_id = ?
      AND t.status IN ('running', 'waiting_gate')
  `)
    .get(member.threadId, member.agentProfileId)
  if (activity?.priority === 2 || fallback === "waiting_gate")
    return "waiting_gate"
  if (activity?.priority === 1) return "running"
  return fallback
}

export function syncActivity(
  ctx: SessionCommandContext,
  session: MemberSession,
  workspaceId: string,
  fallback: MemberSession["status"] = "idle",
) {
  const { db } = ctx
  const status = projectMemberSessionStatus(db, session, fallback)
  if (session.status === status) return []
  const updatedAt = now()
  db.sql(
    "UPDATE member_sessions SET status = ?, updated_at = ? WHERE id = ?",
  ).run(status, updatedAt, session.id)
  return [
    ctx.event("member_session.upserted", workspaceId, {
      memberSession: { ...session, status, updatedAt },
    }),
  ]
}

export function mustMemberSession(db: Orchestrator, id: string): MemberSession {
  const row = db.sql("SELECT * FROM member_sessions WHERE id = ?").get(id)
  if (!row) {
    throw new Error(`member session ${id} not found`)
  }
  return mapMemberSession(row as Row)
}

export function mustNotFinished(turn: Turn): void {
  if (isTurnTerminal(turn.status)) {
    throw new Error(`turn already finished (${turn.status})`)
  }
}
