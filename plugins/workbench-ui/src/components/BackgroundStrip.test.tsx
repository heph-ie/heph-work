/** @vitest-environment jsdom */

import { act, cleanup, fireEvent, render, screen } from "@testing-library/react"
import { StrictMode, useState } from "react"
import { afterEach, expect, it, vi } from "vitest"
import { AppProvider } from "../app-context.js"
import { useMarkRead } from "../lib/useThreadActivity.js"
import type { DaemonRpcClient } from "../rpc-client.js"
import { createWorkbenchStores } from "../stores.js"
import { BackgroundStrip } from "./BackgroundStrip.js"

afterEach(() => {
  cleanup()
  vi.useRealTimers()
  vi.restoreAllMocks()
})
const threadId = "th"
const terminal = { threadId, cwd: "/repo", ptyId: "one" }
function setup() {
  vi.useFakeTimers()
  const stores = createWorkbenchStores()
  const call = vi.fn().mockResolvedValue([terminal])
  const client = { call, endpointGeneration: 0 }
  function connect(state: "online" | "offline") {
    act(() => stores.daemon.set((prev) => ({ ...prev, state })))
  }
  function view(pair = false) {
    return (
      <AppProvider
        stores={stores}
        client={client as unknown as DaemonRpcClient}
      >
        <Strip />
        {pair && <Strip />}
      </AppProvider>
    )
  }
  return { call, stores, view, connect, client }
}
async function advance(ms: number) {
  await act(async () => vi.advanceTimersByTimeAsync(ms))
}
function Strip() {
  const [expanded, toggle] = useState(false)
  return (
    <BackgroundStrip
      threadId={threadId}
      expanded={expanded}
      onToggle={() => toggle(!expanded)}
    />
  )
}

it("shares one terminal poll across composers until the last subscriber leaves", async () => {
  const { call, view, connect } = setup()
  connect("online")
  const { rerender, unmount } = render(view(true))
  await advance(0)
  expect(call.mock.calls).toEqual([["pty.list", {}]])
  expect(screen.getAllByRole("button", { name: "Terminals 1" })).toHaveLength(2)
  rerender(view())
  await advance(10_000)
  expect(call).toHaveBeenCalledTimes(2)
  unmount()
  await advance(20_000)
  expect(call).toHaveBeenCalledTimes(2)
})

it("retries a transient failure and never overlaps slow terminal requests", async () => {
  const { call, view, connect } = setup()
  connect("online")
  const pending = Promise.withResolvers<(typeof terminal)[]>()
  call
    .mockRejectedValueOnce(new Error("offline"))
    .mockReturnValueOnce(pending.promise)
  render(view())
  await advance(30_000)
  expect(call).toHaveBeenCalledTimes(2)
  await act(async () => pending.resolve([terminal]))
  expect(screen.getByRole("button", { name: "Terminals 1" })).toBeTruthy()
  await advance(10_000)
  expect(call).toHaveBeenCalledTimes(3)
})

it("shares an in-flight list through remounts and a visibility change", async () => {
  const { call, view, connect } = setup()
  connect("online")
  const pending = Promise.withResolvers<(typeof terminal)[]>()
  call.mockReturnValueOnce(pending.promise)
  const visibility = vi.spyOn(document, "visibilityState", "get")
  render(<StrictMode>{view()}</StrictMode>)
  await advance(0)
  visibility.mockReturnValue("hidden")
  fireEvent(document, new Event("visibilitychange"))
  visibility.mockReturnValue("visible")
  fireEvent(document, new Event("visibilitychange"))
  await advance(0)
  expect(call).toHaveBeenCalledTimes(1)
  await act(async () => pending.resolve([terminal]))
  expect(screen.getByRole("button", { name: "Terminals 1" })).toBeTruthy()
  await advance(10_000)
  expect(call).toHaveBeenCalledTimes(2)
})

it("pauses while disconnected or hidden and refreshes immediately on resume", async () => {
  const { call, view, connect } = setup()
  const visibility = vi.spyOn(document, "visibilityState", "get")
  render(view())
  await advance(20_000)
  expect(call).not.toHaveBeenCalled()
  visibility.mockReturnValue("hidden")
  connect("online")
  await advance(20_000)
  expect(call).not.toHaveBeenCalled()
  visibility.mockReturnValue("visible")
  fireEvent(document, new Event("visibilitychange"))
  await advance(0)
  expect(call).toHaveBeenCalledTimes(1)
  visibility.mockReturnValue("hidden")
  fireEvent(document, new Event("visibilitychange"))
  await advance(20_000)
  expect(call).toHaveBeenCalledTimes(1)
  visibility.mockReturnValue("visible")
  fireEvent(document, new Event("visibilitychange"))
  await advance(0)
  expect(call).toHaveBeenCalledTimes(2)
  connect("offline")
  await advance(20_000)
  expect(call).toHaveBeenCalledTimes(2)
  connect("online")
  await advance(0)
  expect(call).toHaveBeenCalledTimes(3)
})

