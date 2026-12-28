import type { DecisionGate, StoreDomainEvent } from "@heph/protocol"
import type { HephStore } from "@heph/store"
import { ResolutionWaiter } from "./resolution-waiter.js"

/**
 * Thrown when a pending question gate is cancelled (one-click Stop) or
 * dropped (service dispose) before a human resolution lands.
 */
export class GateCancelledError extends Error {
  constructor(readonly gateId: string) {
    super(`gate ${gateId} was cancelled before resolution`)
    this.name = "GateCancelledError"
  }
}

export interface GateServiceOptions {
  store: HephStore
  /**
   * Observer registration for gate lifecycle domain events — the kernel's
   * deliberately resolve-free `ctx.gates` seam. Pending question
   * resolvers settle from `gate.resolved` / `gate.cancelled` events
   * (emitted synchronously by the store orchestrator), never by polling.
   */
  registerHook: (hook: (event: StoreDomainEvent) => void) => () => void
}

/**
 * Unified "Needs you" decision-gate service (Task 10, Review Focus #1).
 *
 * Ownership boundary (BF-1): this service owns QUESTION-kind gates
 * (`ask_human_gate`) plus the unified human RPCs that resolve BOTH gate
 * kinds over `store.gates`. ACP permission gates are raised by
 * `@core/acp-runtime`'s client (`store.gates.raise` + domain-event wait)
 * and flow through the same resolution RPCs — channel-bus never raises a
 * permission gate, and nothing agent-reachable resolves any gate
 * (Red Line #4: the only actor is the hardcoded server-side "human").
 */
export class GateService {
  private readonly store: HephStore
  private readonly pending = new ResolutionWaiter<unknown>(
    (id) => new GateCancelledError(id),
  )
  private readonly unsubscribe: () => void

  constructor(options: GateServiceOptions) {
    this.store = options.store
    this.unsubscribe = options.registerHook((event) => {
      const payload = event.payload as {
        gate?: DecisionGate
        gateId?: string
      }
      if (event.type === "gate.resolved" && payload.gate) {
        const gate = payload.gate
        this.pending.resolve(gate.id, gate.resolution)
      } else if (event.type === "gate.cancelled" && payload.gateId) {
        const gateId = payload.gateId
        this.pending.reject(gateId, new GateCancelledError(gateId))
      }
    })
  }

  /**
   * Raises a structured agent question gate (`kind: "question"`) that
   * blocks the calling turn inside `Needs you` until resolved or
   * cancelled. Permission gates are NEVER raised here (BF-1).
   */
  raiseQuestionGate(input: {
    workspaceId: string
    threadId: string
    turnId?: string
    title: string
    payload?: unknown
  }): DecisionGate {
    return this.store.gates.raise({
      workspaceId: input.workspaceId,
      threadId: input.threadId,
      ...(input.turnId !== undefined ? { turnId: input.turnId } : {}),
      kind: "question",
      title: input.title,
      payload: input.payload ?? {},
    })
  }

  /**
   * Blocks until the gate is human-resolved (resolves with the
   * resolution payload) or cancelled (rejects with
   * `GateCancelledError`). Safe to call after the gate already settled.
   */
  awaitResolution(gateId: string): Promise<unknown> {
    const gate = this.store.gates.get(gateId)
    if (!gate) throw new Error(`gate ${gateId} not found`)
    if (gate.status === "resolved") return Promise.resolve(gate.resolution)
    if (gate.status === "cancelled") {
      return Promise.reject(new GateCancelledError(gateId))
    }
    return this.pending.wait(gateId)
  }

  /** All unresolved gates ("Needs you" queue), optionally per workspace. */
  listPending(workspaceId?: string): DecisionGate[] {
    return this.store.gates.listPending(workspaceId)
  }

  /** All gates filtered by workspace, status, and limit (newest first). */
  listGates(filter?: {
    workspaceId?: string
    status?: "pending" | "resolved" | "cancelled" | "all"
    limit?: number
  }): DecisionGate[] {
    return this.store.gates.list(filter)
  }

  /**
   * Human-only resolution. The `actor` argument is a defensive guard:
   * the human RPC schema omits it and the store orchestrator re-checks
   * it, so a forged non-human actor can never land (Red Line #4).
   * Resolution is traced into the thread ledger as a `gate_resolution`
   * message.
   */
  resolveGate(
    gateId: string,
    resolution: unknown,
    actor: string,
  ): DecisionGate {
    if (actor !== "human") {
      throw new Error("only a human actor may resolve a decision gate")
    }
    const resolved = this.store.gates.resolve(gateId, resolution, "human")
    const decision =
      resolution && typeof resolution === "object"
        ? (resolution as Record<string, unknown>)
        : {}
    const choice = decision.outcome
    const outcome =
      choice === "cancelled" || decision.cancelled === true
        ? "cancelled"
        : resolved.kind === "question"
          ? "answered"
          : decision.approved === true ||
              choice === "approved" ||
              choice === "allow_once" ||
              choice === "allow_always"
            ? "approved"
            : decision.approved === false ||
                choice === "rejected" ||
                choice === "reject_once" ||
                choice === "reject_always"
              ? "rejected"
              : "cancelled"
    this.store.messages.append({
      notice: {
        kind: "gate_resolved",
        gateId: resolved.id,
        gateKind: resolved.kind,
        outcome,
        summaryLabel: outcome,
      },
      threadId: resolved.threadId,
      authorType: "gate_resolution",
      authorLabel: "human",
      body: `Gate ${resolved.id} (${resolved.kind}) resolved: ${outcome}`,
    })
    return resolved
  }

  /** Cancels a pending gate; blocked `awaitResolution` callers reject. */
  cancelGate(gateId: string): boolean {
    return this.store.gates.cancel(gateId)
  }

  /** Rejects every still-pending question so no turn hangs on teardown. */
  dispose(): void {
    this.unsubscribe()
    this.pending.dispose()
  }
}
