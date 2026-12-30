/** @vitest-environment jsdom */
import "./diff-dom.test-support.js"
import type { HephClientContext, UiSlotRegistry } from "@heph/plugin-sdk/client"
import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from "@testing-library/react"
import { afterEach, beforeEach, expect, it, vi } from "vitest"
import { type Annotation, annotationsFor } from "./annotations-store.js"
import register from "./client.js"
import { DiffDocument, parseDiffFiles } from "./DiffDocument.js"
import { DiffDrawer } from "./DiffDrawer.js"

const worktreePath = "/repo/worktrees/topic"
const show = vi.fn()
const call = vi.fn<(method: string, params?: unknown) => Promise<unknown>>()
const invoke = vi.fn()
const openTab = vi.fn()
const slots: Partial<UiSlotRegistry> = {}
const listeners = new Set<() => void>()
let snapshot = {
  locale: "en",
  appearance: "light",
  activeWorktreePath: worktreePath,
}
const ctx = {
  ui: {
    register(kind: string, spec: unknown) {
      Object.assign(slots, { [kind]: spec })
    },
  },
  workbench: {
    getSnapshot: () => snapshot,
    subscribe(listener: () => void) {
      listeners.add(listener)
      return () => listeners.delete(listener)
    },
  },
  inspector: { openTab },
  rpc: { call },
  toast: { show },
  actions: { invoke },
} as unknown as HephClientContext
register(ctx)
const status = {
  conflicts: [],
  clean: false,
  dirty: true,
  changedFiles: 3,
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
let notes: Annotation[] = []
function setup(changes: Partial<typeof status> = {}, git = true, patch = diff) {
  call.mockImplementation(async (method, params) => {
    const input = params as Annotation & {
      ids: string[]
      onlyResolved?: boolean
    }
    switch (method) {
      case "diff.annotations.list":
        return notes
      case "diff.annotations.add":
        notes = [
          ...notes,
          { ...input, revision: 1, status: "open", createdAt: 1, updatedAt: 1 },
        ]
        return notes
      case "diff.annotations.update":
      case "diff.annotations.setStatus":
        notes = notes.map((a) =>
          a.id === input.id ? { ...a, ...input, revision: a.revision + 1 } : a,
        )
        return notes
      case "diff.annotations.markSent":
        notes = notes.map((a) =>
          input.ids.includes(a.id)
            ? { ...a, status: "sent", revision: a.revision + 1 }
            : a,
        )
        return notes
      case "diff.annotations.remove":
        notes = notes.filter((a) => a.id !== input.id)
        return notes
      case "diff.annotations.clear":
        notes = notes.filter(
          (a) => input.onlyResolved && a.status !== "resolved",
        )
        return notes
      case "worktree.status":
        if (!git) throw new Error("no git")
        return { ...status, ...changes }
      case "worktree.diff":
        return {
          diff: patch,
          headSha: "abc",
          discardReviews: [
            { path: "a.ts", reviewToken: "tracked" },
            { path: "new.ts", reviewToken: "untracked" },
          ],
        }
      default:
        return { ok: true }
    }
  })
}
beforeEach(() => {
  snapshot = {
    locale: "en",
    appearance: "light",
    activeWorktreePath: worktreePath,
  }
  notes = []
  Object.assign(ctx, { rpc: { call } })
  vi.clearAllMocks()
  setup()
})
afterEach(() => {
  cleanup()
  invoke.mockReset()
  localStorage.removeItem("heph.diffStyle")
  localStorage.removeItem("heph.diffWrap")
})
function renderedDiff(index = 0) {
  return document
    .querySelectorAll("diffs-container")
    [index]?.shadowRoot?.querySelector("pre[data-diff]")
}
function drawer() {
  render(<DiffDocument embedded ctx={ctx} worktreePath={worktreePath} />)
}
const click = (name: string) =>
  fireEvent.click(screen.getByRole("button", { name }))
it("shows older daemon diffs with discard disabled when reviews are missing", async () => {
  const rpc = {
    call: (method: string, params?: unknown) =>
      method === "worktree.diff"
        ? Promise.resolve({ diff })
        : call(method, params),
  }
  Object.assign(ctx, { rpc })
  drawer()
  await screen.findByText("topic")
  expect(
    screen.getByLabelText("Discard changes a.ts").hasAttribute("disabled"),
  ).toBe(true)
  await waitFor(() => expect(renderedDiff()?.textContent).toContain("added"), {
    timeout: 4000,
  })
})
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
  expect(
    screen.getByLabelText("Discard changes large.ts").hasAttribute("disabled"),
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
  invoke.mockReset()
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
    screen.getByRole("navigation", { name: "Changed files tree" }),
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
  click("Open in Files src/lib/new.ts")
  expect(invoke).toHaveBeenCalledWith("workspace.openFile", {
    path: "src/lib/new.ts",
  })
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
    files: [{ path: "new.ts", reviewToken: "untracked" }],
  })
  await waitFor(() =>
    expect(show).toHaveBeenCalledWith({
      title: "Discard changes",
      tone: "done",
    }),
  )
  for (const method of ["worktree.status", "worktree.diff"])
    await waitFor(() =>
      expect(call.mock.calls.filter(([name]) => name === method)).toHaveLength(
        2,
      ),
    )
})
it("reports a stale discard and refreshes the diff without retrying", async () => {
  drawer()
  await screen.findByText("topic")
  click("Discard changes a.ts")
  call.mockResolvedValueOnce({ ok: false, code: "STALE_REVIEW" })
  fireEvent.click(
    within(screen.getByRole("dialog")).getByText("Discard changes"),
  )
  await waitFor(() =>
    expect(show).toHaveBeenCalledWith(
      expect.objectContaining({
        tone: "fail",
        description: expect.stringMatching(/changed.*review/i),
      }),
    ),
  )
  expect(show).not.toHaveBeenCalledWith(
    expect.objectContaining({ tone: "done" }),
  )
  expect(screen.queryByRole("dialog")).toBeNull()
  expect(
    call.mock.calls.filter(([name]) => name === "worktree.diff"),
  ).toHaveLength(2)
  expect(
    call.mock.calls.filter(([name]) => name === "worktree.discard"),
  ).toHaveLength(1)
})
it("pins the new line number even when only the diff is available", async () => {
  setup({}, false)
  drawer()
  const gutter = await waitFor(() => {
    const number = renderedDiff()?.querySelector('[data-column-number="42"]')
    if (!number) throw new Error("Missing new line 42")
    return number
  })
  fireEvent.click(gutter)
  expect(screen.queryByPlaceholderText("Commit message")).toBeNull()
  const input = await screen.findByPlaceholderText(
    "What should the agent change?",
  )
  fireEvent.change(input, { target: { value: "why?" } })
  const submit = screen.getByRole("button", {
    name: "Save comment",
  })
  expect(submit.title).toBe("Save comment")
  expect(submit.textContent).toBe("")
  fireEvent.keyDown(input, { key: "Enter", isComposing: true })
  fireEvent.keyDown(input, { key: "Enter", keyCode: 229 })
  fireEvent.keyDown(input, { key: "Process" })
  expect(invoke).not.toHaveBeenCalled()
  fireEvent.keyDown(input, { key: "Enter" })

  expect(screen.getByText("why?")).toBeTruthy()
  expect(invoke).not.toHaveBeenCalled()
  expect(annotationsFor(worktreePath, ctx.rpc).getSnapshot()[0]).toMatchObject({
    startLine: 42,
    endLine: 42,
    codeExcerpt: "+added",
  })
})