it("ignores terminal responses from the previous daemon after a switch", async () => {
  const { call, connect, client, view } = setup()
  connect("online")
  const old = Promise.withResolvers<(typeof terminal)[]>()
  call.mockReturnValueOnce(old.promise).mockResolvedValue([])
  render(view())
  connect("offline")
  client.endpointGeneration++
  connect("online")
  await act(async () => old.resolve([terminal]))
  expect(screen.queryByRole("button")).toBeNull()
  expect(call).toHaveBeenCalledTimes(2)
})

it("ticks provider hold durations in the shared compact format", async () => {
  const { stores, view } = setup()
  stores.activeHolds.set(() => [
    {
      threadId,
      agentProfileId: "agent",
      handleId: "handle",
      heldSince: new Date(Date.now() - 65_000).toISOString(),
      backgroundTaskCount: 1,
    },
  ])
  render(view())
  expect(screen.getByRole("button", { name: /1m 5s/ })).toBeTruthy()
  await advance(1000)
  expect(screen.getByRole("button", { name: /1m 6s/ })).toBeTruthy()
})
function Read() {
  useMarkRead(threadId)
  return null
}
it("marks the focused channel and thread without advancing a sibling", () => {
  const stores = createWorkbenchStores()
  const call = vi.fn().mockResolvedValue({})
  const focus = vi.spyOn(document, "hasFocus").mockReturnValue(false)
  stores.thread.set(() => [
    { id: threadId, channelId: "room", workspaceId: "ws", createdAt: "now" },
  ])
  stores.channel.set(() => [
    {
      id: "room",
      workspaceId: "ws",
      kind: "dm",
      leadAgentId: "a",
      name: "room",
      memberAgentIds: ["a"],
      maxAutoHops: 5,
    },
  ])
  stores.message.set(() =>
    [threadId, "other"].map((id, i) => ({
      threadId: id,
      sequence: 2 + i,
      id,
      authorType: "agent",
      authorLabel: "a",
      body: "done",
      createdAt: "now",
      hopCount: 0,
    })),
  )
  render(
    <AppProvider
      stores={stores}
      client={{ call } as unknown as DaemonRpcClient}
    >
      <Read />
    </AppProvider>,
  )
  expect(call).not.toHaveBeenCalled()
  focus.mockReturnValue(true)
  fireEvent.focus(window)
  fireEvent(document, new Event("visibilitychange"))
  expect(call.mock.calls).toEqual([
    ["thread.markRead", { threadId, lastReadSeq: 2 }],
    ["channel.markRead", { channelId: "room", lastReadSeq: 2 }],
  ])
})
it("expands live hold and scoped terminals without counting shells as tasks", async () => {
  const stores = createWorkbenchStores()
  stores.daemon.set((prev) => ({ ...prev, state: "online" }))
  const call = vi.fn().mockResolvedValue([
    { threadId, cwd: "/repo", ptyId: "one" },
    { threadId: "other", cwd: "/other", ptyId: "two" },
  ])
  stores.activeHolds.set(() => [
    {
      threadId,
      agentProfileId: "agent",
      handleId: "handle",
      heldSince: new Date().toISOString(),
      backgroundTaskCount: 2,
    },
  ])
  render(
    <AppProvider
      stores={stores}
      client={{ call } as unknown as DaemonRpcClient}
    >
      <Strip />
    </AppProvider>,
  )
  fireEvent.click(
    await screen.findByRole("button", {
      name: /Reply complete.*2 background tasks.*Terminals 1/,
    }),
  )
  expect(screen.getByText(/Provider background.*agent/)).toBeTruthy()
  act(() =>
    stores.agent.set(() => [
      {
        id: "agent",
        kind: "role",
        name: "Pilot",
        providerId: "codex",
        permissionPolicy: "ask",
        createdAt: "now",
      },
    ]),
  )
  expect(screen.getByText("Provider background · Pilot × 2")).toBeTruthy()
  expect(screen.getByText(/\/repo/)).toBeTruthy()
  expect(screen.queryByText(/\/other/)).toBeNull()
  act(() => stores.activeHolds.set(() => []))
  expect(screen.queryByText(/Reply complete/)).toBeNull()
})
