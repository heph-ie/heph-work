/** @vitest-environment jsdom */

import { act, cleanup, fireEvent, render, screen } from "@testing-library/react"
import { afterEach, expect, it, vi } from "vitest"
import { AppProvider } from "../app-context.js"
import { DirectoryPicker } from "../components/DirectoryPicker.js"
import { GlobalSearchModal } from "../components/GlobalSearchModal.js"
import { en } from "../i18n/en.js"
import type { DaemonRpcClient } from "../rpc-client.js"
import { createWorkbenchStores } from "../stores.js"
import {
  requestDaemonRestart,
  SettingsDaemonView,
} from "./SettingsDaemonView.js"

afterEach(() => {
  cleanup()
  vi.useRealTimers()
})

it("ignores an aborted restart before pausing the replacement daemon", async () => {
  const pending = Promise.withResolvers<unknown>()
  const client = {
    endpointGeneration: 0,
    call: () => pending.promise,
    pauseForRestart: vi.fn(),
  }
  const restart = requestDaemonRestart(client as unknown as DaemonRpcClient)
  client.endpointGeneration++
  pending.reject(new Error("aborted"))
  await expect(restart).resolves.toBeUndefined()
  expect(client.pauseForRestart).not.toHaveBeenCalled()
})

it.each([100, 1600])(
  "cancels restart on endpoint switch after %i ms",
  async (elapsed) => {
    vi.useFakeTimers()
    const endpoint = new AbortController()
    const resume = vi.fn()
    const health = Promise.withResolvers<unknown>()
    const call = vi.fn(async (method: string) =>
      method === "daemon.restart"
        ? { restarting: true, pid: 1 }
        : health.promise,
    )
    const client = {
      call,
      endpointGeneration: 0,
      endpointSignal: endpoint.signal,
      pauseForRestart: () => resume,
    }
    const restart = requestDaemonRestart(client as unknown as DaemonRpcClient)
    await vi.advanceTimersByTimeAsync(elapsed)
    client.endpointGeneration++
    endpoint.abort()
    await expect(restart).resolves.toBeUndefined()
    health.resolve({ status: "ok", pid: 2 })
    await vi.runAllTimersAsync()
    expect(resume).not.toHaveBeenCalled()
    expect(call).toHaveBeenCalledTimes(elapsed === 100 ? 1 : 2)
  },
)

it("reloads the selected log level and directory on same-URL credential switches", async () => {
  const stores = createWorkbenchStores()
  const old = Promise.withResolvers<unknown>()
  const client = {
    endpointGeneration: 0,
    call: vi.fn(async (method: string) => {
      if (method === "fs.listDirs")
        return client.endpointGeneration
          ? {
              currentPath: "/",
              parentPath: null,
              dirs: [{ path: "/new", name: "new" }],
            }
          : old.promise
      if (method === "settings.get")
        return { idleTimeoutMinutes: 3, maxAutoHops: 5, gateTimeoutMinutes: 10 }
      return { entries: [] }
    }),
  }
  render(
    <AppProvider
      client={client as unknown as DaemonRpcClient}
      stores={stores}
      initialLocale="en"
    >
      <SettingsDaemonView />
      <DirectoryPicker inputTestId="path" value="/" onChange={vi.fn()} />
    </AppProvider>,
  )
  fireEvent.click(screen.getByTestId("dir-picker-browse"))
  fireEvent.click(screen.getByRole("button", { name: en.daemonLogs }))
  fireEvent.click(screen.getByRole("tab", { name: en.logFilterError }))
  expect(client.call).toHaveBeenCalledWith("daemon.logs", { level: "error" })
  client.call.mockClear()
  await act(async () => {
    client.endpointGeneration++
    stores.daemon.set((state) => ({ ...state }))
  })
  expect(client.call).toHaveBeenCalledWith("daemon.logs", { level: "error" })
  await act(async () =>
    old.resolve({ currentPath: "/", parentPath: null, dirs: [] }),
  )
  expect(screen.getByTestId("dir-entry-new")).toBeTruthy()
})

it("debounces search within the current endpoint", async () => {
  vi.useFakeTimers()
  const stores = createWorkbenchStores()
  const client = {
    endpointGeneration: 0,
    messageSearch: vi.fn(async () => ({ hits: [] })),
  }
  render(
    <AppProvider
      client={client as unknown as DaemonRpcClient}
      stores={stores}
      initialLocale="en"
    >
      <GlobalSearchModal initialValue="needle" onClose={vi.fn()} />
    </AppProvider>,
  )
  await act(async () => vi.advanceTimersByTimeAsync(100))
  act(() => {
    client.endpointGeneration++
    stores.daemon.set((state) => ({ ...state }))
  })
  await act(async () => vi.advanceTimersByTimeAsync(100))
  expect(client.messageSearch).not.toHaveBeenCalled()
  await act(async () => vi.advanceTimersByTimeAsync(100))
  expect(client.messageSearch).toHaveBeenCalledOnce()
})
