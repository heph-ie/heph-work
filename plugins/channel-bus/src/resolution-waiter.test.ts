import { expect, it } from "vitest"
import { ResolutionWaiter } from "./resolution-waiter.js"

it("aborts or times out one caller without dropping siblings", async () => {
  const waits = new ResolutionWaiter<string>()
  const controller = new AbortController()
  const aborted = waits.wait("a", { signal: controller.signal })
  const timed = waits.wait("a", { timeoutMs: 5 })
  const first = waits.wait("a")
  const second = waits.wait("a")
  controller.abort()
  await expect(aborted).rejects.toMatchObject({ name: "AbortError" })
  await expect(
    waits.wait("a", { signal: controller.signal }),
  ).rejects.toMatchObject({ name: "AbortError" })
  await expect(timed).rejects.toMatchObject({ name: "TimeoutError" })
  expect(waits.resolve("a", "ok")).toBe(true)
  await expect(Promise.all([first, second])).resolves.toEqual(["ok", "ok"])
  expect(waits.resolve("a", "late")).toBe(false)
})

it("rejects one key independently and closes pending and future waits on disposal", async () => {
  const waits = new ResolutionWaiter<number>()
  const a = waits.wait("a")
  const b = waits.wait("b")
  waits.reject("a", new Error("cancelled"))
  await expect(a).rejects.toThrow("cancelled")
  waits.dispose()
  await expect(b).rejects.toThrow(/disposed/)
  await expect(waits.wait("b")).rejects.toThrow(/disposed/)
})
