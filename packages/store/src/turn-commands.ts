import { randomUUID } from "node:crypto"
import {
  type StoreDomainEvent,
  type TurnEvent,
  TurnEventSchema,
  TurnSchema,
} from "@heph/protocol"
import { compactSettledEvents } from "./maintenance.js"
import { jstr, now, type Row, type StoreCommand } from "./orchestrator.js"
import {
  mustMemberSession,
  mustNotFinished,
  projectMemberSessionStatus,
  type SessionCommandContext,
  syncActivity,
} from "./session-activity.js"

type Command = Extract<
  StoreCommand,
  { type: `turn.${string}` | "turn_event.append" }
>

export function applyTurnCommand(ctx: SessionCommandContext, command: Command) {
  const { db } = ctx

  function appendTurnEvent(
    turnId: string,
    input: { parentId?: string; kind: TurnEvent["kind"]; payload?: unknown },
  ): TurnEvent {
    const sequence = Number(
      (
        db
          .sql(
            "SELECT COALESCE(MAX(sequence), -1) + 1 AS next FROM turn_events WHERE turn_id = ?",
          )
          .get(turnId) as Row
      ).next,
    )
    const event = TurnEventSchema.parse({
      id: randomUUID(),
      turnId,
      parentId: input.parentId,
      sequence,
      kind: input.kind,
      payload: input.payload,
      createdAt: now(),
    })
    ctx.insert("turn_events", {
      id: event.id,
      turn_id: event.turnId,
      parent_id: event.parentId ?? null,
      sequence: event.sequence,
      kind: event.kind,
      payload: jstr(event.payload) ?? "null",
      created_at: event.createdAt,
    })
    return event
  }

  switch (command.type) {
    case "turn.start": {
      db.assertThreadAcceptingWork(command.threadId)
      const thread = ctx.mustThread(command.threadId)
      const session = mustMemberSession(db, command.memberSessionId)
      if (session.threadId !== thread.id) {
        throw new Error("member session does not belong to the thread")
      }
      if (
        command.agentProfileId !== undefined &&
        command.agentProfileId !== session.agentProfileId
      )
        throw new Error("member session does not belong to the agent")
      db.requireAvailableAgent(session.agentProfileId, thread.workspaceId)
      const turn = TurnSchema.parse({
        id: randomUUID(),
        threadId: thread.id,
        memberSessionId: session.id,
        agentProfileId: session.agentProfileId,
        triggerMessageId: command.triggerMessageId,
        triggerSequence: command.triggerSequence ?? 0,
        status: "running",
        handedOff: false,
        createdAt: now(),
      })
      // A writer reserves its turn before the path lock. Project existing
      // owners now and admit this writer on session open after acquisition.
      const activity = command.awaitingWriteLock
        ? syncActivity(ctx, session, thread.workspaceId, session.status)
        : undefined
      ctx.insert("turns", {
        id: turn.id,
        thread_id: turn.threadId,
        member_session_id: turn.memberSessionId,
        agent_profile_id: turn.agentProfileId,
        trigger_message_id: turn.triggerMessageId ?? null,
        trigger_sequence: turn.triggerSequence,
        status: turn.status,
        completed_reply: turn.completedReply ?? null,
        handed_off: turn.handedOff ? 1 : 0,
        token_usage: jstr(turn.tokenUsage),
        duration_ms: turn.durationMs ?? null,
        artifact_ids: jstr(turn.artifactIds),
        created_at: turn.createdAt,
        completed_at: turn.completedAt ?? null,
      })
      return {
        value: turn,
        events: [
          ...(activity ?? syncActivity(ctx, session, thread.workspaceId)),
          ctx.event("turn.started", thread.workspaceId, { turn }),
        ],
        effects: ctx.effectsOf(command),
      }
    }
    case "turn.complete":
    case "turn.fail":
    case "turn.cancel": {
      const turn = ctx.mustTurn(command.turnId)
      mustNotFinished(turn)
      const thread = ctx.mustThread(turn.threadId)
      const events: StoreDomainEvent[] = []
      const timestamp = now()
      db.dispatch({
        type: "delivery.apply",
        threadId: thread.id,
        action: { op: "expired", turnId: turn.id },
      })
      if (command.type !== "turn.complete") {
        db.dispatch({
          type: "delivery.apply",
          threadId: thread.id,
          action: { op: "pause" },
        })
      }
      const completion = command.type === "turn.complete" ? command : undefined
      const status = completion
        ? "completed"
        : command.type === "turn.fail"
          ? "failed"
          : "cancelled"
      if (completion) {
        db.sql(
          `UPDATE turns SET completed_reply = ?, token_usage = ?,
                 duration_ms = ?, artifact_ids = ? WHERE id = ?`,
        ).run(
          completion.completedReply ?? null,
          jstr(completion.tokenUsage),
          completion.durationMs ?? null,
          jstr(completion.artifactIds),
          turn.id,
        )
      }
      if (command.type === "turn.fail" && command.message !== undefined) {
        const failed = appendTurnEvent(turn.id, {
          kind: "error",
          payload: { message: command.message },
        })
        events.push(
          ctx.event("turn_event.appended", thread.workspaceId, {
            turnEvent: failed,
          }),
        )
      }
      db.sql(
        `UPDATE turns SET status = ?, completed_at = ?, compaction_cursor = ''
           WHERE id = ?`,
      ).run(status, timestamp, turn.id)
      compactSettledEvents(db, turn.id)
      // Settle every owner at once. Individual gate resolutions would
      // transiently resume the member while cancelling the last gate.
      const gates = db
        .sql(
          `UPDATE decision_gates SET status = 'cancelled', resolved_at = ?
           WHERE turn_id = ? AND status = 'pending' RETURNING id`,
        )
        .all(timestamp, turn.id)
      for (const gate of gates) {
        events.push(
          ctx.event("gate.cancelled", thread.workspaceId, {
            gateId: gate.id,
          }),
        )
      }
      const currentStatus = mustMemberSession(db, turn.memberSessionId).status
      const terminalStatus =
        currentStatus === "stopped" || currentStatus === "error"
          ? currentStatus
          : "idle"
      db.sql(
        `UPDATE member_sessions SET
             status = ?,
             last_seen_sequence = MAX(last_seen_sequence, ?),
             pending_fork_prefix = CASE WHEN pending_fork_prefix = ?
               THEN '' ELSE pending_fork_prefix END,
             updated_at = ? WHERE id = ?`,
      ).run(
        projectMemberSessionStatus(
          db,
          turn,
          status === "failed" ? "error" : terminalStatus,
        ),
        completion?.lastSeenSequence ?? 0,
        completion?.clearPendingForkPrefix ?? null,
        timestamp,
        turn.memberSessionId,
      )
      const finished = ctx.mustTurn(turn.id)
      events.push(
        ctx.event("member_session.upserted", thread.workspaceId, {
          memberSession: mustMemberSession(db, turn.memberSessionId),
        }),
        ctx.event("turn.completed", thread.workspaceId, {
          turn: finished,
          ...(command.type === "turn.fail" ? { error: command.message } : {}),
        }),
      )
      return { value: finished, events, effects: ctx.effectsOf(command) }
    }
    case "turn.claimHandoff": {
      const turn = ctx.mustTurn(command.turnId)
      const result = db
        .sql("UPDATE turns SET handed_off = 1 WHERE id = ? AND handed_off = 0")
        .run(turn.id)
      return {
        value: Number(result.changes) === 1,
        events: [],
        effects: ctx.effectsOf(command),
      }
    }
    case "turn_event.append": {
      const turn = ctx.mustTurn(command.turnId)
      const event = appendTurnEvent(turn.id, command)
      const thread = ctx.mustThread(turn.threadId)
      return {
        value: event,
        events: [
          ctx.event("turn_event.appended", thread.workspaceId, {
            turnEvent: event,
          }),
        ],
        effects: ctx.effectsOf(command),
      }
    }
  }
}