async function line(n: number, shiftKey = false, index = 0) {
  const el = await waitFor(() => {
    const number = renderedDiff(index)?.querySelector(
      `[data-column-number="${n}"]`,
    )
    if (!number) throw new Error("Missing gutter")
    return number
  })
  fireEvent.click(el, { shiftKey })
}
const editor = () =>
  screen.getByPlaceholderText("What should the agent change?")
function typeNote(value: string) {
  fireEvent.change(editor(), { target: { value } })
}
it.each([
  ["en", "Resolution"],
  ["zh-CN", "解决说明"],
])(
  "hydrates and refreshes agent resolutions on focus in %s",
  async (locale, label) => {
    snapshot.locale = locale
    notes = [
      {
        id: "note",
        filePath: "a.ts",
        side: "additions",
        startLine: 42,
        endLine: 42,
        codeExcerpt: "+added",
        body: "Check the boundary",
        status: "sent",
        revision: 1,
        createdAt: 1,
        updatedAt: 1,
      },
    ]
    drawer()
    await screen.findByText("Check the boundary")
    expect(call).toHaveBeenCalledWith("diff.annotations.list", { worktreePath })
    expect(screen.queryByText(label)).toBeNull()
    notes = [
      {
        ...notes[0],
        status: "resolved",
        resolutionNote: "Added a boundary check",
        resolvedByAgentId: "agent",
      },
    ]
    fireEvent.focus(window)
    expect(await screen.findByText("Added a boundary check")).toBeTruthy()
    expect(screen.getByText(label)).toBeTruthy()
    expect(screen.getByText("a.ts L42")).toBeTruthy()
    expect(screen.queryByText("Check the boundary")).toBeNull()
  },
)
it("shows annotation sync errors without hiding the diff and retries on refresh", async () => {
  const rpc = call.getMockImplementation()
  call.mockImplementation(async (method, params) => {
    if (method === "diff.annotations.list")
      throw new Error("Unable to read annotations")
    return rpc?.(method, params)
  })
  drawer()
  expect((await screen.findByRole("alert")).textContent).toContain(
    "Unable to read annotations",
  )
  await screen.findByText("topic")
  setup()
  click("Refresh")
  await waitFor(() => expect(screen.queryByRole("alert")).toBeNull())
})
it("extends a draft backwards, edits, resolves, reopens and deletes", async () => {
  drawer()
  await line(42)
  typeNote("first")
  await line(41, true)
  expect(screen.getByText("L41–L42")).toBeTruthy()
  expect(document.querySelector(".hgd-excerpt")?.textContent).toBe(
    " same\n+added",
  )
  fireEvent.keyDown(editor(), { key: "Enter", shiftKey: true })
  fireEvent.keyDown(editor(), { key: "Enter", metaKey: true })
  click("Collapse all")
  click("Expand all")
  await screen.findByText("first")
  click("Edit")
  typeNote("cancelled")
  fireEvent.keyDown(editor(), { key: "Escape" })
  expect(screen.getByText("first")).toBeTruthy()
  click("Edit")
  typeNote("edited")
  fireEvent.keyDown(editor(), { key: "Enter", isComposing: true })
  click("Save comment")
  expect(screen.getByText("edited")).toBeTruthy()
  click("Resolve")
  expect(screen.queryByText("edited")).toBeNull()
  expect(screen.getByText("Resolved")).toBeTruthy()
  click("Reopen")
  expect(screen.getByTitle("Unresolved comments").textContent).toBe("1")
  click("Delete")
  expect(screen.queryByText("edited")).toBeNull()
  expect(screen.queryByTitle("Unresolved comments")).toBeNull()
})
it("inserts then sends unresolved notes across files and keeps sent cards", async () => {
  setup({}, true, `${diff}\n${diff.replaceAll("a.ts", "b.ts")}`)
  Object.assign(snapshot, { activeWorkspaceId: "ws", activeThreadId: "thread" })
  drawer()
  await line(41)
  typeNote("skip me")
  click("Save comment")
  click("Resolve")
  await line(9)
  typeNote("restore")
  click("Save comment")
  await line(42, false, 1)
  typeNote("revise")
  click("Save comment")
  expect(annotationsFor(worktreePath, ctx.rpc).getSnapshot()).toHaveLength(3)
  invoke.mockResolvedValueOnce({ attached: true })
  click("Insert batch into composer")
  await waitFor(() =>
    expect(
      screen.getByRole("button", { name: "Send 2" }).hasAttribute("disabled"),
    ).toBe(false),
  )
  const text = invoke.mock.calls[0]?.[1].text
  expect(text).toContain("### `a.ts` (L9)")
  expect(text).toContain("-old")
  expect(text).toContain("### `b.ts` (L42)")
  expect(text).not.toContain("skip me")
  const payload = {
    target: { workspaceId: "ws", threadId: "thread" },
    title: "Diff review",
    kind: "generic",
    text,
  }
  expect(invoke).toHaveBeenCalledWith("composer.attachContext", {
    ...payload,
    submit: false,
  })
  expect(screen.queryByText("Sent")).toBeNull()
  invoke.mockResolvedValueOnce({ attached: true, submitted: true })
  click("Send 2")
  expect(await screen.findAllByText("Sent")).toHaveLength(2)
  expect(invoke).toHaveBeenLastCalledWith("composer.attachContext", {
    ...payload,
    submit: true,
  })
  click("Clear resolved")
  expect(screen.queryByText("Resolved")).toBeNull()
  expect(screen.getByText("restore")).toBeTruthy()
  click("Clear all comments")
  expect(screen.queryByText("Sent")).toBeNull()
})
it("keeps a refreshed revision open even if its body matches a pending delivery", async () => {
  drawer()
  await line(42)
  typeNote("same text")
  click("Save comment")
  await waitFor(() => expect(notes).toHaveLength(1))
  const store = annotationsFor(worktreePath, ctx.rpc)
  invoke.mockImplementationOnce(async () => {
    notes = [{ ...notes[0], revision: 3 }]
    await store.refresh()
    return { attached: true, submitted: true }
  })
  await act(async () => {
    click("Send 1")
  })
  expect(store.getSnapshot()[0]).toMatchObject({ status: "open", revision: 3 })
  expect(call).not.toHaveBeenCalledWith(
    "diff.annotations.markSent",
    expect.anything(),
  )
})

