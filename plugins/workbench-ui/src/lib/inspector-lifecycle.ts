import type { InspectorState } from "../routes.js"

// Files and diff are plugin selections, resolved by the resource registry.
export type InspectorSurface =
  | NonNullable<InspectorState>
  | {
      kind: "plugin"
      selection: { tabId: string; params?: Record<string, unknown> }
    }

type InspectorLifecycle =
  | { phase: "closed"; surface: null; generation: number }
  | {
      phase: "opening" | "visible" | "closing"
      surface: InspectorSurface
      generation: number
    }

export function initialInspector(
  surface: InspectorSurface | null,
): InspectorLifecycle {
  return surface
    ? { phase: "visible", surface, generation: 0 }
    : { phase: "closed", surface: null, generation: 0 }
}

export function inspectorReducer(
  state: InspectorLifecycle,
  event:
    | { type: "select"; surface: InspectorSurface | null }
    | { type: "settled"; generation: number },
): InspectorLifecycle {
  if (event.type === "settled") {
    if (state.generation !== event.generation) return state
    if (state.phase === "opening") return { ...state, phase: "visible" }
    if (state.phase === "closing")
      return { phase: "closed", surface: null, generation: state.generation }
    return state
  }
  const { surface } = event
  const generation = state.generation + 1
  if (state.phase === "closed" || state.phase === "closing") {
    return surface ? { phase: "opening", surface, generation } : state
  }
  if (!surface) return { phase: "closing", surface: state.surface, generation }
  // Changing tabs does not restart an in-progress width transition.
  return surface === state.surface ? state : { ...state, surface }
}
