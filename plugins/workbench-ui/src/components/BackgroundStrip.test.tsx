/** @vitest-environment jsdom */

import { act, cleanup, fireEvent, render, screen } from "@testing-library/react"
import { useState } from "react"
import { afterEach, expect, it, vi } from "vitest"
import { AppProvider } from "../app-context.js"
import { useMarkRead } from "../lib/useThreadActivity.js"
import type { DaemonRpcClient } from "../rpc-client.js"
import { createWorkbenchStores } from "../stores.js"
import { BackgroundStrip } from "./BackgroundStrip.js"

afterEach(() => {
  cleanup()
  vi.restoreAllMocks()
})
const threadId = "th"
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
  expect(screen.getByText(/\/repo/)).toBeTruthy()
  expect(screen.queryByText(/\/other/)).toBeNull()
  act(() => stores.activeHolds.set(() => []))
  expect(screen.queryByText(/Reply complete/)).toBeNull()
})