it("uses the delivered revision and restores a concurrent edit on send conflict", async () => {
  const rpc = call.getMockImplementation()
  call.mockImplementation(async (method, params) => {
    if (method === "diff.annotations.markSent")
      return { conflict: true, annotations: notes }
    return rpc?.(method, params)
  })
  drawer()
  await line(42)
  typeNote("original")
  click("Save comment")
  await waitFor(() => expect(notes).toHaveLength(1))
  invoke.mockImplementationOnce(async () => {
    notes = [{ ...notes[0], body: "new text", revision: 2 }]
    return { attached: true, submitted: true }
  })
  click("Send 1")
  expect(await screen.findByText("new text")).toBeTruthy()
  expect(call).toHaveBeenCalledWith("diff.annotations.markSent", {
    worktreePath,
    ids: [notes[0].id],
    revisions: { [notes[0].id]: 1 },
  })
  expect(screen.queryByText("Sent")).toBeNull()
})

it("falls back to draft insertion when attachment is unavailable", async () => {
  render(
    <DiffDocument
      embedded
      ctx={{ ...ctx, hasAction: (name) => name === "composer.insertText" }}
      worktreePath={worktreePath}
    />,
  )
  await line(42)
  typeNote("draft")
  click("Save comment")
  await act(async () => {
    click("Send 1")
  })
  expect(invoke).toHaveBeenCalledWith("composer.insertText", {
    text: expect.stringContaining("draft"),
  })
  expect(screen.queryByText("Sent")).toBeNull()
})
it("registers the built-in tab and opens the current worktree from both commands", () => {
  expect(slots.inspectorTab).toMatchObject({
    id: "heph.git-diff/diff",
    title: "Changes",
    kind: "diff",
    order: 10,
    patterns: ["heph://diff/**"],
    priority: "builtin",
  })
  expect(slots.inspectorTab?.getLabel?.()).toBe("Changes")
  expect(slots.command?.id).toBe("panel:diff")
  expect(slots.slashCommand).toMatchObject({
    id: "heph.git-diff/slash-diff",
    name: "diff",
    description: "Open Diff inspector",
  })
  slots.command?.run()
  expect(openTab).toHaveBeenCalledWith("diff", { worktreePath })
  snapshot = { ...snapshot, locale: "zh-CN", activeWorktreePath: "/other" }
  expect(slots.inspectorTab?.getLabel?.()).toBe("变更")
  expect(slots.slashCommand?.description).toBe("打开 Diff 检查面板")
  slots.slashCommand?.run({
    args: "",
    workspaceId: null,
    channelId: null,
    threadId: null,
  })
  expect(openTab).toHaveBeenLastCalledWith("diff", { worktreePath: "/other" })
})

