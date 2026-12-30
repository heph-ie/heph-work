/** @vitest-environment jsdom */
import { act, cleanup, renderHook } from "@testing-library/react"
import { afterEach, expect, it, vi } from "vitest"
import {
  createTranslator,
  formatErrorMessage,
  useAsyncResource,
  useKeyedMutation,
} from "./index.js"

afterEach(() => {
  cleanup()
  vi.useRealTimers()
})

it("translates only zh-CN and defaults to English", () => {
  expect(createTranslator("zh-CN")("Save", "保存")).toBe("保存")
  for (const locale of ["en", "zh-TW"])
    expect(createTranslator(locale)("Save", "保存")).toBe("Save")
})

it("retains same-key data through refresh and failure, dropping superseded results", async () => {
  const slow = Promise.withResolvers<number>()
  const load = vi
    .fn(async () => 0)
    .mockResolvedValueOnce(0)
    .mockReturnValueOnce(slow.promise)
    .mockRejectedValueOnce("offline")
  const { result } = renderHook(() => useAsyncResource(() => load()))
  await act(async () => {})
  act(() => {
    void result.current.refresh()
  })
  expect(result.current).toMatchObject({ status: "refreshing", data: 0 })
  await act(() => result.current.refresh())
  await act(async () => slow.resolve(5))
  expect(result.current).toMatchObject({
    status: "failed",
    data: 0,
    error: "offline",
  })
})

it("clears on identity change and invalidates outstanding requests on disable", async () => {
  const slow = Promise.withResolvers<number>()
  const load = vi
    .fn(async () => 1)
    .mockResolvedValueOnce(1)
    .mockReturnValueOnce(slow.promise)
  const { result, rerender } = renderHook(
    ({ key, enabled }) => useAsyncResource(() => load(), { key, enabled }),
    { initialProps: { key: "a", enabled: true } },
  )
  await act(async () => {})
  expect(result.current.data).toBe(1)
  rerender({ key: "b", enabled: true })
  expect(result.current.status).toBe("loading")
  expect(result.current.data).toBeUndefined()
  rerender({ key: "b", enabled: false })
  await act(async () => slow.resolve(2))
  expect(result.current.status).toBe("idle")
  await act(() => result.current.refresh())
  expect(load).toHaveBeenCalledTimes(2)
})

it("polls from settlement, serializes manual refreshes and clears timers", async () => {
  vi.useFakeTimers()
  const first = Promise.withResolvers<number>()
  const second = Promise.withResolvers<number>()
  const load = vi
    .fn(async () => 3)
    .mockReturnValueOnce(first.promise)
    .mockReturnValueOnce(second.promise)
  const { result, unmount } = renderHook(() =>
    useAsyncResource(load, { pollMs: 100 }),
  )
  const advance = (ms: number) =>
    act(async () => {
      await vi.advanceTimersByTimeAsync(ms)
    })
  await advance(500)
  expect(load).toHaveBeenCalledOnce()
  await act(async () => first.resolve(1))
  await advance(99)
  expect(load).toHaveBeenCalledOnce()
  await advance(1)
  act(() => {
    void result.current.refresh()
    void result.current.refresh()
  })
  await advance(500)
  expect(load).toHaveBeenCalledTimes(2)
  await act(async () => second.reject("stale"))
  expect(load).toHaveBeenCalledTimes(3)
  expect(result.current.data).toBe(3)
  unmount()
  await advance(500)
  expect(load).toHaveBeenCalledTimes(3)
})

it("admits once per key synchronously and releases failed keys for retry", async () => {
  const task = Promise.withResolvers<number>()
  const fn = vi.fn(() => task.promise)
  const { result } = renderHook(() => useKeyedMutation())
  act(() => {
    for (const key of ["a", "a", "b"]) void result.current.run(key, fn)
  })
  expect(fn).toHaveBeenCalledTimes(2)
  expect(result.current.pendingKeys).toEqual(new Set(["a", "b"]))
  await act(async () => task.resolve(1))
  const failure = new Error("offline")
  await act(async () => {
    await expect(
      result.current.run("a", async () => {
        throw failure
      }),
    ).rejects.toBe(failure)
  })
  expect(result.current.error).toBe(failure)
  expect(result.current.isPending("a")).toBe(false)
  await act(async () => {
    expect(await result.current.run("a", fn)).toBe(1)
  })
  expect(result.current.error).toBeUndefined()
})

it("discards late mutation successes and failures after unmount", async () => {
  const { result, unmount } = renderHook(() => useKeyedMutation())
  const { run } = result.current
  const task = Promise.withResolvers<number>()
  let pending: Promise<unknown>[] = []
  act(() => {
    pending = [
      run("a", () => task.promise),
      run("b", async () => {
        await task.promise
        throw new Error("late")
      }),
    ]
  })
  unmount()
  task.resolve(1)
  expect(await Promise.all(pending)).toEqual([undefined, undefined])
  const stale = vi.fn()
  await run("a", stale)
  expect(stale).not.toHaveBeenCalled()
})

it("aborts superseded loads on refresh, key change, disable and unmount", () => {
  const signals: AbortSignal[] = []
  const { result, rerender, unmount } = renderHook(
    ({ key, enabled }) =>
      useAsyncResource(
        ({ signal }) => {
          signals.push(signal)
          return new Promise<never>((_, reject) => {
            signal.addEventListener("abort", () => reject(signal.reason))
          })
        },
        { key, enabled },
      ),
    { initialProps: { key: "a", enabled: true } },
  )
  act(() => {
    void result.current.refresh()
  })
  rerender({ key: "b", enabled: true })
  rerender({ key: "b", enabled: false })
  rerender({ key: "b", enabled: true })
  expect(signals.map((s) => s.aborted)).toEqual([true, true, true, false])
  unmount()
  expect(signals.every((s) => s.aborted)).toBe(true)
})

it("formats errors and non-Error rejections", () => {
  expect(formatErrorMessage(new Error("offline"))).toBe("offline")
  expect(formatErrorMessage("timeout")).toBe("timeout")
})
