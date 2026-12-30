/** @vitest-environment jsdom */
import "./diff-dom.test-support.js"
import type { HephClientContext } from "@heph/plugin-sdk/client"
import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react"
import { afterEach, beforeEach, expect, it, vi } from "vitest"
import {
  GitActionFeedback,
  GitActionsMenu,
  useGitActions,
} from "./GitActionsMenu.js"
import { QuickCommitBar } from "./QuickCommitBar.js"
import type { GitStatus } from "./useGitSnapshot.js"

const scope = { workspaceId: "workspace", worktreePath: "/repo" }
const change = { path: "tracked", status: "M", added: 1, deleted: 0 }
const clean: GitStatus = {
  branch: "main",
  upstream: null,
  headSha: "abc",
  unborn: false,
  detached: false,
  ahead: 0,
  behind: 0,
  dirty: false,
  clean: true,
  changedFiles: 0,
  staged: [],
  unstaged: [],
  untracked: [],
  conflicts: [],
  activeWriter: false,
  snapshotFingerprint: "fingerprint",
}
const call = vi.fn<(method: string, params: unknown) => Promise<unknown>>()
const onRefresh = vi.fn()
function Harness({
  locale = "en",
  ...changes
}: Partial<GitStatus> & { locale?: string }) {
  const ctx = {
    workbench: { getSnapshot: () => ({ locale }) },
    rpc,
  } as unknown as HephClientContext
  const actions = useGitActions({
    ctx,
    status: { ...clean, unstaged: [change], ...changes },
    scope,
    onRefresh,
  })
  return (
    <>
      <GitActionsMenu actions={actions} />
      <GitActionFeedback actions={actions} />
      <QuickCommitBar actions={actions} />
    </>
  )
}
const rpc = { call }
const message = () => screen.getByRole<HTMLTextAreaElement>("textbox")
const edit = (value: string) =>
  fireEvent.change(message(), { target: { value } })
const click = (name: string) =>
  fireEvent.click(screen.getByRole("button", { name }))
const menu = (name: string) => {
  click("Git actions")
  fireEvent.click(screen.getByRole("menuitem", { name }))
}
beforeEach(() => {
  call.mockReset().mockResolvedValue({ ok: true })
  onRefresh.mockReset()
})
afterEach(cleanup)

it("hides the clean bar and blocks untracked-only, conflicted and writer-locked commits", () => {
  const view = render(<Harness {...clean} />)
  expect(screen.queryByRole("textbox")).toBeNull()
  view.rerender(<Harness unstaged={[]} untracked={["new"]} />)
  screen.getByText("Click + to stage untracked files first")
  edit("manual")
  expect(
    screen.getByRole<HTMLButtonElement>("button", { name: "Commit" }).disabled,
  ).toBe(true)
  view.rerender(<Harness conflicts={["file"]} />)
  screen.getByText("Resolve merge conflicts first")
  fireEvent.keyDown(message(), { key: "Enter" })
  view.rerender(<Harness activeWriter locale="zh-CN" />)
  screen.getByText(/正在写入/)
  fireEvent.keyDown(message(), { key: "Enter" })
  expect(call).not.toHaveBeenCalled()
})

it.each(["staged", "tracked"] as const)(
  "commits %s by fingerprint with IME and multiline guards",
  async (mode) => {
    render(
      <Harness
        staged={mode === "staged" ? [change] : []}
        untracked={["new"]}
      />,
    )
    screen.getByRole("button", { name: `Commit ${mode} (1)` })
    edit("manual")
    for (const key of [
      { key: "Enter", keyCode: 229 },
      { key: "Enter", isComposing: true },
      { key: "Process" },
      { key: "Enter", shiftKey: true },
    ])
      expect(fireEvent.keyDown(message(), key)).toBe(true)
    expect(call).not.toHaveBeenCalled()
    fireEvent.keyDown(message(), { key: "Enter" })
    await waitFor(() => expect(message().value).toBe(""))
    expect(call.mock.calls).toEqual([
      [
        "worktree.commit",
        { ...scope, mode, message: "manual", expectedSnapshot: "fingerprint" },
      ],
    ])
  },
)

it("writes a generated draft without submitting, and preserves edits even after undo", async () => {
  call.mockResolvedValueOnce({ message: "generated" })
  render(<Harness />)
  click("AI Generate Commit Message")
  await waitFor(() => expect(message().value).toBe("generated"))
  expect(call).toHaveBeenCalledWith("worktree.generateCommitMessage", {
    ...scope,
    mode: "tracked",
    locale: "en",
    requestId: expect.any(String),
  })
  const draft = Promise.withResolvers<{ message: string }>()
  call.mockReturnValueOnce(draft.promise)
  click("AI Generate Commit Message")
  edit("temporary")
  edit("generated")
  await act(async () => draft.resolve({ message: "late" }))
  expect(message().value).toBe("generated")
  expect(call).toHaveBeenCalledTimes(2)
})

it.each(["cancel", "switch", "unmount"])(
  "cancels in-flight generation on %s",
  async (reason) => {
    const draft = Promise.withResolvers<{ message: string }>()
    call.mockReturnValueOnce(draft.promise)
    const view = render(
      <Harness
        snapshotFingerprint={
          reason === "unmount" ? "" : clean.snapshotFingerprint
        }
      />,
    )
    click("AI Generate Commit Message")
    const { requestId } = call.mock.calls[0][1] as { requestId: string }
    if (reason === "cancel") click("Cancel generation")
    if (reason === "switch")
      view.rerender(<Harness snapshotFingerprint="next" />)
    if (reason === "unmount") view.unmount()
    expect(call).toHaveBeenCalledWith("worktree.cancelGeneration", {
      requestId,
    })
    await act(async () => draft.resolve({ message: "late" }))
    if (reason !== "unmount") expect(message().value).toBe("")
  },
)