it.each([undefined, "/pinned"])(
  "mounts the inspector with path override %s and reacts to workbench changes",
  async (path) => {
    const container = document.createElement("div")
    document.body.append(container)
    let dispose: (() => void) | undefined
    try {
      await act(async () => {
        dispose =
          slots.inspectorTab?.mount(container, { worktreePath: path }) ??
          undefined
      })
      fireEvent.click(await screen.findByTestId("git-review-all"))
      const theme = () =>
        container
          .querySelector("diffs-container")
          ?.shadowRoot?.querySelector("[data-theme-css]")?.textContent
      await waitFor(() => expect(theme()).toContain("color-scheme: light"))
      expect(call).toHaveBeenCalledWith("worktree.diff", {
        worktreePath: path ?? worktreePath,
      })
      await act(async () => {
        snapshot = {
          locale: "zh-CN",
          appearance: "dark",
          activeWorktreePath: "/next",
        }
        for (const listener of listeners) listener()
      })
      if (!path) fireEvent.click(await screen.findByTestId("git-review-all"))
      expect((await screen.findByTestId("diff-file-tree-toggle")).title).toBe(
        "变更文件树",
      )
      await waitFor(() => expect(theme()).toContain("color-scheme: dark"))
      expect(call).toHaveBeenCalledWith("worktree.diff", {
        worktreePath: path ?? "/next",
      })
    } finally {
      await act(async () => {
        dispose?.()
      })
      container.remove()
    }
  },
)

