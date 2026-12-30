import type { Logger } from "@heph/kernel"
import type { DaemonEventEnvelope, StoreDomainEvent } from "@heph/protocol"
import { DaemonEventEnvelopeSchema } from "@heph/protocol"
import { WebSocket } from "ws"

/**
 * Lift a committed store domain event into the broadcast envelope: the
 * envelope fields are copied 1:1, and `threadId`/`turnId` are promoted
 * to the top level from the payload snapshot where present. Tombstones
 * and workspace-level events leave them unset.
 */
export function toEnvelope(event: StoreDomainEvent): DaemonEventEnvelope {
  let threadId: string | undefined
  let turnId: string | undefined
  switch (event.type) {
    // The source thread is provenance. These updates belong to the
    // whole Bot or project, including views outside that conversation.
    case "memory_entry.upserted":
    case "memory_entry.deleted":
    case "bot_suggestion.upserted":
    case "bot_check_in.updated":
      break
    case "acp.hold_changed":
      threadId = event.payload.hold.threadId
      break
    case "thread.created":
    case "thread.updated": {
      const { thread } = event.payload
      threadId = thread.id
      break
    }
    case "turn.started":
    case "turn.updated":
    case "turn.completed": {
      const { turn } = event.payload
      threadId = turn.threadId
      turnId = turn.id
      break
    }
    case "turn_event.appended": {
      const { turnEvent } = event.payload
      turnId = turnEvent.turnId
      break
    }
    case "delivery.updated":
      threadId = event.payload.delivery.threadId
      break
    case "message.appended": {
      const { message } = event.payload
      threadId = message.threadId
      break
    }
    case "member_session.upserted": {
      const { memberSession } = event.payload
      threadId = memberSession.threadId
      break
    }
    case "decision_gate.updated":
    case "gate.raised":
    case "gate.resolved": {
      const { gate } = event.payload
      threadId = gate.threadId
      turnId = gate.turnId
      break
    }
    case "artifact.updated":
    case "artifact.attached": {
      const { artifactRef } = event.payload
      threadId = artifactRef.threadId
      turnId = artifactRef.turnId
      break
    }
    case "delegated_task.created":
    case "delegated_task.updated": {
      const { delegatedTask } = event.payload
      threadId = delegatedTask.parentThreadId
      break
    }
    case "delegated_question.updated":
    case "delegated_question.raised":
    case "delegated_question.answered": {
      const { delegatedQuestion } = event.payload
      threadId = delegatedQuestion.parentThreadId
      break
    }
    case "delegated_question.cancelled": {
      const { parentThreadId } = event.payload
      threadId = parentThreadId
      break
    }
    case "context_handoff.recorded":
    case "context_handoff.updated": {
      const { contextHandoff } = event.payload
      threadId = contextHandoff.threadId
      break
    }
    default:
      break
  }
  return DaemonEventEnvelopeSchema.parse({
    id: event.id,
    seq: event.seq,
    type: event.type,
    workspaceId: event.workspaceId,
    createdAt: event.createdAt,
    threadId,
    turnId,
    payload: event.payload,
  })
}

/** Fans committed domain events out to authenticated WS clients. */
export class WsHub {
  private readonly awaitingPong = new WeakSet<WebSocket>()
  private readonly sockets = new Set<WebSocket>()
  private heartbeat: ReturnType<typeof setInterval> | undefined

  constructor(private readonly logger: Logger) {}

  private remove(socket: WebSocket) {
    this.sockets.delete(socket)
    if (!this.sockets.size) {
      clearInterval(this.heartbeat)
      this.heartbeat = undefined
    }
  }
  add(socket: WebSocket): void {
    this.sockets.add(socket)
    socket.on("pong", () => this.awaitingPong.delete(socket))
    socket.on("close", () => {
      this.remove(socket)
    })
    socket.on("error", (error) => {
      this.logger("ws client error", error)
      this.remove(socket)
    })
    if (this.heartbeat === undefined) {
      this.heartbeat = setInterval(() => {
        for (const socket of this.sockets) {
          if (socket.readyState === WebSocket.OPEN) {
            if (this.awaitingPong.has(socket)) {
              this.remove(socket)
              socket.terminate()
              continue
            }
            this.awaitingPong.add(socket)
            socket.ping()
          }
        }
      }, 30_000)
      this.heartbeat.unref()
    }
  }

  publish(
    envelope:
      | DaemonEventEnvelope
      | { type: "plugins.themesChanged" }
      | {
          type: "settings.updated"
          effectiveSettings: unknown
          restartRequired: string[]
        },
  ): void {
    const raw = JSON.stringify(envelope)
    for (const socket of this.sockets) {
      if (socket.readyState === WebSocket.OPEN) {
        if (socket.bufferedAmount >= 4 * 1024 * 1024) {
          this.remove(socket)
          socket.terminate()
          continue
        }
        socket.send(raw)
      }
    }
  }

  close(): void {
    if (this.heartbeat !== undefined) {
      clearInterval(this.heartbeat)
      this.heartbeat = undefined
    }
    // Terminate immediately to avoid waiting for close frames,
    // e.g. on sockets whose TCP peer already went away.
    for (const socket of this.sockets) {
      socket.terminate()
    }
    this.sockets.clear()
  }
}
