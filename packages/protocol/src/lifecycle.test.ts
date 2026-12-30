import { describe, expect, it } from "vitest"
import {
  type AcpConnectionAction,
  type AcpConnectionLifecycleState,
  accept,
  assertNever,
  type DelegatedTaskStatus,
  delegatedTaskToLifecycleState,
  ignore,
  isAcpConnectionReapable,
  isTerminalDelegatedTaskStatus,
  type OutboxStatus,
  projectAcpHandleStatus,
  projectMemberSessionStatus,
  reduceAcpConnection,
  reduceDelegatedTask,
  reject,
  type Transition,
  transitionOutbox,
} from "./index.js"

function accepted<S>(result: Transition<S>): S {
  if (result.kind !== "accepted") throw new Error(result.reason)
  expect(result.effects).toEqual([])
  return result.state
}
it("returns explicit outcomes and guards unreachable branches", () => {
  expect(accept(1, ["notify"])).toEqual({
    kind: "accepted",
    state: 1,
    effects: ["notify"],
  })
  expect(ignore("stale")).toEqual({ kind: "ignored", reason: "stale" })
  expect(reject("invalid")).toEqual({ kind: "rejected", reason: "invalid" })
  expect(() => assertNever("unexpected" as never)).toThrow(
    'Unexpected lifecycle branch: "unexpected"',
  )
})

describe("delegated tasks", () => {
  const task = (status: DelegatedTaskStatus) =>
    delegatedTaskToLifecycleState({
      status,
      handoffVersion: 1,
      completedAt: "old",
      resultSummary: "result",
      errorMessage: "error",
    })
  const clean = {
    completedAt: undefined,
    resultSummary: undefined,
    errorMessage: undefined,
  }
  it.each(["queued", "starting", "running", "waiting_question"] as const)(
    "normalizes and advances %s",
    (status) => {
      const state = task(status)
      expect(isTerminalDelegatedTaskStatus(status)).toBe(false)
      expect(state).toStrictEqual({ status, handoffVersion: 1, ...clean })
      expect(reduceDelegatedTask(state, { type: "start" }).kind).toBe(
        status === "queued"
          ? "accepted"
          : status === "starting"
            ? "ignored"
            : "rejected",
      )
      for (const type of ["run", "wait_question"] as const) {
        const next = type === "run" ? "running" : "waiting_question"
        expect(reduceDelegatedTask(state, { type })).toEqual(
          status === next ? ignore("duplicate") : accept(task(next)),
        )
      }
      const updated = accepted(
        reduceDelegatedTask(state, {
          type: "follow_up",
          nextHandoffVersion: 2,
        }),
      )
      expect(updated).toStrictEqual({ ...state, handoffVersion: 2 })
      for (const type of ["complete", "fail"] as const) {
        expect(
          reduceDelegatedTask(updated, {
            type,
            now: "now",
            expectedHandoffVersion: 1,
          }),
        ).toEqual(ignore("stale"))
      }
      expect(
        accepted(
          reduceDelegatedTask(state, {
            type: "complete",
            now: "old",
            expectedHandoffVersion: 1,
            resultSummary: "result",
          }),
        ),
      ).toStrictEqual({
        ...clean,
        status: "completed",
        handoffVersion: 1,
        completedAt: "old",
        resultSummary: "result",
      })
      expect(
        accepted(
          reduceDelegatedTask(state, {
            type: "fail",
            now: "old",
            errorMessage: "error",
          }),
        ),
      ).toStrictEqual({
        ...clean,
        status: "failed",
        handoffVersion: 1,
        completedAt: "old",
        errorMessage: "error",
      })
      expect(
        accepted(reduceDelegatedTask(state, { type: "cancel", now: "old" })),
      ).toStrictEqual({
        ...clean,
        status: "cancelled",
        handoffVersion: 1,
        completedAt: "old",
      })
    },
  )
  it.each(["completed", "failed", "cancelled"] as const)(
    "guards %s",
    (status) => {
      const state = task(status)
      expect(isTerminalDelegatedTaskStatus(status)).toBe(true)
      expect(
        delegatedTaskToLifecycleState({ status, handoffVersion: 1 })
          .completedAt,
      ).toBe("")
      for (const type of ["complete", "fail", "cancel"] as const)
        expect(reduceDelegatedTask(state, { type, now: "later" })).toEqual(
          ignore("duplicate"),
        )
      for (const type of ["start", "run", "wait_question"] as const)
        expect(reduceDelegatedTask(state, { type }).kind).toBe("rejected")
      expect(
        reduceDelegatedTask(state, {
          type: "follow_up",
          nextHandoffVersion: 2,
        }),
      ).toStrictEqual(
        status === "cancelled"
          ? reject("cannot follow up cancelled task")
          : accept({ ...clean, status: "running", handoffVersion: 2 }),
      )
    },
  )
})

