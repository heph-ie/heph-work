/** @vitest-environment jsdom */
import { act, cleanup, renderHook } from "@testing-library/react"
import { afterEach, expect, it, vi } from "vitest"
import { AppProvider } from "../app-context.js"
import { createToastController } from "../primitives/Toaster.js"
import type { DaemonRpcClient } from "../rpc-client.js"
import { createWorkbenchStores } from "../stores.js"
import { useStopExecution } from "./useStopExecution.js"

afterEach(cleanup)

const hold = {
  threadId: "thread",
  agentProfileId: "agent",
  handleId: "handle",
  heldSince: "2026-12-25T01:00:00.000Z",
  backgroundTaskCount: 1,
}

function setup() {
  const stores = createWorkbenchStores()
  stores.activeHolds.set(() => [hold, { ...hold, threadId: "sibling" }])
  const call = vi.fn()
  const endpoint = { call, endpointGeneration: 0 }
  const client = endpoint as unknown as DaemonRpcClient
  const toast = createToastController()
  const hook = renderHook(
    (threadId) => ({
      main: useStopExecution(threadId),
      roster: useStopExecution("thread", "task"),
      sibling: useStopExecution("sibling"),
    }),
    {
      initialProps: "thread",
      wrapper: ({ children }) => (
        <AppProvider stores={stores} client={client} toast={toast}>
          {children}
        </AppProvider>
      ),
    },
  )
  return { ...hook, call, toast, stores, endpoint }
}

it.each(["roster", "main"] as const)(
  "shares one in-flight Stop for the same child when %s stops first",
  async (first) => {
    const { result, call } = setup()
    const request = Promise.withResolvers<unknown>()
    call.mockReturnValue(request.promise)
    act(() => {
      void result.current[first].stop()
      void result.current[first === "main" ? "roster" : "main"].stop()
    })
    expect(call).toHaveBeenCalledTimes(1)
    expect(result.current.roster.stopping).toBe(true)
    expect(result.current.main.stopping).toBe(true)
    expect(result.current.sibling.stopping).toBe(false)
    await act(async () =>
      request.resolve({
        stoppedTurns: 1,
        cancelledTasks: 0,
        pausedDeliveries: 0,
      }),
    )
    expect(result.current.roster.stopping).toBe(false)
    expect(result.current.main.stopping).toBe(false)
  },
)

it("invalidates a failed Stop retry after navigating to a different thread", async () => {
  const { call, toast, result, rerender } = setup()
  call.mockRejectedValue(new Error("Unavailable"))
  await act(() => result.current.main.stop())
  const retry = toast.store.getSnapshot().at(-1)?.action
  expect(retry).toBeDefined()
  rerender("sibling")
  await act(async () => retry?.onClick())
  expect(call).toHaveBeenCalledTimes(1)
  expect(toast.store.getSnapshot()).toHaveLength(0)
})

it("does not retry a failed Stop against a replacement daemon", async () => {
  const { call, toast, result, endpoint } = setup()
  call.mockRejectedValue(new Error("Unavailable"))
  await act(() => result.current.main.stop())
  const retry = toast.store.getSnapshot().at(-1)?.action
  expect(retry).toBeDefined()
  endpoint.endpointGeneration++
  await act(async () => retry?.onClick())
  expect(call).toHaveBeenCalledTimes(1)
})

it("keeps the new daemon's Stop locked when an old request settles", async () => {
  const { call, toast, result, endpoint, stores } = setup()
  const first = Promise.withResolvers<unknown>()
  const next = Promise.withResolvers<unknown>()
  call.mockReturnValueOnce(first.promise).mockReturnValueOnce(next.promise)
  act(() => {
    void result.current.main.stop()
  })
  act(() => {
    endpoint.endpointGeneration++
    stores.resetEphemeral()
    stores.activeHolds.set(() => [hold])
  })
  act(() => {
    void result.current.roster.stop()
  })
  expect(call).toHaveBeenCalledTimes(2)
  await act(async () =>
    first.resolve({ stoppedTurns: 1, cancelledTasks: 0, pausedDeliveries: 0 }),
  )
  expect(result.current.roster.stopping).toBe(true)
  expect(toast.store.getSnapshot()).toEqual([])
  await act(async () => next.resolve({}))
  expect(result.current.roster.stopping).toBe(false)
})

it("does not let a failed Stop interrupt a new turn on the same thread", async () => {
  const { call, toast, result, stores } = setup()
  call.mockRejectedValue(new Error("Unavailable"))
  await act(() => result.current.main.stop())
  const retry = toast.store.getSnapshot().at(-1)?.action
  expect(retry).toBeDefined()
  act(() =>
    stores.turn.set(() => [
      {
        id: "new-turn",
        threadId: hold.threadId,
        memberSessionId: "session",
        agentProfileId: hold.agentProfileId,
        triggerSequence: 2,
        handedOff: false,
        status: "running",
        createdAt: "2026-12-25T01:01:00.000Z",
      },
    ]),
  )
  await act(async () => retry?.onClick())
  expect(call).toHaveBeenCalledTimes(1)
  expect(toast.store.getSnapshot()).toHaveLength(0)
})

it("keeps only the newest retry when another control stops the same child", async () => {
  const { call, toast, result, rerender } = setup()
  call
    .mockRejectedValueOnce(new Error("Thread failed"))
    .mockRejectedValueOnce(new Error("Assignment failed"))
  await act(() => result.current.main.stop())
  await act(() => result.current.roster.stop())
  rerender("sibling")
  const failures = toast.store.getSnapshot()
  expect(failures.map((failure) => failure.title)).toEqual([
    "Assignment failed",
  ])
  await act(async () => failures[0].action?.onClick())
  expect(call).toHaveBeenLastCalledWith("delegation.cancel", { taskId: "task" })
})

it("ignores late Stop failures after the target has unmounted", async () => {
  const { call, result, unmount, toast } = setup()
  const request = Promise.withResolvers<unknown>()
  call.mockReturnValueOnce(request.promise)
  act(() => {
    void result.current.main.stop()
  })
  unmount()
  await act(async () => request.reject(new Error("Unavailable")))
  expect(toast.store.getSnapshot()).toHaveLength(0)
})

it("keeps Stop available for the held thread after its turn ends until release", async () => {
  const stores = createWorkbenchStores()
  const call = vi.fn().mockResolvedValue({
    stoppedTurns: 0,
    cancelledTasks: 0,
    pausedDeliveries: 0,
  })
  const { result } = renderHook(() => useStopExecution("thread"), {
    wrapper: ({ children }) => (
      <AppProvider
        stores={stores}
        client={{ call } as unknown as DaemonRpcClient}
      >
        {children}
      </AppProvider>
    ),
  })
  act(() => stores.activeHolds.set(() => [hold]))
  expect(result.current.canStop).toBe(true)
  await act(() => result.current.stop())
  expect(call).toHaveBeenCalledWith("channels.stopThread", {
    threadId: "thread",
  })
  act(() => stores.activeHolds.set(() => [{ ...hold, threadId: "other" }]))
  expect(result.current.canStop).toBe(false)
})
