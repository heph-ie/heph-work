/** @vitest-environment jsdom */
import "./diff-dom.test-support.js"
import type { HephClientContext } from "@heph/plugin-sdk/client"
import {
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react"
import { afterEach, expect, it, vi } from "vitest"
import { GitOverview } from "./GitOverview.js"
import type { GitStatus } from "./useGitSnapshot.js"

afterEach(cleanup)

const scope = { workspaceId: "ws", worktreePath: "/repo" }

function setup(locale = "en", overrides: Partial<GitStatus> = {}) {
  const call = vi.fn().mockResolvedValue({ ok: true })
  const show = vi.fn()
  const ctx = {
    workbench: { getSnapshot: () => ({ locale }) },
    rpc: { call },
    toast: { show },
  } as unknown as HephClientContext
  const change = { path: "src/foo.ts", status: "M", added: 2, deleted: 1 }
  const status: GitStatus = {
    branch: "main",
    headSha: "abc",
    upstream: "origin/main",
    ahead: 3,
    behind: 2,
    clean: false,
    dirty: true,
    activeWriter: false,
    unborn: false,
    detached: false,
    staged: [{ ...change, path: "src/new.ts", status: "R" }],
    unstaged: [change, { ...change, path: "bar.ts" }],
    untracked: ["fresh.md"],
    changedFiles: 4,
    entries: [{ path: "src/new.ts", originalPath: "old.ts", status: "R." }],
    conflicts: [],
    snapshotFingerprint: "fp",
    ...overrides,
  }
  const props = {
    ctx,
    scope,
    status,
    refreshKey: 0,
    onRefresh: vi.fn(),
    onOpen: vi.fn(),
    onHistory: vi.fn(),
    onReview: vi.fn(),
  }
  const result = render(<GitOverview {...props} />)
  return { ...result, call, show, props }
}
const button = (name: string) => screen.getByRole("button", { name })

it("opens each file against its own comparison, toggles groups and reviews all", () => {
  const { props } = setup()
  expect(screen.getByRole("tab", { name: "Changes (4)" })).toBeTruthy()
  expect(screen.getByText("↑3 ↓2")).toBeTruthy()
  fireEvent.click(button("Changes (2)"))
  expect(screen.queryByTitle("src/foo.ts")).toBeNull()
  fireEvent.click(button("Changes (2)"))
  for (const [path, kind] of [
    ["src/new.ts", "staged"],
    ["src/foo.ts", "unstaged"],
    ["fresh.md", "untracked"],
  ]) {
    fireEvent.click(screen.getByTitle(path))
    expect(props.onOpen).toHaveBeenLastCalledWith(path, kind)
  }
  fireEvent.click(button("Review all"))
  expect(props.onReview).toHaveBeenCalledOnce()
  fireEvent.click(button("Refresh"))
  expect(props.onRefresh).toHaveBeenCalledOnce()
})

it.each([
  ["Stage all tracked changes", "stage", ["src/foo.ts", "bar.ts"]],
  ["Stage src/foo.ts", "stage", ["src/foo.ts"]],
  ["Stage fresh.md", "stage", ["fresh.md"]],
  ["Unstage all", "unstage", ["src/new.ts", "old.ts"]],
  ["Unstage src/new.ts", "unstage", ["src/new.ts", "old.ts"]],
] as const)("uses explicit pathspecs for %s", async (label, method, paths) => {
  const { call, props } = setup()
  fireEvent.click(button(label))
  await waitFor(() => expect(props.onRefresh).toHaveBeenCalledOnce())
  expect(call).toHaveBeenCalledWith(`worktree.${method}`, { ...scope, paths })
})

it("keeps the confirmed review token across live updates and reports a stale discard", async () => {
  const { call, show, props, rerender } = setup()
  const discardReviews = [{ path: "fresh.md", reviewToken: "pinned" }]
  call.mockResolvedValue({ discardReviews })
  fireEvent.click(button("Discard changes fresh.md"))
  fireEvent.click(await screen.findByRole("button", { name: "Cancel" }))
  expect(call).toHaveBeenCalledOnce()
  expect(call).toHaveBeenCalledWith("worktree.diff", {
    ...scope,
    kind: "untracked",
    path: "fresh.md",
  })
  fireEvent.click(button("Discard changes fresh.md"))
  await screen.findByRole("dialog")
  rerender(
    <GitOverview
      {...props}
      status={{ ...props.status, snapshotFingerprint: "changed" }}
    />,
  )
  call.mockResolvedValueOnce({ ok: false, code: "STALE_REVIEW" })
  fireEvent.click(button("Discard changes"))
  await waitFor(() =>
    expect(show).toHaveBeenCalledWith(
      expect.objectContaining({
        tone: "fail",
        description: expect.stringContaining("file changed"),
      }),
    ),
  )
  expect(call).toHaveBeenCalledWith("worktree.discard", {
    ...scope,
    files: discardReviews,
  })
})

it("locks staging during a writer turn and localizes the clean state", () => {
  const { props, rerender } = setup("zh-CN", { activeWriter: true })
  expect(button("暂存 fresh.md").hasAttribute("disabled")).toBe(true)
  rerender(
    <GitOverview
      {...props}
      status={{
        ...props.status,
        changedFiles: 0,
        staged: [],
        unstaged: [],
        untracked: [],
      }}
    />,
  )
  expect(screen.getByText("工作区无未提交更改")).toBeTruthy()
  expect(screen.queryByRole("textbox")).toBeNull()
})
