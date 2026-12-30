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
import { DiffDocument } from "./DiffDocument.js"

afterEach(cleanup)

const diff = `diff --git a/main.ts b/main.ts
index 1234567..abcdef0 100644
--- a/main.ts
+++ b/main.ts
@@ -1,1 +1,2 @@
-old
+added
+more`

function context() {
  const snapshot = { locale: "en", appearance: "light" }
  const revision = {
    path: "main.ts",
    leftFingerprint: "before",
    rightFingerprint: "after",
  }
  let notes: unknown[] = []
  const call = vi.fn(async (method: string, input: object) => {
    if (method === "diff.annotations.add")
      notes = [
        { ...input, status: "open", revision: 1, createdAt: 1, updatedAt: 1 },
      ]
    if (method.startsWith("diff.annotations.")) return notes
    return { diff, files: [{ ...revision }] }
  })
  const ctx = {
    rpc: { call },
    workbench: { subscribe: () => () => {}, getSnapshot: () => snapshot },
  } as unknown as HephClientContext
  return { ctx, call, revision }
}
it.each(["leftFingerprint", "rightFingerprint"] as const)(
  "moves multiline comments off the gutter when %s changes",
  async (field) => {
    const { ctx, call, revision } = context()
    const target = { kind: "unstaged", path: "main.ts" } as const
    const view = (refreshKey: number) => (
      <DiffDocument
        embedded
        ctx={ctx}
        worktreePath="/repo"
        document={target}
        refreshKey={refreshKey}
      />
    )
    const { rerender } = render(view(0))
    expect(
      screen.getByTestId("diff-wrap-toggle").getAttribute("aria-pressed"),
    ).toBe("true")
    expect(call).toHaveBeenCalledWith("worktree.diff", {
      worktreePath: "/repo",
      ...target,
    })
    const line = await waitFor(
      () => {
        const cells = document
          .querySelector("diffs-container")
          ?.shadowRoot?.querySelectorAll('[data-column-number="1"]')
        if (!cells?.length) throw new Error("Missing gutter")
        return cells[cells.length - 1]
      },
      { timeout: 4000 },
    )
    fireEvent.click(line)
    const second = document
      .querySelector("diffs-container")
      ?.shadowRoot?.querySelector('[data-column-number="2"]')
    if (!second) throw new Error("Missing second line")
    fireEvent.click(second, { shiftKey: true })
    const editor = await screen.findByPlaceholderText(
      "What should the agent change?",
    )
    fireEvent.change(editor, { target: { value: "Fix this" } })
    fireEvent.keyDown(editor, { key: "Enter" })
    await waitFor(() =>
      expect(call).toHaveBeenCalledWith(
        "diff.annotations.add",
        expect.objectContaining({
          comparisonKind: "unstaged",
          leftFingerprint: "before",
          rightFingerprint: "after",
          codeExcerpt: "+added\n+more",
          startLine: 1,
          endLine: 2,
        }),
      ),
    )
    expect(screen.getByRole("button", { name: "Send 1" })).toBeTruthy()
    revision[field] = "changed"
    rerender(view(1))
    expect(await screen.findByText("Outdated")).toBeTruthy()
    expect(screen.getByText("+added +more")).toBeTruthy()
    expect(screen.getByText("Fix this")).toBeTruthy()
    expect(screen.queryByRole("button", { name: "Send 1" })).toBeNull()
    expect(screen.queryByTitle("Unresolved comments")).toBeNull()
  },
)

it("keeps historical comparisons pinned to the selected SHA during live refresh", async () => {
  const { ctx, call } = context()
  const target = {
    kind: "commit",
    sha: "a".repeat(40),
    path: "main.ts",
  } as const
  const view = (refreshKey: number) => (
    <DiffDocument
      embedded
      ctx={ctx}
      worktreePath="/repo"
      document={target}
      refreshKey={refreshKey}
    />
  )
  const { rerender } = render(view(0))
  await screen.findByText("main.ts")
  expect(screen.getByText("aaaaaaa")).toBeTruthy()
  expect(call).toHaveBeenCalledWith("worktree.commitDiff", {
    worktreePath: "/repo",
    ...target,
  })
  expect(screen.queryByTitle("Discard changes")).toBeNull()
  rerender(view(1))
  expect(
    call.mock.calls.filter(([method]) => method === "worktree.commitDiff"),
  ).toHaveLength(1)
})
