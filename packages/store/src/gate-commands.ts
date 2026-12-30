import { randomUUID } from "node:crypto"
import {
  type DecisionGate,
  DecisionGateSchema,
  isTurnExecuting,
  resolveAcpPermission,
  type StoreDomainEvent,
} from "@heph/protocol"
import {
  jstr,
  mapGate,
  now,
  type Row,
  type StoreCommand,
} from "./orchestrator.js"
import {
  mustMemberSession,
  mustNotFinished,
  type SessionCommandContext,
  syncActivity,
} from "./session-activity.js"

type Command = Extract<StoreCommand, { type: `gate.${string}` }>

export function applyGateCommand(ctx: SessionCommandContext, command: Command) {
  const { db } = ctx

  function syncGateActivity(gate: DecisionGate): StoreDomainEvent[] {
    if (!gate.turnId) return []
    const turn = ctx.mustTurn(gate.turnId)
    if (turn.threadId !== gate.threadId)
      throw new Error("gate turn belongs to a different thread")
    if (!isTurnExecuting(turn.status)) return []
    const events: StoreDomainEvent[] = []
    // Questions block the session too. Only permission gates change turn status.
    if (gate.kind === "permission") {
      const pending = db
        .sql(
          "SELECT 1 FROM decision_gates WHERE turn_id = ? AND kind = 'permission' AND status = 'pending' LIMIT 1",
        )
        .get(turn.id)
      const status = pending ? "waiting_gate" : "running"
      if (status !== turn.status) {
        db.sql("UPDATE turns SET status = ? WHERE id = ?").run(status, turn.id)
        events.push(
          ctx.event("turn.updated", gate.workspaceId, {
            turn: { ...turn, status },
          }),
        )
      }
    }
    events.push(
      ...syncActivity(
        ctx,
        mustMemberSession(db, turn.memberSessionId),
        gate.workspaceId,
      ),
    )
    return events
  }

  function mustGate(id: string): DecisionGate {
    const row = db.sql("SELECT * FROM decision_gates WHERE id = ?").get(id)
    if (!row) {
      throw new Error(`gate ${id} not found`)
    }
    return mapGate(row as Row)
  }

  switch (command.type) {
    case "gate.raise": {
      ctx.mustWorkspace(command.workspaceId)
      const thread = ctx.mustThread(command.threadId)
      if (thread.workspaceId !== command.workspaceId) {
        throw new Error("thread does not belong to the workspace")
      }
      if (command.turnId) {
        const owner = ctx.mustTurn(command.turnId)
        if (owner.threadId !== thread.id)
          throw new Error("gate turn belongs to a different thread")
        mustNotFinished(owner)
      }
      const gate = DecisionGateSchema.parse({
        id: randomUUID(),
        workspaceId: command.workspaceId,
        threadId: thread.id,
        turnId: command.turnId,
        kind: command.kind,
        status: "pending",
        title: command.title,
        payload: command.payload,
        createdAt: now(),
      })
      ctx.insert("decision_gates", {
        id: gate.id,
        workspace_id: gate.workspaceId,
        thread_id: gate.threadId,
        turn_id: gate.turnId ?? null,
        kind: gate.kind,
        status: gate.status,
        title: gate.title,
        payload: jstr(gate.payload) ?? "null",
        resolution: null,
        resolved_by: null,
        created_at: gate.createdAt,
        resolved_at: gate.resolvedAt ?? null,
      })
      return {
        value: gate,
        events: [
          ...syncGateActivity(gate),
          ctx.event("gate.raised", gate.workspaceId, { gate }),
        ],
        effects: ctx.effectsOf(command),
      }
    }
    case "gate.resolve": {
      const gate = mustGate(command.gateId)
      if (command.actor !== "human") {
        throw new Error("only a human actor may resolve a decision gate")
      }
      if (gate.status !== "pending") {
        throw new Error(`gate is not pending (status: ${gate.status})`)
      }
      const resolution = resolveAcpPermission(gate, command.resolution)
      db.sql(
        `UPDATE decision_gates
             SET status = 'resolved', resolution = ?, resolved_by = 'human',
                 resolved_at = ?
           WHERE id = ?`,
      ).run(jstr(resolution) ?? "null", now(), gate.id)
      const resolved = mustGate(gate.id)
      return {
        value: resolved,
        events: [
          ...syncGateActivity(gate),
          ctx.event("gate.resolved", gate.workspaceId, { gate: resolved }),
        ],
        effects: ctx.effectsOf(command),
      }
    }
    case "gate.cancel": {
      const gate = mustGate(command.gateId)
      if (gate.status !== "pending") {
        throw new Error(`gate is not pending (status: ${gate.status})`)
      }
      db.sql("UPDATE decision_gates SET status = 'cancelled' WHERE id = ?").run(
        gate.id,
      )
      return {
        value: true,
        events: [
          ...syncGateActivity(gate),
          ctx.event("gate.cancelled", gate.workspaceId, { gateId: gate.id }),
        ],
        effects: ctx.effectsOf(command),
      }
    }
  }
}