it("resolves embedded b/ separators against status paths", () => {
  const path = "new b/f.ts"
  expect(
    parseDiffFiles(
      `diff --git a/old b/f.ts b/${path}`,
      new Set([path, "f.ts"]),
    )[0].path,
  ).toBe(path)
})
it("keeps layout controls usable with restricted storage", async () => {
  const denied = () => {
    throw Error("denied")
  }
  const read = vi.spyOn(Storage.prototype, "getItem").mockImplementation(denied)
  const write = vi
    .spyOn(Storage.prototype, "setItem")
    .mockImplementation(denied)
  try {
    drawer()
    fireEvent.click(await screen.findByTestId("diff-layout-split"))
    fireEvent.click(screen.getByTestId("diff-wrap-toggle"))
    expect(write).toHaveBeenCalledTimes(2)
  } finally {
    read.mockRestore()
    write.mockRestore()
  }
})

it("keeps failed submissions and concurrent edits open", async () => {
  drawer()
  await line(42)
  typeNote("initial")
  click("Save comment")
  invoke.mockResolvedValueOnce({ attached: true, submitted: false })
  await act(async () => {
    click("Send 1")
  })
  expect(show).toHaveBeenCalledWith(expect.objectContaining({ tone: "fail" }))
  expect(screen.queryByText("Sent")).toBeNull()
  const pending = Promise.withResolvers<{
    attached: boolean
    submitted: boolean
  }>()
  invoke.mockReturnValueOnce(pending.promise)
  click("Send 1")
  click("Edit")
  typeNote("changed")
  click("Save comment")
  await act(async () => {
    pending.resolve({ attached: true, submitted: true })
  })
  expect(screen.getByText("changed")).toBeTruthy()
  expect(screen.queryByText("Sent")).toBeNull()
})

it("deduplicates file tabs, keeps a draft and returns to Git after closing the last document", async () => {
  render(<DiffDrawer ctx={ctx} worktreePath={worktreePath} embedded />)
  const draft = await screen.findByLabelText("Commit message")
  fireEvent.change(draft, { target: { value: "Fix parser" } })
  for (let i = 0; i < 2; i++) {
    fireEvent.click(screen.getByTitle("a.ts"))
    expect(screen.getAllByTestId("git-document")).toHaveLength(1)
    expect(call).toHaveBeenCalledWith("worktree.diff", {
      worktreePath,
      path: "a.ts",
      kind: "unstaged",
    })
    fireEvent.click(screen.getByTestId("git-overview"))
    expect(
      (screen.getByLabelText("Commit message") as HTMLTextAreaElement).value,
    ).toBe("Fix parser")
  }
  fireEvent.click(screen.getByTestId("git-review-all"))
  expect(screen.getAllByTestId("git-document")).toHaveLength(2)
  click("Close Review all")
  expect(screen.getByTestId("git-document").getAttribute("aria-pressed")).toBe(
    "true",
  )
  click("Close a.ts · Changes")
  expect(screen.getByTestId("git-overview").getAttribute("aria-pressed")).toBe(
    "true",
  )
})

