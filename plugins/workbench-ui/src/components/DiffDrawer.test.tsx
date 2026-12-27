/** @vitest-environment jsdom */
import {
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from "@testing-library/react"
import { afterEach, beforeEach, expect, it, vi } from "vitest"
import { en } from "../i18n/en.js"
import { renderMarkdown } from "../lib/markdown.js"
import { DaemonRpcClient } from "../rpc-client.js"
import { DiffDrawer } from "./DiffDrawer.js"
import { TurnStream } from "./TurnStream.js"

const worktreePath = "/repo/worktrees/topic"
const client = new DaemonRpcClient({
  endpoint: { url: "http://localhost", token: "test" },
})
const show = vi.fn()
const stores = {
  message: [] as unknown[],
  turn: [] as unknown[],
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
vi.mock("../app-context.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../app-context.js")>()),
  useApp: () => ({ client, stores, t: en, toast: { show }, preferences: {} }),
}))
vi.mock("../hooks.js", () => ({
  useStore: (store: unknown) => store ?? [],
  useUiSlots: () => [],
}))
const call = vi.spyOn(client, "call")
const status = {
  branch: "topic",
  upstream: "origin/topic",
  ahead: 2,
  behind: 1,
  staged: [{ path: "s.ts", added: 1, deleted: 0 }],
  unstaged: [{ path: "a.ts", added: 2, deleted: 1 }],
  untracked: ["new.ts"],
}
function setup(
  changes: Partial<Omit<typeof status, "upstream">> & {
    upstream?: string | null
  } = {},
  git = true,
) {
  call.mockImplementation(async (method) => {
    switch (method) {
      case "worktree.status":
        if (!git) throw new Error("no git")
        return { ...status, ...changes }
      case "worktree.diff":
        return "diff --git a/a.ts b/a.ts\n@@ -8,2 +41,2 @@\n same\n-old\n+added"
      case "worktree.merge":
        return { ok: false, conflicts: ["a.ts"] }
      case "worktree.revertCheckpoint":
        return { safetyCheckpointId: "safe_1" }
      default:
        return { ok: true }
    }
  })
}
beforeEach(() => {
  vi.clearAllMocks()
  setup()
})
afterEach(cleanup)
function drawer() {
  render(
    <DiffDrawer
      embedded
      title="Changes"
      worktreePath={worktreePath}
      onClose={vi.fn()}
    />,
  )
}
const click = (name: string) =>
  fireEvent.click(screen.getByRole("button", { name }))
