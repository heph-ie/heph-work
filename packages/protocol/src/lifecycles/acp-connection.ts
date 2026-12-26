import {
  accept,
  assertNever,
  ignore,
  reject,
  type Transition,
} from "../lifecycle.js"
export type AcpForegroundPhase =
  | { phase: "idle" }
  | { phase: "running"; generation: number }
  | { phase: "cancelling"; generation: number }
export type AcpBackgroundPhase =
  | { phase: "none" }
  | { phase: "active"; toolIds: readonly string[]; since: number }
export type AcpConnectionLifecycleState =
  | {
      phase: "live"
      generation: number
      foreground: AcpForegroundPhase
      background: AcpBackgroundPhase
      pendingGateIds: readonly string[]
      lastActivityAt: number
      lastKeepaliveAt: number
    }
  | { phase: "closed"; generation: number }

export type AcpConnectionAction =
  | { type: "turn_started"; now: number }
  | { type: "turn_finished"; now: number; generation: number }
  | { type: "turn_failed"; now: number; generation: number }
  | { type: "turn_cancelled"; generation: number }
  | { type: "background_started"; toolId: string; now: number }
  | { type: "background_finished"; toolId: string; now: number }
  | { type: "gate_raised"; gateId: string }
  | { type: "gate_settled"; gateId: string }
  | { type: "touch_activity"; now: number }
  | { type: "touch_keepalive"; now: number }
  | { type: "close" }

export function reduceAcpConnection(
  state: AcpConnectionLifecycleState,
  action: AcpConnectionAction,
): Transition<AcpConnectionLifecycleState> {
  if (state.phase === "closed")
    return ignore(action.type === "close" ? "duplicate" : "stale")
  const { foreground, background, pendingGateIds } = state
  switch (action.type) {
    case "close":
      return accept({ phase: "closed", generation: state.generation })
    case "turn_started": {
      if (foreground.phase !== "idle") return reject("turn already active")
      const generation = state.generation + 1
      return accept({
        ...state,
        generation,
        foreground: { phase: "running", generation },
        lastActivityAt: action.now,
      })
    }
    case "turn_cancelled":
    case "turn_finished":
    case "turn_failed":
      if (action.generation !== state.generation) return ignore("stale")
      if (foreground.phase === "idle") return ignore("duplicate")
      if (action.type === "turn_cancelled") {
        if (foreground.phase === "cancelling") return ignore("duplicate")
        return accept({
          ...state,
          foreground: { phase: "cancelling", generation: action.generation },
        })
      }
      return accept({
        ...state,
        foreground: { phase: "idle" },
        lastActivityAt: action.now,
        background:
          background.phase === "active"
            ? { ...background, since: action.now }
            : background,
      })
    case "background_started":
    case "background_finished": {
      const ids = background.phase === "active" ? background.toolIds : []
      const starting = action.type === "background_started"
      if (ids.includes(action.toolId) === starting) return ignore("duplicate")
      const toolIds = starting
        ? [...ids, action.toolId]
        : ids.filter((id) => id !== action.toolId)
      return accept({
        ...state,
        lastActivityAt: action.now,
        background: toolIds.length
          ? {
              phase: "active",
              toolIds,
              since:
                background.phase === "active" ? background.since : action.now,
            }
          : { phase: "none" },
      })
    }
    case "gate_raised":
    case "gate_settled": {
      const raising = action.type === "gate_raised"
      if (pendingGateIds.includes(action.gateId) === raising)
        return ignore("duplicate")
      return accept({
        ...state,
        pendingGateIds: raising
          ? [...pendingGateIds, action.gateId]
          : pendingGateIds.filter((id) => id !== action.gateId),
      })
    }
    case "touch_activity":
      return accept({ ...state, lastActivityAt: action.now })
    case "touch_keepalive":
      return accept({ ...state, lastKeepaliveAt: action.now })
    default:
      return assertNever(action)
  }
}

export function projectAcpHandleStatus(
  state: AcpConnectionLifecycleState,
): "connected" | "running" | "held" | "closed" {
  if (state.phase === "closed") return "closed"
  if (state.foreground.phase !== "idle") return "running"
  return state.background.phase === "active" ? "held" : "connected"
}
export function projectMemberSessionStatus(
  state: AcpConnectionLifecycleState,
): "idle" | "running" | "waiting_gate" | "stopped" {
  if (state.phase === "closed") return "stopped"
  if (state.pendingGateIds.length) return "waiting_gate"
  return state.foreground.phase === "idle" ? "idle" : "running"
}
export function isAcpConnectionReapable(
  state: AcpConnectionLifecycleState,
  opts: {
    now: number
    idleTimeoutMs: number
    keepaliveRecencyMs: number
    maxBackgroundHoldMs: number
    hasExternalPendingGate: boolean
  },
): boolean {
  if (state.phase === "closed") return true
  return (
    state.foreground.phase === "idle" &&
    !state.pendingGateIds.length &&
    !opts.hasExternalPendingGate &&
    opts.now - state.lastActivityAt > opts.idleTimeoutMs &&
    opts.now - state.lastKeepaliveAt > opts.keepaliveRecencyMs &&
    (state.background.phase === "none" ||
      opts.now - state.background.since >= opts.maxBackgroundHoldMs)
  )
}
