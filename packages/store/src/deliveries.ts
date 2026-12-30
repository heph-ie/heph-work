import { randomUUID } from "node:crypto"
import type { DatabaseSync } from "node:sqlite"
import {
  type MessageDelivery,
  MessageDeliverySchema,
  resolveMentions,
  type Thread,
} from "@heph/protocol"
import { z } from "zod"
import type { Orchestrator } from "./orchestrator.js"
import { assertReplay, fingerprint } from "./request-fingerprint.js"

export const deliverySql = `
  CREATE TABLE message_deliveries (
    id TEXT PRIMARY KEY,
    thread_id TEXT NOT NULL REFERENCES threads(id) ON DELETE CASCADE,
    payload TEXT NOT NULL,
    status TEXT GENERATED ALWAYS AS (json_extract(payload,'$.status')) STORED,
    kind TEXT GENERATED ALWAYS AS (json_extract(payload,'$.kind')) STORED,
    position INTEGER GENERATED ALWAYS AS (json_extract(payload,'$.position')) STORED,
    request_id TEXT GENERATED ALWAYS AS (json_extract(payload,'$.requestId')) STORED,
    UNIQUE(thread_id, request_id)
  );
  CREATE INDEX delivery_queue ON message_deliveries(thread_id, status, position);
`

const id = z.string().min(1)
const enqueue = MessageDeliverySchema.omit({
  threadId: true,
  channelId: true,
  id: true,
  revision: true,
  position: true,
  mentionedAgentIds: true,
  status: true,
  createdAt: true,
  updatedAt: true,
  errorMessage: true,
})
export const DeliveryActionSchema = z.discriminatedUnion("op", [
  enqueue.extend({
    op: z.literal("enqueue"),
    originalRequest: z.record(z.string(), z.unknown()).optional(),
  }),
  z.object({
    op: z.literal("edit"),
    id,
    revision: z.int().positive(),
    body: id,
    attachments: z.array(id).optional(),
  }),
  z.object({ op: z.literal("reorder"), ids: z.array(id) }),
  z.object({ op: z.literal("cancel"), id }),
  z.object({ op: z.literal("promote"), id }),
  z.object({ op: z.enum(["claim", "pause", "resume", "discard", "recover"]) }),
  z.object({ op: z.literal("fetched"), turnId: id, ids: z.array(id).min(1) }),
  z.object({ op: z.literal("expired"), turnId: id }),
  z.object({ op: z.literal("dispatched"), id, turnId: id }),
  z.object({ op: z.literal("failed"), id, errorMessage: z.string() }),
])
type Action = z.infer<typeof DeliveryActionSchema>

function decode(row: Record<string, unknown>) {
  return MessageDeliverySchema.parse(JSON.parse(String(row.payload)))
}

function findRequest(db: DatabaseSync, threadId: string, requestId: string) {
  return db
    .prepare(
      `SELECT payload, request_fingerprint, request_field_hashes
       FROM message_deliveries WHERE thread_id=? AND request_id=?`,
    )
    .get(threadId, requestId)
}

function pending(db: DatabaseSync, threadId: string) {
  return db
    .prepare(
      "SELECT payload FROM message_deliveries WHERE thread_id=? AND status IN ('queued','paused','claimed') ORDER BY position,rowid",
    )
    .all(threadId)
    .map(decode)
}

function claimable(rows: MessageDelivery[]) {
  if (rows.some((row) => row.status === "claimed")) return
  const head = rows.find((row) => row.kind === "queue")
  return head?.status === "queued" ? head : undefined
}