it("groups files, updates the index and confirms discard before refreshing both views", async () => {
  drawer()
  await screen.findByTitle("origin/topic")
  for (const name of ["Staged", "Unstaged", "Untracked"])
    expect(screen.getByText(new RegExp(`^${name} · 1`))).toBeTruthy()
  for (const [label, method, path] of [
    ["Stage a.ts", "stage", "a.ts"],
    ["Unstage s.ts", "unstage", "s.ts"],
    ["Stage new.ts", "stage", "new.ts"],
  ]) {
    click(label)
    expect(call).toHaveBeenCalledWith(`worktree.${method}`, {
      worktreePath,
      paths: [path],
    })
    await waitFor(() =>
      expect(screen.getByTestId("diff-refresh").hasAttribute("disabled")).toBe(
        false,
      ),
    )
  }
  click("Discard changes new.ts")
  expect(call).not.toHaveBeenCalledWith("worktree.discard", expect.anything())
  fireEvent.click(
    within(screen.getByRole("dialog")).getByText("Discard changes"),
  )
  expect(call).toHaveBeenCalledWith("worktree.discard", {
    worktreePath,
    paths: ["new.ts"],
  })
  for (const method of ["worktree.status", "worktree.diff"])
    await waitFor(() =>
      expect(call.mock.calls.filter(([name]) => name === method)).toHaveLength(
        5,
      ),
    )
})
it("ignores IME Enter and commits staged changes on ordinary Enter", async () => {
  drawer()
  const input = await screen.findByPlaceholderText("Commit message")
  fireEvent.change(input, { target: { value: "提交" } })
  fireEvent.keyDown(input, { key: "Enter", isComposing: true })
  fireEvent.keyDown(input, { key: "Enter", keyCode: 229 })
  expect(call).not.toHaveBeenCalledWith("worktree.commit", expect.anything())
  fireEvent.keyDown(input, { key: "Enter" })
  expect(call).toHaveBeenCalledWith("worktree.commit", {
    worktreePath,
    message: "提交",
    stageAll: false,
  })
  await waitFor(() => expect(show).toHaveBeenCalled())
})
it("commits all before pushing a new branch", async () => {
  setup({ staged: [], upstream: null })
  drawer()
  fireEvent.change(await screen.findByPlaceholderText("Commit message"), {
    target: { value: "ship" },
  })
  click("Commit & push")
  await waitFor(() =>
    expect(call).toHaveBeenCalledWith("worktree.push", {
      worktreePath,
      setUpstream: true,
    }),
  )
  expect(call).toHaveBeenCalledWith("worktree.commit", {
    worktreePath,
    message: "ship",
    stageAll: true,
  })
  expect(call.mock.calls.slice(2, 4).map(([name]) => name)).toEqual([
    "worktree.commit",
    "worktree.push",
  ])
})
it("lists merge conflicts inline", async () => {
  drawer()
  fireEvent.click(await screen.findByText("Merge back"))
  expect(call).toHaveBeenCalledWith("worktree.merge", { worktreePath })
  expect((await screen.findByRole("alert")).textContent).toContain("a.ts")
})
it("quotes the new line number even when only the diff is available", async () => {
  setup({}, false)
  drawer()
  const quote = vi.fn()
  window.addEventListener("heph:insert-composer-quote", quote, { once: true })
  fireEvent.click(await screen.findByLabelText("Comment on line a.ts:42"))
  expect(screen.queryByPlaceholderText("Commit message")).toBeNull()
  const input = screen.getByPlaceholderText(en.gitDelivery.commentPlaceholder)
  fireEvent.change(input, { target: { value: "why?" } })
  fireEvent.keyDown(input, { key: "Enter", isComposing: true })
  expect(quote).not.toHaveBeenCalled()
  fireEvent.keyDown(input, { key: "Enter" })
  expect(quote.mock.calls[0][0].detail.text).toBe(
    "> `a.ts:42` (`+added`)\n> why?",
  )
})
it("restores a checkpoint only on confirmation and reports the safety ID", async () => {
  render(<TurnStream compact threadId="th" worktreePath={worktreePath} />)
  fireEvent.click(screen.getByTestId("checkpoint-revert-button"))
  expect(screen.getByRole("dialog").textContent).toContain("safety checkpoint")
  expect(call).not.toHaveBeenCalled()
  fireEvent.click(screen.getByTestId("checkpoint-revert-confirm"))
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

it("scopes bulk changes to the selected group", async () => {
  setup({ untracked: ["new.ts", "other.ts"] })
  drawer()
  await screen.findByText("Untracked · 2")
  fireEvent.click(screen.getAllByText("Stage all")[1])
  expect(call).toHaveBeenCalledWith("worktree.stage", {
    worktreePath,
    paths: ["new.ts", "other.ts"],
  })
  await waitFor(() =>
    expect(screen.getByTestId("diff-refresh").hasAttribute("disabled")).toBe(
      false,
    ),
  )
  click("Unstage all")
  expect(call).toHaveBeenCalledWith("worktree.unstage", {
    worktreePath,
    paths: ["s.ts"],
  })
  await waitFor(() => expect(show).toHaveBeenCalledTimes(2))
})

it("allows retrying just the push after a commit succeeded", async () => {
  drawer()
  const input = await screen.findByPlaceholderText("Commit message")
  fireEvent.change(input, { target: { value: "first" } })
  call
    .mockResolvedValueOnce({ sha: "abc" })
    .mockResolvedValueOnce({ ok: false, error: "offline" })
  click("Commit & push")
  await waitFor(() =>
    expect(show).toHaveBeenCalledWith(
      expect.objectContaining({
        tone: "fail",
        description: expect.stringContaining("offline"),
      }),
    ),
  )
  expect((input as HTMLInputElement).value).toBe("")
  await waitFor(() =>
    expect(
      screen.getByRole("button", { name: "Push" }).hasAttribute("disabled"),
    ).toBe(false),
  )
  click("Push")
  await waitFor(() => expect(show).toHaveBeenCalledTimes(2))
  expect(call).toHaveBeenCalledWith("worktree.push", {
    worktreePath,
    setUpstream: false,
  })
  expect(
    call.mock.calls.filter(([method]) => method === "worktree.commit"),
  ).toHaveLength(1)
})

it("renders a linked checkpoint once alongside its agent reply", () => {
  stores.turn.push({
    id: "turn",
    status: "completed",
    triggerMessageId: "m",
    threadId: "th",
    artifactIds: ["art"],
  })
  stores.message.push({
    id: "m",
    threadId: "th",
    authorType: "agent",
    authorLabel: "Agent",
    body: "done",
    artifactIds: [],
    sequence: 1,
    createdAt: new Date().toISOString(),
  })
  try {
    render(<TurnStream compact threadId="th" worktreePath={worktreePath} />)
    expect(screen.getByText("done")).toBeTruthy()
    expect(screen.getAllByTestId("checkpoint-revert-button")).toHaveLength(1)
  } finally {
    stores.message.pop()
    stores.turn.pop()
  }
})
