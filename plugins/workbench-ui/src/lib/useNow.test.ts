/** @vitest-environment jsdom */
import { act, cleanup, renderHook } from "@testing-library/react"
import { afterEach, expect, it, vi } from "vitest"
import { useNow } from "./useNow.js"

afterEach(() => {
  cleanup()
  vi.useRealTimers()
})

it("ticks once for all live consumers and sleeps when none remain", () => {
  vi.useFakeTimers()
  vi.setSystemTime(10_000)
  const first = renderHook((active) => useNow(active), { initialProps: false })
  expect(vi.getTimerCount()).toBe(0)
  const second = renderHook(() => useNow())
  first.rerender(true)
  expect(vi.getTimerCount()).toBe(1)
  act(() => vi.advanceTimersByTime(1000))
  expect(first.result.current).toBe(11_000)
  expect(second.result.current).toBe(11_000)
  first.rerender(false)
  act(() => vi.advanceTimersByTime(1000))
  expect(first.result.current).toBe(11_000)
  expect(second.result.current).toBe(12_000)
  second.unmount()
  expect(vi.getTimerCount()).toBe(0)
  act(() => vi.advanceTimersByTime(5000))
  first.rerender(true)
  expect(first.result.current).toBe(17_000)
  first.unmount()
  expect(vi.getTimerCount()).toBe(0)
})