export class DeliveriesRepo {
  constructor(
    private readonly db: DatabaseSync,
    private readonly orchestrator: Orchestrator,
  ) {}
  list(threadId: string) {
    return this.db
      .prepare(
        "SELECT payload FROM message_deliveries WHERE thread_id=? ORDER BY position,rowid",
      )
      .all(threadId)
      .map(decode)
  }
  find(threadId: string, requestId: string, originalRequest?: object) {
    const row = findRequest(this.db, threadId, requestId)
    if (row && originalRequest) assertReplay(row, fingerprint(originalRequest))
    return row && decode(row)
  }
  pending(threadId: string) {
    return pending(this.db, threadId)
  }
  canClaim(threadId: string) {
    return claimable(this.pending(threadId)) !== undefined
  }
  apply(threadId: string, action: Action) {
    return this.orchestrator.dispatch<MessageDelivery[]>({
      type: "delivery.apply",
      threadId,
      action,
    }).value
  }
  enqueue(
    threadId: string,
    input: z.infer<typeof enqueue>,
    originalRequest?: Record<string, unknown>,
  ) {
    return this.apply(threadId, { ...input, op: "enqueue", originalRequest })[0]
  }
  recover() {
    for (const row of this.db
      .prepare(
        "SELECT DISTINCT thread_id FROM message_deliveries WHERE status IN ('queued','claimed')",
      )
      .all()) {
      this.apply(String(row.thread_id), { op: "recover" })
    }
  }
}

