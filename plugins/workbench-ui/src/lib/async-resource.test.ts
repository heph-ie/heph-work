/** @vitest-environment jsdom */
import { act, cleanup, renderHook, waitFor } from "@testing-library/react"
import { afterEach, expect, it, vi } from "vitest"
import {
  TypedStorage,
  useAsyncResource,
  useKeyedMutation,
} from "./async-resource.js"

afterEach(() => {
  cleanup()
  vi.restoreAllMocks()
})
it("retains data through refresh and ignores superseded failures", async () => {
  const slow = Promise.withResolvers<number>()
  const load = vi
    .fn(async () => 1)
    .mockResolvedValueOnce(0)
    .mockReturnValueOnce(slow.promise)
  const { result } = renderHook(() => useAsyncResource(load))
  await waitFor(() => expect(result.current.status).toBe("ready"))
  act(() => {
    void result.current.refresh()
  })
  expect(result.current).toMatchObject({ status: "refreshing", data: 0 })
  await act(async () => {
    await result.current.refresh()
    slow.reject(new Error("old"))
  })
  expect(result.current).toMatchObject({ status: "ready", data: 1 })
})
it("locks a key synchronously and releases independent keys separately", async () => {
  const task = Promise.withResolvers<void>()
  const fn = vi.fn(() => task.promise)
  const { result } = renderHook(() => useKeyedMutation<string>())
  act(() => {
    for (const key of ["a", "a", "b"]) void result.current.run(key, fn)
  })
  expect(fn).toHaveBeenCalledTimes(2)
  expect(result.current.pendingKeys).toEqual(new Set(["a", "b"]))
  await act(async () => task.resolve())
  expect(result.current.pendingKeys.size).toBe(0)
})
it("defaults on malformed data and tolerates unavailable storage", () => {
  TypedStorage.set("bad", "{")
  expect(TypedStorage.get("bad", JSON.parse, 42)).toBe(42)
  TypedStorage.remove("bad")
  vi.spyOn(window, "localStorage", "get").mockImplementation(() => {
    throw new DOMException("blocked", "SecurityError")
  })
  expect(TypedStorage.get("bad", Number, 1)).toBe(1)
  TypedStorage.set("bad", "x")
  TypedStorage.remove("bad")
})
