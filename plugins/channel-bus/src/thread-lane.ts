import type { AgentProfile, Message, PermissionPolicy } from "@heph/protocol"
import type { QueuedWakeItem } from "./delegation-reactors.js"

export type ManagedWake = QueuedWakeItem & { handoffVersion: number }

export interface QueuedDispatchIntent {
  ceiling?: PermissionPolicy
  message: Message
  requireApproval?: boolean
  lead: AgentProfile
  rootRequestId: string
}

export class ThreadLane {
  readonly busyTurns = new Set<string>()
  queuedIntents: QueuedDispatchIntent[] = []
  queuedWakes: ManagedWake[] = []
  steeringNotes: Message[] = []
  stopEpoch = 0
  drainPhase: "idle" | "claiming" | "dispatching" | "stopping" = "idle"
  private rerunRequested = false

  release(id: string, epoch: number) {
    if (epoch === this.stopEpoch) this.busyTurns.delete(id)
  }

  beginStop() {
    this.busyTurns.clear()
    this.queuedIntents = []
    this.queuedWakes = []
    this.steeringNotes = []
    this.drainPhase = "stopping"
    this.rerunRequested = false
    return ++this.stopEpoch
  }

  finishStop(epoch: number) {
    if (epoch !== this.stopEpoch || this.drainPhase !== "stopping") return false
    this.drainPhase = "idle"
    return true
  }

  deferDrain() {
    if (this.drainPhase === "idle") return false
    this.rerunRequested = true
    return true
  }

  beginClaim() {
    this.drainPhase = "claiming"
    this.rerunRequested = false
  }

  beginDispatch(epoch: number) {
    if (epoch !== this.stopEpoch || this.drainPhase !== "claiming") return false
    this.drainPhase = "dispatching"
    return true
  }

  finishDrain(epoch: number, stalled: boolean) {
    if (epoch !== this.stopEpoch) return false
    this.drainPhase = "idle"
    const retry = this.rerunRequested || !stalled
    this.rerunRequested = false
    return retry
  }
}

export class ThreadLanes {
  private readonly lanes = new Map<string, ThreadLane>()

  get(threadId: string) {
    let lane = this.lanes.get(threadId)
    if (!lane) {
      lane = new ThreadLane()
      this.lanes.set(threadId, lane)
    }
    return lane
  }

  invalidateAll() {
    // Keep the epoch counters until outstanding callbacks release the engine.
    for (const lane of this.lanes.values()) lane.beginStop()
  }
}