describe("ACP connections", () => {
  const idle: AcpConnectionLifecycleState = {
    phase: "live",
    generation: 0,
    background: { phase: "none" },
    foreground: { phase: "idle" },
    pendingGateIds: [],
    lastActivityAt: 0,
    lastKeepaliveAt: 0,
  }
  const step = (
    state: AcpConnectionLifecycleState,
    action: AcpConnectionAction,
  ) => accepted(reduceAcpConnection(state, action))
  const opts = {
    now: 100,
    idleTimeoutMs: 10,
    keepaliveRecencyMs: 5,
    maxBackgroundHoldMs: 50,
    hasExternalPendingGate: false,
  }
  const running = step(idle, { type: "turn_started", now: 1 })
  const busy = step(running, {
    type: "background_started",
    toolId: "a",
    now: 2,
  })
  it.each(["turn_finished", "turn_failed"] as const)(
    "starts hold on %s",
    (type) => {
      expect(projectAcpHandleStatus(busy)).toBe("running")
      const held = step(busy, { type, generation: 1, now: 50 })
      expect(projectAcpHandleStatus(held)).toBe("held")
      expect(projectMemberSessionStatus(held)).toBe("idle")
      expect(isAcpConnectionReapable(held, { ...opts, now: 99 })).toBe(false)
      expect(isAcpConnectionReapable(held, opts)).toBe(true)
      expect(
        reduceAcpConnection(held, { type, generation: 1, now: 60 }),
      ).toEqual(ignore("duplicate"))
      const next = step(held, { type: "turn_started", now: 55 })
      expect(next.generation).toBe(2)
      expect(
        reduceAcpConnection(next, { type, generation: 1, now: 60 }),
      ).toEqual(ignore("stale"))
      expect(step(next, { type, generation: 2, now: 65 })).toMatchObject({
        background: { since: 65 },
      })
    },
  )
  it("tracks tools independently without extending the hold", () => {
    const add = { type: "background_started", toolId: "b", now: 3 } as const
    const both = step(busy, add)
    expect(reduceAcpConnection(both, add)).toEqual(ignore("duplicate"))
    const one = step(both, { type: "background_finished", toolId: "a", now: 4 })
    expect(one).toMatchObject({ background: { toolIds: ["b"], since: 2 } })
    expect(
      step(one, { type: "background_finished", toolId: "b", now: 5 }),
    ).toMatchObject({ background: { phase: "none" } })
  })
  it("keeps cancellation active until settlement", () => {
    expect(
      reduceAcpConnection(running, { type: "turn_cancelled", generation: 0 }),
    ).toEqual(ignore("stale"))
    const cancelling = step(running, { type: "turn_cancelled", generation: 1 })
    expect(cancelling).toMatchObject({ foreground: { phase: "cancelling" } })
    expect(projectMemberSessionStatus(cancelling)).toBe("running")
    expect(isAcpConnectionReapable(cancelling, opts)).toBe(false)
    expect(
      reduceAcpConnection(cancelling, { type: "turn_started", now: 2 }).kind,
    ).toBe("rejected")
    expect(
      projectAcpHandleStatus(
        step(cancelling, { type: "turn_finished", generation: 1, now: 3 }),
      ),
    ).toBe("connected")
  })
  it("waits for every gate", () => {
    const first = step(running, { type: "gate_raised", gateId: "a" })
    const both = step(first, { type: "gate_raised", gateId: "b" })
    const one = step(both, { type: "gate_settled", gateId: "a" })
    expect(projectMemberSessionStatus(one)).toBe("waiting_gate")
    const waiting = step(one, { type: "turn_finished", generation: 1, now: 2 })
    expect(isAcpConnectionReapable(waiting, opts)).toBe(false)
    expect(
      projectMemberSessionStatus(
        step(waiting, { type: "gate_settled", gateId: "b" }),
      ),
    ).toBe("idle")
  })
  it("respects idle and keepalive boundaries and external gates", () => {
    expect(isAcpConnectionReapable(idle, opts)).toBe(true)
    expect(
      isAcpConnectionReapable(idle, { ...opts, hasExternalPendingGate: true }),
    ).toBe(false)
    for (const type of ["touch_activity", "touch_keepalive"] as const) {
      const touched = step(idle, {
        type,
        now: type === "touch_activity" ? 90 : 95,
      })
      expect(isAcpConnectionReapable(touched, opts)).toBe(false)
      expect(isAcpConnectionReapable(touched, { ...opts, now: 101 })).toBe(true)
    }
  })
  it("drops closed connections and ignores late updates", () => {
    const closed = step(busy, { type: "close" })
    expect(closed).toStrictEqual({ phase: "closed", generation: 1 })
    expect(projectAcpHandleStatus(closed)).toBe("closed")
    expect(projectMemberSessionStatus(closed)).toBe("stopped")
    expect(isAcpConnectionReapable(closed, opts)).toBe(true)
    expect(reduceAcpConnection(closed, { type: "close" })).toEqual(
      ignore("duplicate"),
    )
    expect(
      reduceAcpConnection(closed, { type: "turn_started", now: 3 }),
    ).toEqual(ignore("stale"))
  })
})

it("validates all outbox transitions including restart recovery", () => {
  const targets = {
    dispatch: "dispatched",
    succeed: "done",
    fail: "failed",
    unavailable: "pending",
    recover_stale: "pending",
  } as const
  for (const status of Object.values(targets) as OutboxStatus[]) {
    for (const type of Object.keys(targets) as (keyof typeof targets)[]) {
      const result = transitionOutbox(status, { type })
      if (status === targets[type]) expect(result).toEqual(ignore("duplicate"))
      else if (status === "done" || status === "failed")
        expect(result.kind).toBe("rejected")
      else expect(accepted(result)).toBe(targets[type])
    }
  }
})
