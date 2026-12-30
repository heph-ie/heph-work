/** @vitest-environment jsdom */
// Workbench integration cases formerly colocated with the drawer tests.
import type { Message, Turn, TurnEvent } from "@heph/protocol"
import {
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from "@testing-library/react"
import { afterEach, beforeEach, expect, it, vi } from "vitest"
import { ThreadOverview } from "../../workbench-ui/src/components/ThreadOverview.js"
import { TurnStream } from "../../workbench-ui/src/components/TurnStream.js"
import { en } from "../../workbench-ui/src/i18n/en.js"
import { renderMarkdown } from "../../workbench-ui/src/lib/markdown.js"
import { DaemonRpcClient } from "../../workbench-ui/src/rpc-client.js"
import { createStore } from "../../workbench-ui/src/stores.js"

const worktreePath = "/repo/worktrees/topic"
const client = new DaemonRpcClient({
  endpoint: { url: "http://localhost", token: "test" },
})
const show = vi.fn()
const stores = {
  thread: [{ id: "th", workspaceId: "ws", channelId: "ch", worktreeId: "wt" }],
  agent: [],
  channel: [],
  workspace: [],
  delegatedTask: [],
  turnHistory: { observe: vi.fn() },
  overviewEventsByTurnId: new Map(),
  slashCatalogs: new Map(),
  providerEventsByThreadId: createStore(new Map()),
  messagesByThreadId: new Map<string, Partial<Message>[]>(),
  turnsByThreadId: new Map<string, Partial<Turn>[]>(),
  turnEventsByTurnId: new Map<string, TurnEvent[]>(),
  worktree: [
    { id: "wt", path: worktreePath, status: "active", repoPath: "/repo" },
  ],
  artifact: [
    {
      id: "art",
      threadId: "th",
      kind: "git-checkpoint",
      label: "cp_123",
      uri: "git:commit:abcd",
      metadata: { worktreeId: "wt" },
    },
  ],
}
vi.mock("../../workbench-ui/src/app-context.js", async (importOriginal) => ({
  ...(await importOriginal<
    typeof import("../../workbench-ui/src/app-context.js")
  >()),
  useApp: () => ({ client, stores, t: en, toast: { show }, preferences: {} }),
}))
vi.mock("../../workbench-ui/src/hooks.js", () => ({
  useStore: (store: unknown) => store ?? [],
  useUiSlots: () => [],
}))
const call = vi.spyOn(client, "call")

beforeEach(() => {
  vi.clearAllMocks()
  call.mockResolvedValue({ safetyCheckpointId: "safe_1" })
})
afterEach(cleanup)
it("restores a checkpoint only on confirmation and reports the safety ID", async () => {
  render(<ThreadOverview threadId="th" />)
  fireEvent.click(screen.getByTestId("checkpoint-revert-button"))
  expect(screen.getByRole("dialog").textContent).toContain("safety checkpoint")
  expect(call).not.toHaveBeenCalled()
  fireEvent.click(
    within(screen.getByRole("dialog")).getByRole("button", {
      name: "Revert checkpoint",
    }),
  )
  expect(call).toHaveBeenCalledWith("worktree.revertCheckpoint", {
    worktreePath,
    checkpointId: "cp_123",
  })
  await waitFor(() =>
    expect(show).toHaveBeenCalledWith(
      expect.objectContaining({ title: expect.stringContaining("safe_1") }),
    ),
  )
})
it.each(["./src/a.ts#L42", "src/a.ts:42"])(
  "opens %s and preserves HTTPS navigation",
  (url) => {
    const open = vi.fn()
    window.addEventListener("heph:open-workspace-file", open, { once: true })
    render(
      renderMarkdown(`[file](${url}) [docs](https://example.com)`, [], "md"),
    )
    fireEvent.click(screen.getByTestId("md-file-link"))
    expect(open.mock.calls[0][0].detail).toEqual({ path: "src/a.ts", line: 42 })
    expect(screen.getByRole("link").getAttribute("href")).toBe(
      "https://example.com",
    )
  },
)

it("shows a linked checkpoint only in Overview", () => {
  stores.turnsByThreadId.set("th", [
    {
      id: "turn",
      status: "completed",
      triggerMessageId: "m",
      threadId: "th",
      artifactIds: ["art"],
    },
  ])
  stores.messagesByThreadId.set("th", [
    {
      id: "m",
      threadId: "th",
      authorType: "agent",
      authorLabel: "Agent",
      body: "done",
      artifactIds: [],
      sequence: 1,
      createdAt: new Date().toISOString(),
    },
  ])
  try {
    render(<TurnStream compact threadId="th" worktreePath={worktreePath} />)
    expect(screen.getByText("done")).toBeTruthy()
    expect(screen.queryByTestId("checkpoint-revert-button")).toBeNull()
    render(<ThreadOverview threadId="th" />)
    expect(screen.getAllByTestId("checkpoint-revert-button")).toHaveLength(1)
  } finally {
    stores.messagesByThreadId.clear()
    stores.turnsByThreadId.clear()
  }
})
