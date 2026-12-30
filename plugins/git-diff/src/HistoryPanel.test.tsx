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
import { HistoryPanel } from "./HistoryPanel.js"

afterEach(cleanup)
const scope = { workspaceId: "w", threadId: "t", worktreePath: "/repo" }
const head = {
  sha: "a".repeat(40),
  authorName: "Ada",
  subject: "Fix parser",
  authoredAt: "2026-12-01T02:00:00Z",
}
const older = { ...head, subject: "Add parser", sha: "b".repeat(40) }

function setup(locale = "en") {
  const state = { locale }
  const call = vi.fn(async (method: string, input: Record<string, string>) => {
    if (method === "worktree.branches")
      return { local: [{ name: "main" }], remote: [{ name: "origin/topic" }] }
    if (method === "worktree.commitDiff")
      return {
        files: [
          { path: "src/main.ts", added: 6, deleted: 3 },
          { path: "icon.png", added: 0, deleted: 0 },
        ],
      }
    if (input.author || input.search)
      return { commits: [], pinnedSha: head.sha }
    return {
      pinnedSha: head.sha,
      commits: [input.cursor ? older : head],
      nextCursor: input.cursor ? null : "page2",
    }
  })
  const ctx = {
    rpc: { call },
    workbench: { subscribe: () => () => {}, getSnapshot: () => state },
  } as unknown as HephClientContext
  const onOpen = vi.fn()
  const panel = (refreshKey: number, worktreePath = scope.worktreePath) => (
    <HistoryPanel
      {...{ ctx, scope: { ...scope, worktreePath }, onOpen, refreshKey }}
    />
  )
  const { rerender } = render(panel(0))
  return { onOpen, call, refresh: (path?: string) => rerender(panel(1, path)) }
}

it("loads pinned pages, requests a summary on expansion and opens a file by full SHA", async () => {
  const { call, onOpen, refresh } = setup()
  fireEvent.click(await screen.findByText("Load more"))
  fireEvent.click(await screen.findByText("Add parser"))
  expect(screen.getByText("Fix parser")).toBeTruthy()
  expect(call).toHaveBeenCalledWith("worktree.log", {
    ...scope,
    ref: "HEAD",
    cursor: "page2",
  })
  expect(await screen.findByText("2 files changed")).toBeTruthy()
  expect(screen.getAllByText("+6")).toHaveLength(2)
  expect(screen.getAllByText("−3")).toHaveLength(2)
  expect(call).toHaveBeenCalledWith("worktree.commitDiff", {
    ...scope,
    sha: older.sha,
    summaryOnly: true,
  })
  refresh()
  await waitFor(() =>
    expect(call.mock.calls.filter(([m]) => m === "worktree.log")).toHaveLength(
      3,
    ),
  )
  fireEvent.click(screen.getByText("icon.png"))
  expect(onOpen).toHaveBeenCalledWith("icon.png", older.sha)
  fireEvent.click(screen.getByText("Add parser"))
  expect(screen.queryByText("icon.png")).toBeNull()
})

it("filters by remote branch, author and message with a fresh traversal", async () => {
  const { call } = setup("zh-CN")
  await screen.findByText("Fix parser")
  fireEvent.click(screen.getByRole("combobox"))
  fireEvent.click(await screen.findByText("origin/topic"))
  const author = screen.getByLabelText("作者")
  fireEvent.change(author, { target: { value: " Ada " } })
  fireEvent.keyDown(author, { key: "Enter", isComposing: true })
  fireEvent.change(screen.getByLabelText("搜索提交信息"), {
    target: { value: "修复" },
  })
  expect(await screen.findByText("暂无提交")).toBeTruthy()
  expect(call).toHaveBeenCalledWith("worktree.log", {
    ...scope,
    ref: "refs/remotes/origin/topic",
    author: "Ada",
    search: "修复",
  })
  expect(call).toHaveBeenCalledWith("worktree.branches", {
    workspaceId: "w",
    threadId: "t",
  })
})

it("retains branch options during refresh and resets to HEAD on checkout change", async () => {
  const { call, refresh } = setup()
  await screen.findByText("Fix parser")
  fireEvent.click(screen.getByRole("combobox"))
  fireEvent.click(await screen.findByText("origin/topic"))
  refresh()
  expect(screen.getByRole("combobox").textContent).toContain("origin/topic")
  expect(
    call.mock.calls.filter(([method]) => method === "worktree.branches"),
  ).toHaveLength(2)
  refresh("/other")
  await screen.findByText("Fix parser")
  expect(call).toHaveBeenCalledWith("worktree.log", {
    ...scope,
    worktreePath: "/other",
    ref: "HEAD",
  })
})