it("shares the overview status with Review all, including an in-flight refresh", async () => {
  render(<DiffDrawer ctx={ctx} worktreePath={worktreePath} embedded />)
  fireEvent.click(await screen.findByTestId("git-review-all"))
  const review = within(await screen.findByTestId("diff-drawer"))
  await review.findByText("topic")
  const reads = (method: string) =>
    call.mock.calls.filter(([name]) => name === method).length
  expect(reads("worktree.status")).toBe(1)

  const pending = Promise.withResolvers<typeof status>()
  const rpc = call.getMockImplementation()
  call.mockImplementation(async (method, params) =>
    method === "worktree.status" ? pending.promise : rpc?.(method, params),
  )
  fireEvent.click(review.getByTestId("diff-refresh"))
  await waitFor(() => expect(reads("worktree.diff")).toBe(2))
  expect(reads("worktree.status")).toBe(2)
  await act(async () => pending.resolve({ ...status, branch: "updated" }))
  expect(await review.findByText("updated")).toBeTruthy()
  fireEvent.click(screen.getByTestId("git-overview"))
  expect(screen.getByText("updated")).toBeTruthy()
})

it("refreshes only the subscribed tree and releases sockets on scope changes and unmount", async () => {
  const sockets: {
    close: ReturnType<typeof vi.fn>
    onmessage?: (event: { data: string }) => void
  }[] = []
  const open = vi.fn(() => {
    const socket = { close: vi.fn() }
    sockets.push(socket)
    return socket
  })
  let state = { ...snapshot, activeWorkspaceId: "w", activeThreadId: "t" }
  const client = {
    ...ctx,
    ws: { open },
    workbench: { ...ctx.workbench, getSnapshot: () => state },
  } as unknown as HephClientContext
  const { unmount } = render(
    <DiffDrawer ctx={client} worktreePath={worktreePath} embedded />,
  )
  await screen.findByTestId("git-review-all")
  expect(open).toHaveBeenCalledWith("/api/git/watch", {
    workspaceId: "w",
    threadId: "t",
  })
  const notify = (threadId: string) =>
    sockets[0].onmessage?.({
      data: JSON.stringify({ type: "git.changed", workspaceId: "w", threadId }),
    })
  const reads = () =>
    call.mock.calls.filter(([method]) => method === "worktree.status").length
  await act(async () => notify("other"))
  expect(reads()).toBe(1)
  await act(async () => notify("t"))
  expect(reads()).toBe(2)
  const draft = screen.getByLabelText<HTMLTextAreaElement>("Commit message")
  fireEvent.change(draft, { target: { value: "manual" } })
  fireEvent.click(screen.getByTitle("a.ts"))
  await act(async () => {
    state = { ...state, activeThreadId: "other" }
    for (const listener of listeners) listener()
  })
  expect(screen.getByTestId("git-document")).toBeTruthy()
  expect(
    screen.getByLabelText<HTMLTextAreaElement>("Commit message").value,
  ).toBe("manual")
  expect(sockets[0].close).toHaveBeenCalledOnce()
  expect(reads()).toBe(3)
  await act(async () => notify("t"))
  expect(reads()).toBe(3)
  unmount()
  expect(sockets[1].close).toHaveBeenCalledOnce()
})

it("backs off failed watch connections and cancels retry on unmount", async () => {
  vi.useFakeTimers()
  try {
    const open = vi.fn(() => {
      throw new Error("offline")
    })
    const client = { ...ctx, ws: { open } }
    const view = render(
      <DiffDrawer
        ctx={client}
        worktreePath={worktreePath}
        workspaceId="w"
        embedded
      />,
    )
    expect(open).toHaveBeenCalledTimes(1)
    await act(async () => vi.advanceTimersByTimeAsync(2999))
    expect(open).toHaveBeenCalledTimes(2)
    await act(async () => vi.advanceTimersByTimeAsync(1))
    expect(open).toHaveBeenCalledTimes(3)
    view.unmount()
    await vi.advanceTimersByTimeAsync(60000)
    expect(open).toHaveBeenCalledTimes(3)
  } finally {
    vi.useRealTimers()
  }
})
