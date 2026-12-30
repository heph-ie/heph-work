import { randomUUID } from "node:crypto"
import { type MemberSession, MemberSessionSchema } from "@heph/protocol"
import {
  jstr,
  mapMemberSession,
  now,
  type Row,
  type StoreCommand,
} from "./orchestrator.js"
import {
  mustMemberSession,
  projectMemberSessionStatus,
  type SessionCommandContext,
} from "./session-activity.js"

type Command = Extract<StoreCommand, { type: `member_session.${string}` }>

export function applySessionCommand(
  ctx: SessionCommandContext,
  command: Command,
) {
  const { db } = ctx

  switch (command.type) {
    case "member_session.upsert": {
      const thread = ctx.mustThread(command.threadId)
      ctx.mustAgent(command.agentProfileId)
      const existingRow = db
        .sql(
          "SELECT * FROM member_sessions WHERE thread_id = ? AND agent_profile_id = ?",
        )
        .get(thread.id, command.agentProfileId)
      let session: MemberSession
      if (existingRow) {
        const current = mapMemberSession(existingRow as Row)
        session = MemberSessionSchema.parse({
          ...current,
          contextUsage:
            command.acpSessionId !== undefined &&
            command.acpSessionId !== current.acpSessionId
              ? undefined
              : current.contextUsage,
          ...(command.acpSessionId !== undefined
            ? { acpSessionId: command.acpSessionId }
            : {}),
          status: projectMemberSessionStatus(
            db,
            current,
            command.status ?? current.status,
          ),
          lastSeenSequence: Math.max(
            current.lastSeenSequence,
            command.lastSeenSequence ?? current.lastSeenSequence,
          ),
          stoppedThroughSequence: Math.max(
            current.stoppedThroughSequence,
            command.stoppedThroughSequence ?? current.stoppedThroughSequence,
          ),
          ...(command.pendingForkPrefix !== undefined
            ? { pendingForkPrefix: command.pendingForkPrefix }
            : {}),
          needsSessionReset: current.needsSessionReset ?? false,
          updatedAt: now(),
        })
        // In-place update: an INSERT OR REPLACE would implicitly delete the
        // parent row that turns.member_session_id references.
        db.sql(
          `UPDATE member_sessions
               SET acp_session_id = ?, status = ?, last_seen_sequence = ?,
                   stopped_through_sequence = ?, pending_fork_prefix = ?, context_usage = ?,
                   updated_at = ?
             WHERE id = ?`,
        ).run(
          session.acpSessionId ?? null,
          session.status,
          session.lastSeenSequence,
          session.stoppedThroughSequence,
          session.pendingForkPrefix ?? null,
          jstr(session.contextUsage),
          session.updatedAt,
          session.id,
        )
      } else {
        session = MemberSessionSchema.parse({
          id: randomUUID(),
          threadId: thread.id,
          agentProfileId: command.agentProfileId,
          acpSessionId: command.acpSessionId,
          status: command.status ?? "idle",
          lastSeenSequence: command.lastSeenSequence ?? 0,
          stoppedThroughSequence: command.stoppedThroughSequence ?? 0,
          pendingForkPrefix: command.pendingForkPrefix,
          needsSessionReset: false,
          createdAt: now(),
          updatedAt: now(),
        })
        ctx.insert("member_sessions", {
          id: session.id,
          thread_id: session.threadId,
          agent_profile_id: session.agentProfileId,
          acp_session_id: session.acpSessionId ?? null,
          status: session.status,
          last_seen_sequence: session.lastSeenSequence,
          stopped_through_sequence: session.stoppedThroughSequence,
          pending_fork_prefix: session.pendingForkPrefix ?? null,
          needs_session_reset: 0,
          created_at: session.createdAt,
          updated_at: session.updatedAt,
        })
      }
      return {
        value: session,
        events: [
          ctx.event("member_session.upserted", thread.workspaceId, {
            memberSession: session,
          }),
        ],
        effects: ctx.effectsOf(command),
      }
    }
    case "member_session.update_context_usage": {
      const current = mustMemberSession(db, command.memberSessionId)
      const { used, size } = command.contextUsage
      if (
        current.contextUsage?.used === used &&
        current.contextUsage.size === size
      )
        return {
          value: current,
          events: [],
          effects: ctx.effectsOf(command),
        }
      const thread = ctx.mustThread(current.threadId)
      const updatedAt = now()
      const contextUsage = { ...command.contextUsage, updatedAt }
      db.sql(
        "UPDATE member_sessions SET context_usage = ?, updated_at = ? WHERE id = ?",
      ).run(jstr(contextUsage), updatedAt, current.id)
      const memberSession = { ...current, contextUsage, updatedAt }
      return {
        value: memberSession,
        events: [
          ctx.event("member_session.upserted", thread.workspaceId, {
            memberSession,
          }),
        ],
        effects: ctx.effectsOf(command),
      }
    }
    case "member_session.remove": {
      const session = mustMemberSession(db, command.id)
      db.sql("DELETE FROM member_sessions WHERE id = ?").run(session.id)
      return {
        value: session.id,
        events: [
          ctx.event("member_session.removed", session.threadId, {
            memberSessionId: session.id,
          }),
        ],
        effects: ctx.effectsOf(command),
      }
    }
    case "member_session.markPendingForkPrefix": {
      const rows = db
        .sql(
          "SELECT * FROM member_sessions WHERE thread_id = ? AND agent_profile_id = ?",
        )
        .all(command.threadId, command.agentProfileId)
      if (rows.length === 0) {
        throw new Error("member session not found")
      }
      const current = mapMemberSession(rows[0] as Row)
      db.sql(
        "UPDATE member_sessions SET pending_fork_prefix = ?, updated_at = ? WHERE id = ?",
      ).run(command.prefix, now(), current.id)
      const session = mustMemberSession(db, current.id)
      return {
        value: session,
        events: [
          ctx.event("member_session.upserted", session.threadId, {
            memberSession: session,
          }),
        ],
        effects: ctx.effectsOf(command),
      }
    }
    case "member_session.advanceStoppedThrough": {
      const thread = ctx.mustThread(command.threadId)
      const targets = db
        .sql(
          "SELECT id FROM member_sessions WHERE thread_id = ? AND stopped_through_sequence < ?",
        )
        .all(thread.id, command.sequence)
      for (const row of targets) {
        db.sql(
          "UPDATE member_sessions SET stopped_through_sequence = ?, updated_at = ? WHERE id = ?",
        ).run(command.sequence, now(), String((row as Row).id))
      }
      const events = targets.map((row) =>
        ctx.event("member_session.upserted", thread.workspaceId, {
          memberSession: mustMemberSession(db, String((row as Row).id)),
        }),
      )
      return {
        value: targets.length,
        events,
        effects: ctx.effectsOf(command),
      }
    }
    case "member_session.clearAppliedPersona": {
      const current = mustMemberSession(db, command.id)
      const thread = ctx.mustThread(current.threadId)
      // Preserve any independent reset requested while the prompt was running.
      db.sql(
        `UPDATE member_sessions SET applied_persona_hash = NULL,
             context_usage = CASE WHEN ? AND needs_session_reset THEN NULL ELSE context_usage END,
             needs_session_reset = CASE WHEN ? THEN 0 ELSE needs_session_reset END,
             updated_at = ? WHERE id = ?`,
      ).run(
        Number(command.resetFulfilled),
        Number(command.resetFulfilled),
        now(),
        current.id,
      )
      const session = mustMemberSession(db, current.id)
      return {
        value: session,
        events: [
          ctx.event("member_session.upserted", thread.workspaceId, {
            memberSession: session,
          }),
        ],
        effects: ctx.effectsOf(command),
      }
    }
    case "member_session.markPersonaApplied": {
      const thread = ctx.mustThread(command.threadId)
      const row = db
        .sql(
          "SELECT * FROM member_sessions WHERE thread_id = ? AND agent_profile_id = ?",
        )
        .get(command.threadId, command.agentProfileId)
      if (!row) {
        throw new Error("member session not found")
      }
      const current = mapMemberSession(row as Row)
      db.sql(
        `UPDATE member_sessions
             SET needs_session_reset = 0,
                 context_usage = CASE WHEN needs_session_reset THEN NULL ELSE context_usage END,
                 applied_persona_hash = ?,
                 updated_at = ?
           WHERE id = ?`,
      ).run(command.personaHash, now(), current.id)
      const session = mustMemberSession(db, current.id)
      return {
        value: session,
        events: [
          ctx.event("member_session.upserted", thread.workspaceId, {
            memberSession: session,
          }),
        ],
        effects: ctx.effectsOf(command),
      }
    }
  }
}
