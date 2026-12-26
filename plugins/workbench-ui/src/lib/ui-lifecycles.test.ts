import { describe, expect, it } from "vitest"
import {
  startDraftReducer as draft,
  onboardingGateReducer as gate,
  type OnboardingGateState,
  type ScrollAnchorState,
  type StartDraftPhase,
  scrollAnchorReducer as scroll,
} from "./ui-lifecycles.js"

describe("onboarding", () => {
  const initial: OnboardingGateState = { phase: "unconfigured" }
  const snapshot = (
    workspaceCount: number | null,
    endpointKey: string | null = "a",
  ) => ({ type: "snapshot" as const, endpointKey, workspaceCount })
  const wizard = gate(initial, snapshot(0))
  it("waits for hydration and opens when the last workspace disappears", () => {
    const checking = gate(initial, snapshot(null))
    expect(checking).toEqual({ phase: "checking", endpointKey: "a" })
    const ready = gate(checking, snapshot(1))
    expect(ready).toEqual({
      phase: "ready",
      endpointKey: "a",
      dismissed: false,
    })
    expect(gate(ready, snapshot(0))).toEqual({
      phase: "onboarding",
      endpointKey: "a",
    })
  })
  it("keeps the wizard mounted through creation and reconnect until completion", () => {
    expect(gate(wizard, snapshot(1))).toBe(wizard)
    expect(gate(wizard, snapshot(null))).toBe(wizard)
    const completed = gate(wizard, { type: "complete", endpointKey: "a" })
    expect(completed).toEqual({
      phase: "ready",
      endpointKey: "a",
      dismissed: false,
    })
    expect(gate(completed, snapshot(0))).toEqual(wizard)
  })
  it("drops the latch on switch and ignores stale actions", () => {
    expect(gate(wizard, snapshot(null, null))).toEqual(initial)
    expect(gate(wizard, snapshot(1, "b")).phase).toBe("ready")
    for (const type of ["complete", "dismiss"] as const) {
      expect(gate(wizard, { type, endpointKey: "b" })).toBe(wizard)
      expect(gate(initial, { type, endpointKey: "a" })).toBe(initial)
    }
  })
  it("remembers a skip only for its endpoint", () => {
    const skipped = gate(wizard, { type: "dismiss", endpointKey: "a" })
    expect(skipped).toEqual({
      phase: "ready",
      endpointKey: "a",
      dismissed: true,
    })
    expect(gate(skipped, snapshot(0))).toBe(skipped)
    const other = gate(skipped, snapshot(0, "b"))
    expect(other).toEqual({ phase: "onboarding", endpointKey: "b" })
    expect(gate(other, { ...snapshot(0), dismissedEndpoint: "a" })).toEqual(
      skipped,
    )
  })
})

describe("draft materialization", () => {
  for (const phase of [
    "editing",
    "submitting",
    "partial_failure",
  ] satisfies StartDraftPhase[]) {
    it(`handles submit, retry, completion and reset from ${phase}`, () => {
      expect(draft(phase, { type: "submit" })).toBe("submitting")
      expect(draft(phase, { type: "reset" })).toBe("editing")
      const unlocked = phase === "submitting" ? "editing" : phase
      expect(draft(phase, { type: "posted" })).toBe(unlocked)
      expect(draft(phase, { type: "failed", channelCreated: false })).toBe(
        unlocked,
      )
      expect(draft(phase, { type: "failed", channelCreated: true })).toBe(
        phase === "submitting" ? "partial_failure" : phase,
      )
    })
  }
})

describe("scroll anchor", () => {
  for (const phase of ["anchored", "detached", "jumping"] as const) {
    const state: ScrollAnchorState = { phase }
    it(`handles intent and layout changes while ${phase}`, () => {
      expect(scroll(state, { type: "wheel_up" }).phase).toBe("detached")
      for (const type of [
        "thread_switched",
        "human_sent",
        "jump_clicked",
      ] as const)
        expect(scroll(state, { type }).phase).toBe("jumping")
      expect(scroll(state, { type: "content_changed" }).phase).toBe(
        phase === "detached" ? "detached" : "jumping",
      )
      expect(scroll(state, { type: "programmatic_settled" }).phase).toBe(
        phase === "detached" ? "detached" : "anchored",
      )
    })
    it(`respects direction and bottom threshold while ${phase}`, () => {
      const move = (up: boolean, nearBottom: boolean) =>
        scroll(state, { type: "scroll_moved", up, nearBottom }).phase
      expect(move(true, false)).toBe("detached")
      expect(move(false, false)).toBe(
        phase === "jumping" ? "jumping" : "detached",
      )
      expect(move(false, true)).toBe("anchored")
      expect(move(true, true)).toBe(
        phase === "detached" ? "detached" : "anchored",
      )
    })
  }
})
