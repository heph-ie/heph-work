import { expect, it } from "vitest"
import { type ManagedWake, ThreadLanes } from "./thread-lane.js"

const wake: ManagedWake = {
  kind: "completion",
  taskId: "child",
  title: "result",
  status: "failed",
  handoffVersion: 1,
}

it("invalidates pending claims and busy owners across Stop", () => {
  const lanes = new ThreadLanes()
  const lane = lanes.get("parent")
  const stale = lane.stopEpoch
  lane.busyTurns.add("turn")
  lane.queuedWakes.push(wake)
  lane.beginClaim()
  const stopped = lane.beginStop()
  expect(lane.busyTurns.size).toBe(0)
  expect(lane.queuedWakes).toEqual([])
  expect(lane.deferDrain()).toBe(true)
  expect(lane.beginDispatch(stale)).toBe(false)
  expect(lane.drainPhase).toBe("stopping")
  expect(lanes.get("other").deferDrain()).toBe(false)
  const current = lane.beginStop()
  expect(lane.finishStop(stopped)).toBe(false)
  expect(lane.finishStop(current)).toBe(true)
  lane.beginClaim()
  lane.busyTurns.add("turn")
  lane.release("turn", stale)
  expect(lane.finishDrain(stale, false)).toBe(false)
  expect(lane.busyTurns.has("turn")).toBe(true)
  expect(lane.drainPhase).toBe("claiming")
})

it("coalesces concurrent wakes into one retry during a stalled dispatch", async () => {
  const lane = new ThreadLanes().get("parent")
  const epoch = lane.stopEpoch
  lane.beginClaim()
  expect(lane.beginDispatch(epoch)).toBe(true)
  await Promise.all(
    ["one", "two"].map(async (taskId) => {
      await Promise.resolve()
      lane.queuedWakes.push({ ...wake, taskId })
      expect(lane.deferDrain()).toBe(true)
    }),
  )
  expect(lane.finishDrain(epoch, true)).toBe(true)
  expect(lane.drainPhase).toBe("idle")
  expect(lane.queuedWakes.map((item) => item.taskId)).toEqual(["one", "two"])
  lane.beginClaim()
  expect(lane.finishDrain(epoch, true)).toBe(false)
})

it("keeps retired epochs invalid when disposal follows Stop", () => {
  const lanes = new ThreadLanes()
  const lane = lanes.get("thread")
  const original = lane.stopEpoch
  const stopped = lane.beginStop()
  lanes.invalidateAll()
  expect(lanes.get("thread").stopEpoch).toBeGreaterThan(stopped)
  expect(lanes.get("thread").stopEpoch).not.toBe(original)
})