/** Called only by Orchestrator inside the committing command transaction. */
export function applyDelivery(
  db: DatabaseSync,
  thread: Thread,
  action: Action,
) {
  const rows = pending(db, thread.id)
  const queue = rows.filter(
    (row) => row.kind === "queue" && row.status !== "claimed",
  )
  const now = new Date().toISOString()
  const changed: MessageDelivery[] = []
  const recipients = (
    body: string,
    pinned?: string[],
    delegationTargets?: MessageDelivery["delegationTargets"],
    previous?: MessageDelivery,
  ) => {
    if (!pinned?.length && !body.includes("@")) return []
    if (thread.relationshipToParent === "subagent") {
      if (pinned?.length) throw new Error("Delivery recipient unavailable")
      return []
    }
    const members = db
      .prepare(
        `SELECT a.id, a.name FROM channel_members m
         JOIN channels c ON c.id = m.channel_id
         JOIN agent_profiles a ON a.id = m.agent_id
         WHERE c.id = ? AND c.kind = 'channel' AND a.archived_at IS NULL
           AND (a.workspace_id IS NULL OR a.workspace_id = ?)`,
      )
      .all(thread.channelId, thread.workspaceId)
      .map((a) => ({ id: String(a.id), name: String(a.name) }))
    if (pinned?.some((id) => !members.some((agent) => agent.id === id)))
      throw new Error("Delivery recipient unavailable")
    const labels = delegationTargets?.flatMap((target) =>
      target.label ? [target.label] : [],
    )
    return resolveMentions(body, members, pinned, previous, labels).map(
      (a) => a.id,
    )
  }
  const save = (row: MessageDelivery, patch: Partial<MessageDelivery>) => {
    const next = MessageDeliverySchema.parse({
      ...row,
      ...patch,
      revision: row.revision + 1,
      updatedAt: now,
    })
    db.prepare("UPDATE message_deliveries SET payload=? WHERE id=?").run(
      JSON.stringify(next),
      row.id,
    )
    changed.push(next)
  }
  const result = { value: changed, changed }
  switch (action.op) {
    case "enqueue": {
      const previous = findRequest(db, thread.id, action.requestId)
      const hashes = fingerprint(action.originalRequest ?? action)
      if (previous) {
        assertReplay(previous, hashes)
        return { value: [decode(previous)], changed }
      }
      if (
        action.kind !== "queue" &&
        !db
          .prepare(
            "SELECT 1 FROM turns WHERE id=? AND thread_id=? AND status IN ('running','waiting_gate') AND agent_profile_id=?",
          )
          .get(action.turnId ?? null, thread.id, action.agentProfileId ?? null)
      )
        throw new Error("No matching active turn")
      if (
        (action.delegationTargets?.length ||
          action.targetWorkspaceId !== undefined) &&
        (action.kind !== "queue" || action.origin?.kind !== "human")
      )
        throw new Error("Only queued human messages can request delegation")
      const delivery = MessageDeliverySchema.parse({
        ...action,
        ...(action.kind === "queue"
          ? {
              mentionedAgentIds: recipients(
                action.body,
                action.pinnedAgentIds,
                action.delegationTargets,
              ),
            }
          : {}),
        id: randomUUID(),
        messageId: action.messageId ?? randomUUID(),
        threadId: thread.id,
        channelId: thread.channelId,
        status:
          action.kind === "queue" &&
          queue.some((item) => item.status === "paused")
            ? "paused"
            : "queued",
        revision: 1,
        position: (rows.at(-1)?.position ?? -1) + 1,
        createdAt: now,
        updatedAt: now,
      })
      db.prepare(
        `INSERT INTO message_deliveries(id,thread_id,payload,request_fingerprint,request_field_hashes)
         VALUES (?,?,?,?,?)`,
      ).run(
        delivery.id,
        thread.id,
        JSON.stringify(delivery),
        hashes.request_fingerprint,
        hashes.request_field_hashes,
      )
      changed.push(delivery)
      break
    }
    case "edit":
    case "cancel": {
      const row = queue.find((item) => item.id === action.id)
      if (!row) throw new Error("Delivery no longer pending")
      if (action.op === "cancel") save(row, { status: "cancelled" })
      else {
        if (row.revision !== action.revision)
          throw new Error("Stale delivery revision")
        save(row, {
          body: action.body,
          mentionedAgentIds: recipients(
            action.body,
            row.pinnedAgentIds,
            row.delegationTargets,
            row,
          ),
          attachments: action.attachments ?? row.attachments,
        })
      }
      break
    }
    case "promote": {
      const raw = db
        .prepare(
          "SELECT payload FROM message_deliveries WHERE thread_id=? AND id=?",
        )
        .get(thread.id, action.id)
      const row = raw && decode(raw)
      if (row?.status !== "expired") throw new Error("Expected an expired note")
      save(row, {
        kind: "queue",
        mentionedAgentIds: recipients(row.body, row.pinnedAgentIds),
        turnId: undefined,
        status: queue.some((item) => item.status === "paused")
          ? "paused"
          : "queued",
        position: (rows.at(-1)?.position ?? -1) + 1,
      })
      break
    }
    case "reorder": {
      const byId = new Map(queue.map((item) => [item.id, item]))
      if (
        action.ids.length !== queue.length ||
        new Set(action.ids).size !== queue.length
      )
        throw new Error("Queue changed")
      action.ids.forEach((id, position) => {
        const item = byId.get(id)
        if (!item) throw new Error("Queue changed")
        if (item.position !== position) save(item, { position })
      })
      break
    }
    case "claim": {
      const head = claimable(rows)
      if (head) save(head, { status: "claimed" })
      break
    }
    case "failed":
    case "dispatched": {
      const item = rows.find(
        (row) => row.id === action.id && row.status === "claimed",
      )
      if (!item) throw new Error("Delivery not claimed")
      save(
        item,
        action.op === "failed"
          ? { status: "failed", errorMessage: action.errorMessage }
          : { status: "dispatched", turnId: action.turnId },
      )
      break
    }
    case "fetched":
    case "expired": {
      const ids = action.op === "fetched" ? new Set(action.ids) : undefined
      for (const row of rows)
        if (
          row.kind !== "queue" &&
          row.status === "queued" &&
          row.turnId === action.turnId &&
          (!ids || ids.has(row.id))
        )
          save(row, { status: action.op })
      break
    }
    case "recover":
    case "pause":
      for (const row of rows) {
        if (
          row.status === "paused" ||
          (action.op === "pause" && row.status !== "queued")
        )
          continue
        if (row.kind === "queue") save(row, { status: "paused" })
        else if (action.op === "recover") save(row, { status: "expired" })
      }
      break
    case "resume":
    case "discard":
      for (const row of queue)
        if (row.status === "paused")
          save(row, { status: action.op === "resume" ? "queued" : "cancelled" })
      break
  }
  return result
}
