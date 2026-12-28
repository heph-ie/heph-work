/** @vitest-environment jsdom */
import "./diff-dom.test-support.js"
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
const diff = `diff --git a/a.ts b/a.ts
index 1234567..abcdef0 100644
--- a/a.ts
+++ b/a.ts
@@ -8,2 +41,2 @@
 same
-old
+added`
function setup(changes: Partial<typeof status> = {}, git = true, patch = diff) {
  call.mockImplementation(async (method) => {
    switch (method) {
      case "worktree.status":
        if (!git) throw new Error("no git")
        return { ...status, ...changes }
      case "worktree.diff":
        return patch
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
afterEach(() => {
  cleanup()
  localStorage.removeItem("heph.diffStyle")
  localStorage.removeItem("heph.diffWrap")
})
function renderedDiff(index = 0) {
  return document
    .querySelectorAll("diffs-container")
    [index]?.shadowRoot?.querySelector("pre[data-diff]")
}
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
it("reviews changes with totals, untracked files and a single expand toggle", async () => {
  setup(
    { untracked: ["new.ts", "large.ts"] },
    true,
    `${diff}\ndiff --git a/new.ts b/new.ts\n@@ -0,0 +1,2 @@\n+first\n+second`,
  )
  drawer()
  await screen.findByText("topic")
  expect(screen.getByText("4 files")).toBeTruthy()
  expect(screen.getByText("+4")).toBeTruthy()
  expect(screen.getAllByText("-1")).toHaveLength(2)
  expect(screen.getAllByText("U")).toHaveLength(2)
  expect(screen.getByText("new.ts")).toBeTruthy()
  expect(screen.getByText("large.ts")).toBeTruthy()
  expect(
    screen.getByLabelText("Discard changes s.ts").hasAttribute("disabled"),
  ).toBe(true)
  expect(screen.queryByPlaceholderText("Commit message")).toBeNull()
  expect(
    screen.queryByRole("button", { name: /^(un)?stage|^commit|^push|^merge/i }),
  ).toBeNull()
  await waitFor(() => expect(renderedDiff()?.textContent).toContain("added"), {
    timeout: 4000,
  })
  expect(
    renderedDiff()
      ?.querySelector('[data-column-number="41"] [data-line-number-content]')
      ?.getAttribute("data-old-number"),
  ).toBe("8")
  expect(renderedDiff()?.textContent).not.toMatch(
    /diff --git|index 1234567|--- a\/|\+\+\+ b\//,
  )
  expect(screen.queryByText(/diff --git/)).toBeNull()
  click("Collapse all")
  expect(document.querySelector("diffs-container")).toBeNull()
  click("Expand all")
  await waitFor(() => expect(renderedDiff(1)?.textContent).toContain("first"))
  expect(renderedDiff()?.textContent).toContain("added")
})
it("persists the split layout and wrapping and returns to unified scrolling", async () => {
  drawer()
  await screen.findByText("topic")
  fireEvent.click(screen.getByTestId("diff-layout-split"))
  fireEvent.click(screen.getByTestId("diff-wrap-toggle"))
  expect(localStorage.getItem("heph.diffStyle")).toBe("split")
  expect(localStorage.getItem("heph.diffWrap")).toBe("true")
  cleanup()
  drawer()
  await waitFor(() =>
    expect(renderedDiff()?.getAttribute("data-diff-type")).toBe("split"),
  )
  expect(renderedDiff()?.getAttribute("data-overflow")).toBe("wrap")
  fireEvent.click(screen.getByTestId("diff-layout-unified"))
  fireEvent.click(screen.getByTestId("diff-wrap-toggle"))
  await waitFor(() =>
    expect(renderedDiff()?.getAttribute("data-diff-type")).toBe("single"),
  )
  expect(renderedDiff()?.getAttribute("data-overflow")).toBe("scroll")
})
it("jumps from a nested changed file to its collapsed card and opens it in Files", async () => {
  setup({ untracked: ["src/lib/new.ts"] })
  drawer()
  await screen.findByText("topic")
  click("Collapse all")
  const toggle = screen.getByTestId("diff-file-tree-toggle")
  fireEvent.click(toggle)
  const tree = within(
    screen.getByRole("navigation", { name: en.gitDelivery.fileTree }),
  )
  const folder = tree.getByText("lib").closest("details")
  expect(
    folder?.parentElement?.closest("details")?.querySelector("summary")
      ?.textContent,
  ).toBe("src")
  fireEvent.click(tree.getByText("lib"))
  expect(folder?.open).toBe(false)
  fireEvent.click(tree.getByText("lib"))
  const card = screen.getByText("src/lib/new.ts").closest("button")
  expect(card?.getAttribute("aria-expanded")).toBe("false")
  const scroll = vi.fn()
  const original = Object.getOwnPropertyDescriptor(
    HTMLElement.prototype,
    "scrollIntoView",
  )
  Object.defineProperty(HTMLElement.prototype, "scrollIntoView", {
    value: scroll,
    configurable: true,
  })
  try {
    fireEvent.click(tree.getByText("new.ts"))
    await waitFor(() => expect(scroll).toHaveBeenCalled())
    expect(card?.getAttribute("aria-expanded")).toBe("true")
  } finally {
    if (original)
      Object.defineProperty(HTMLElement.prototype, "scrollIntoView", original)
    else Reflect.deleteProperty(HTMLElement.prototype, "scrollIntoView")
  }
  fireEvent.click(toggle)
  expect(screen.queryByRole("navigation")).toBeNull()
  const open = vi.fn()
  window.addEventListener("heph:open-workspace-file", open, { once: true })
  click(`${en.gitDelivery.openInFiles} src/lib/new.ts`)
  expect(open.mock.calls[0][0].detail).toEqual({ path: "src/lib/new.ts" })
})
it("matches quoted UTF-8 paths against untracked files", async () => {
  setup(
    { staged: [], unstaged: [], untracked: ["新.ts"] },
    true,
    'diff --git "a/\\346\\226\\260.ts" "b/\\346\\226\\260.ts"\n@@ -0,0 +1 @@\n+hello',
  )
  drawer()
  expect(await screen.findByText("新.ts")).toBeTruthy()
  expect(screen.getByText("1 file")).toBeTruthy()
  expect(screen.getByText("U")).toBeTruthy()
  await waitFor(() => expect(renderedDiff()?.textContent).toContain("hello"))
})
it("shows a clean working tree when status and diff are empty", async () => {
  setup({ staged: [], unstaged: [], untracked: [] }, true, "")
  drawer()
  expect(await screen.findByText("Working tree is clean")).toBeTruthy()
})
it("confirms discard before refreshing both status and diff", async () => {
  drawer()
  await screen.findByText("topic")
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
        2,
      ),
    )
})
it("quotes the new line number even when only the diff is available", async () => {
  setup({}, false)
  drawer()
  const quote = vi.fn()
  window.addEventListener("heph:insert-composer-quote", quote, { once: true })
  const gutter = await waitFor(() => {
    const number = renderedDiff()?.querySelector('[data-column-number="42"]')
    if (!number) throw new Error("Missing new line 42")
    return number
  })
  fireEvent.click(gutter)
  expect(screen.queryByPlaceholderText("Commit message")).toBeNull()
  const input = await screen.findByPlaceholderText(
    en.gitDelivery.commentPlaceholder,
  )
  fireEvent.change(input, { target: { value: "why?" } })
  const submit = screen.getByRole("button", {
    name: en.gitDelivery.insertComment,
  })
  expect(submit.title).toBe(en.gitDelivery.insertComment)
  expect(submit.textContent).toBe("")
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