it("retries only the failed push after commit leaves a clean tree", async () => {
  call
    .mockResolvedValueOnce({ ok: true, sha: "new-sha" })
    .mockResolvedValueOnce({ ok: false, error: "offline" })
  const view = render(<Harness />)
  edit("fix")
  menu("Commit & Push")
  await screen.findByText("offline")
  expect(call).toHaveBeenCalledWith("worktree.push", {
    ...scope,
    branch: clean.branch,
    expectedBranch: clean.branch,
    expectedHead: "new-sha",
  })
  view.rerender(<Harness {...clean} />)
  click("Retry Push")
  await waitFor(() => expect(screen.queryByRole("alert")).toBeNull())
  expect(call.mock.calls.map(([method]) => method)).toEqual([
    "worktree.commit",
    "worktree.push",
    "worktree.push",
  ])
})

it("preserves a stale draft and skips push when commit fails", async () => {
  call.mockResolvedValueOnce({ ok: false, code: "STALE_REVIEW" })
  render(<Harness />)
  edit("fix")
  menu("Commit & Push")
  await screen.findByText(/refreshed snapshot/)
  expect(message().value).toBe("fix")
  expect(call).toHaveBeenCalledTimes(1)
})

it("pulls ff-only and applies the newest stash by immutable oid", async () => {
  render(<Harness />)
  menu("Pull (ff-only)")
  await waitFor(() => expect(onRefresh).toHaveBeenCalledTimes(1))
  expect(call).toHaveBeenCalledWith("worktree.pull", {
    ...scope,
    strategy: "ff-only",
    expectedBranch: clean.branch,
    expectedHead: clean.headSha,
  })
  call.mockResolvedValueOnce([{ stashOid: "latest" }, { stashOid: "old" }])
  menu("Unstash (Apply)")
  await waitFor(() => expect(onRefresh).toHaveBeenCalledTimes(2))
  expect(call).toHaveBeenCalledWith("worktree.unstash", {
    ...scope,
    mode: "apply",
    stashOid: "latest",
  })
})

it("merges only after confirmation and pins the selected source and destination", async () => {
  call.mockResolvedValueOnce({
    current: "main",
    local: [
      { name: "main", sha: "a" },
      { name: "feature", sha: "b" },
    ],
    remote: [],
  })
  render(<Harness {...clean} />)
  menu("Merge")
  await screen.findByRole("dialog")
  expect(call).toHaveBeenCalledTimes(1)
  click("Confirm merge")
  await waitFor(() =>
    expect(call).toHaveBeenCalledWith("worktree.mergeBranch", {
      ...scope,
      sourceRef: "refs/heads/feature",
      expectedSourceSha: "b",
      expectedTargetBranch: "main",
      expectedTargetSha: "a",
      strategy: "merge",
    }),
  )
})

it("refreshes both merge commits on stale review and waits for renewed confirmation", async () => {
  const branches = (sha: string) => ({
    current: "main",
    local: [
      { name: "main", sha },
      { name: "feature", sha: "source" },
    ],
    remote: [],
  })
  call
    .mockResolvedValueOnce(branches("first"))
    .mockResolvedValueOnce({ ok: false, code: "STALE_REVIEW" })
    .mockResolvedValueOnce(branches("next"))
  const view = render(<Harness {...clean} />)
  menu("Merge")
  await screen.findByText("source → first")
  view.rerender(<Harness {...clean} headSha="next" />)
  click("Confirm merge")
  await screen.findByText("source → next")
  expect(screen.getByRole("dialog").textContent).toContain("Changes detected")
  expect(call).toHaveBeenCalledTimes(3)
  expect(call).toHaveBeenNthCalledWith(
    2,
    "worktree.mergeBranch",
    expect.objectContaining({ expectedTargetSha: "first" }),
  )
  click("Confirm merge")
  await waitFor(() =>
    expect(call).toHaveBeenNthCalledWith(
      4,
      "worktree.mergeBranch",
      expect.objectContaining({ expectedTargetSha: "next" }),
    ),
  )
})

it.each([{ snapshotFingerprint: "next" }, { staged: [change] }])(
  "invalidates only generated drafts on %o",
  async (next) => {
    call.mockResolvedValueOnce({ message: "generated" })
    const view = render(<Harness />)
    click("AI Generate Commit Message")
    await waitFor(() => expect(message().value).toBe("generated"))
    view.rerender(<Harness {...next} />)
    expect(message().value).toBe("")
    edit("manual")
    view.rerender(<Harness />)
    expect(message().value).toBe("manual")
  },
)

it("clears a failed push retry when another action succeeds", async () => {
  call.mockResolvedValueOnce({ ok: false, error: "offline" })
  render(<Harness />)
  menu("Push")
  await screen.findByText("Retry Push")
  menu("Fetch")
  await waitFor(() => expect(onRefresh).toHaveBeenCalledTimes(2))
  expect(screen.queryByRole("alert")).toBeNull()
})

it("reports authentication errors without suggesting a merge", async () => {
  call.mockResolvedValueOnce({ ok: false, code: "AUTH_INVALID" })
  render(<Harness />)
  menu("Push")
  expect(await screen.findByText("Reconnect your Git account.")).toBeTruthy()
})
