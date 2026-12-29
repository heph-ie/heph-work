/** @vitest-environment jsdom */
import { act, cleanup, renderHook } from "@testing-library/react"
import { afterEach, expect, it, vi } from "vitest"
import { AppProvider } from "../app-context.js"
import type { DaemonRpcClient } from "../rpc-client.js"
import { createWorkbenchStores } from "../stores.js"
import { useStopExecution } from "./useStopExecution.js"

afterEach(cleanup)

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
  const hold = {
    threadId: "thread",
    agentProfileId: "agent",
    handleId: "handle",
    heldSince: "2026-12-25T01:00:00.000Z",
    backgroundTaskCount: 1,
  }
  act(() => stores.activeHolds.set(() => [hold]))
  expect(result.current.canStop).toBe(true)
  await act(() => result.current.stop())
  expect(call).toHaveBeenCalledWith("channels.stopThread", {
    threadId: "thread",
  })
  act(() => stores.activeHolds.set(() => [{ ...hold, threadId: "other" }]))
  expect(result.current.canStop).toBe(false)
})
