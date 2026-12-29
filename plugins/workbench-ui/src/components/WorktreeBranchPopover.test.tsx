/** @vitest-environment jsdom */
import {
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react"
import { afterEach, expect, it, vi } from "vitest"
import { AppProvider } from "../app-context.js"
import { en } from "../i18n/en.js"
import type { DaemonRpcClient } from "../rpc-client.js"
import { createWorkbenchStores } from "../stores.js"
import { InlineConversationTitle } from "./InlineConversationTitle.js"
import { WorktreeBranchPopover } from "./WorktreeBranchPopover.js"
import { WorktreeRemovalDialog } from "./WorktreeRemovalDialog.js"

afterEach(cleanup)
const thread = {
  id: "first",
  workspaceId: "ws",
  channelId: "c",
  createdAt: "now",
}
const tree = {
  id: "wt",
  workspaceId: "ws",
  branch: "heph/first",
  createdAt: "now",
  path: "/wt",
  repoPath: "/repo",
  status: "active" as const,
}
function mount(node: React.ReactNode, call: ReturnType<typeof vi.fn>) {
  render(
    <AppProvider
      stores={createWorkbenchStores()}
      client={{ call } as unknown as DaemonRpcClient}
    >
      {node}
    </AppProvider>,
  )
}
it("inspects on demand, shows branch drift and locks, and isolates from the live commit", async () => {
  const call = vi.fn(async (method: string) => {
    if (method === "worktree.inspect")
      return {
        isGit: true,
        branch: "release",
        headSha: "0123456789",
        baseRef: "abc",
        ahead: 2,
        behind: 1,
        untrackedCount: 4,
        dirtyCount: 3,
        activeWriterThreadId: "child",
      }
    if (method === "thread.create") return { ...thread, id: "second" }
    return tree
  })
  mount(
    <WorktreeBranchPopover
      tree={tree}
      thread={thread}
      path={tree.path}
      title="Fix"
    />,
    call,
  )
  expect(call).not.toHaveBeenCalled()
  fireEvent.click(screen.getByLabelText("Branch and worktree"))
  expect(await screen.findByText("Branch changed")).toBeTruthy()
  expect(screen.getByRole("dialog").textContent).toContain(
    "Write lock active · child",
  )
  expect(screen.getByRole("dialog").textContent).toContain("Ahead 2 · Behind 1")
  fireEvent.click(screen.getByText("New isolated thread from here"))
  await waitFor(() =>
    expect(call).toHaveBeenCalledWith("worktree.create", {
      workspaceId: "ws",
      repoPath: "/wt",
      threadId: "second",
      baseRef: "0123456789",
    }),
  )
})
it("rechecks before removal and stops when a task and queue appeared", async () => {
  const clean = {
    canRemove: true,
    blockers: [],
    threadIds: ["first"],
    activeTaskIds: [],
    pendingGateIds: [],
    activeTurnIds: [],
    queuedDeliveryIds: [],
    untrackedCount: 0,
    dirtyCount: 0,
    unpushedCount: 0,
  }
  const call = vi
    .fn()
    .mockResolvedValueOnce(clean)
    .mockResolvedValue({
      ...clean,
      canRemove: false,
      blockers: ["tasks", "deliveries", "unpushed"],
      activeTaskIds: ["task-a"],
      queuedDeliveryIds: ["msg-a"],
      unpushedCount: 1,
    })
  mount(<WorktreeRemovalDialog trees={[tree]} onClose={vi.fn()} />, call)
  await screen.findByText("first")
  fireEvent.click(screen.getByText(en.confirmRemove))
  expect(await screen.findByText(/Removal blocked/)).toBeTruthy()
  expect(screen.getByRole("dialog").textContent).toContain("msg-a")
  expect(screen.getByRole("dialog").textContent).toContain("Unpushed commits 1")
  expect(call).not.toHaveBeenCalledWith("worktree.remove", expect.anything())
})
it.each([undefined, "child"])(
  "renames the right scope once after IME, with escape to cancel (%s)",
  async (threadId) => {
    const call = vi.fn().mockResolvedValue({ id: threadId ?? "c" })
    mount(
      <InlineConversationTitle
        title="Before"
        channelId="c"
        threadId={threadId}
      />,
      call,
    )
    const button = () =>
      screen.getByRole("button", {
        name: threadId ? "Rename thread" : "Rename conversation",
      })
    fireEvent.click(button())
    const input = screen.getByRole("textbox")
    fireEvent.change(input, { target: { value: "After" } })
    fireEvent.keyDown(input, { key: "Enter", keyCode: 229 })
    expect(call).not.toHaveBeenCalled()
    fireEvent.keyDown(input, { key: "Escape" })
    fireEvent.blur(input)
    expect(call).not.toHaveBeenCalled()
    fireEvent.click(button())
    const edit = screen.getByRole("textbox")
    fireEvent.change(edit, { target: { value: "Final" } })
    fireEvent.keyDown(edit, { key: "Enter" })
    fireEvent.blur(edit)
    await waitFor(() => expect(call).toHaveBeenCalledTimes(1))
    expect(call).toHaveBeenCalledWith(
      threadId ? "thread.rename" : "channel.rename",
      threadId
        ? { threadId, title: "Final" }
        : { channelId: "c", name: "Final" },
    )
  },
)
