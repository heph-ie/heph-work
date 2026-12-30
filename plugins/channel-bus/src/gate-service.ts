import type {
  AgentToolCallerContext,
  AgentToolConfirmPresentation,
  RegisteredAgentTool,
} from "@heph/plugin-sdk/host"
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
 * Owns question and plugin tool gates. ACP raises its own permission
 * requests. Both paths share the same human-only resolution RPC.
 */
export class GateService {
  // The pool stops exposing a handle on disposal. Neither a new handle in
  // the same thread nor a re-registered plugin can inherit a grant.
  private grants = new WeakMap<object, WeakSet<RegisteredAgentTool>>()

  hasGrant(owner: object, spec: RegisteredAgentTool) {
    return this.grants.get(owner)?.has(spec) === true
  }

  grant(owner: object, spec: RegisteredAgentTool) {
    const allowed = this.grants.get(owner) ?? new WeakSet<RegisteredAgentTool>()
    allowed.add(spec)
    this.grants.set(owner, allowed)
  }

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
   * cancelled.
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

  async requestPluginPermission(
    caller: AgentToolCallerContext,
    presentation: AgentToolConfirmPresentation & {
      pluginId: string
      toolName: string
      allowSessionOption: boolean
    },
  ): Promise<{
    outcome: "approved" | "approve_session" | "rejected" | "cancelled"
    gateId?: string
  }> {
    const { workspaceId, threadId, turnId, signal } = caller
    if (!turnId) throw new Error("plugin permission requires an active turn")
    if (signal.aborted) return { outcome: "cancelled" }
    const gate = this.store.gates.raise({
      workspaceId,
      threadId,
      turnId,
      kind: "permission",
      title: presentation.title,
      payload: { ...presentation, source: "plugin_tool" },
    })
    const gateId = gate.id
    const cancel = () => {
      if (this.store.gates.get(gateId)?.status === "pending")
        this.cancelGate(gateId)
    }
    signal.addEventListener("abort", cancel, { once: true })
    try {
      if (signal.aborted) cancel()
      const resolution = await this.awaitResolution(gateId)
      if (signal.aborted) return { gateId, outcome: "cancelled" }
      const outcome =
        resolution && typeof resolution === "object" && "outcome" in resolution
          ? resolution.outcome
          : undefined
      if (
        outcome === "approved" ||
        (outcome === "approve_session" && presentation.allowSessionOption)
      ) {
        return { gateId, outcome }
      }
      return { gateId, outcome: "rejected" }
    } catch (error) {
      if (!(error instanceof GateCancelledError)) throw error
      cancel()
      return { gateId, outcome: "cancelled" }
    } finally {
      signal.removeEventListener("abort", cancel)
    }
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
    // The ACP observer can only resume the writer once its notice is durable.
    return this.store.orchestrator.transaction(() => {
      const resolved = this.store.gates.resolve(gateId, resolution, "human")
      this.appendResolution(resolved)
      return resolved
    })
  }

  private appendResolution(resolved: DecisionGate): void {
    const decision =
      resolved.resolution && typeof resolved.resolution === "object"
        ? (resolved.resolution as Record<string, unknown>)
        : {}
    const choice = decision.outcome
    const outcome =
      choice === "cancelled" || decision.cancelled === true
        ? "cancelled"
        : resolved.kind === "question"
          ? "answered"
          : decision.approved === true ||
              choice === "approved" ||
              choice === "approve_session" ||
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
  }

  /** Cancels a pending gate; blocked `awaitResolution` callers reject. */
  cancelGate(gateId: string): boolean {
    return this.store.gates.cancel(gateId)
  }

  /** Rejects every still-pending question so no turn hangs on teardown. */
  dispose(): void {
    this.grants = new WeakMap()
    this.unsubscribe()
    this.pending.dispose()
  }
}
