import { assertNever } from "@heph/protocol"

export type OnboardingGateState =
  | { phase: "unconfigured" }
  | { phase: "checking"; endpointKey: string }
  | { phase: "onboarding"; endpointKey: string }
  | { phase: "ready"; endpointKey: string; dismissed: boolean }

type GateEvent =
  | {
      type: "snapshot"
      endpointKey: string | null
      workspaceCount: number | null
      dismissedEndpoint?: string | null
    }
  | { type: "dismiss"; endpointKey: string }
  | { type: "complete"; endpointKey: string }

export function onboardingGateReducer(
  state: OnboardingGateState,
  event: GateEvent,
): OnboardingGateState {
  const { endpointKey } = event
  switch (event.type) {
    case "snapshot": {
      if (endpointKey === null)
        return state.phase === "unconfigured"
          ? state
          : { phase: "unconfigured" }
      if (
        state.phase !== "unconfigured" &&
        state.endpointKey === endpointKey &&
        (state.phase === "onboarding" ||
          (state.phase === "ready" && state.dismissed))
      )
        return state
      if (event.dismissedEndpoint === endpointKey)
        return { phase: "ready", endpointKey, dismissed: true }
      if (state.phase !== "unconfigured" && state.endpointKey === endpointKey) {
        if (state.phase === "checking" && event.workspaceCount === null)
          return state
        if (
          state.phase === "ready" &&
          event.workspaceCount !== null &&
          event.workspaceCount > 0
        )
          return state
      }
      if (event.workspaceCount === null)
        return { phase: "checking", endpointKey }
      return event.workspaceCount === 0
        ? { phase: "onboarding", endpointKey }
        : { phase: "ready", endpointKey, dismissed: false }
    }
    case "dismiss":
    case "complete":
      return state.phase === "onboarding" && state.endpointKey === endpointKey
        ? { phase: "ready", endpointKey, dismissed: event.type === "dismiss" }
        : state
    default:
      return assertNever(event)
  }
}

export type StartDraftPhase = "editing" | "submitting" | "partial_failure"
export type DraftEvent =
  | { type: "submit" }
  | { type: "failed"; channelCreated: boolean }
  | { type: "posted" }
  | { type: "reset" }
export function startDraftReducer(
  state: StartDraftPhase,
  event: DraftEvent,
): StartDraftPhase {
  switch (event.type) {
    case "submit":
      return "submitting"
    case "failed":
      return state !== "submitting"
        ? state
        : event.channelCreated
          ? "partial_failure"
          : "editing"
    case "posted":
      return state === "submitting" ? "editing" : state
    case "reset":
      return "editing"
    default:
      return assertNever(event)
  }
}
