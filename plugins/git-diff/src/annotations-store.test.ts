/** @vitest-environment jsdom */
import { afterEach, expect, it, vi } from "vitest"
import {
  createAnnotationsStore,
  formatReviewBatch,
} from "./annotations-store.js"

const input = {
  filePath: "a.ts",
  side: "additions" as const,
  startLine: 12,
  endLine: 18,
  body: "  simplify  ",
  codeExcerpt: "+const x = 1",
}
const key = "heph.diffAnnotations.v1:/one"
afterEach(() => {
  vi.restoreAllMocks()
  sessionStorage.clear()
})
it("publishes stable snapshots and restores multiple files only in their worktree", () => {
  const store = createAnnotationsStore("/one")
  const listener = vi.fn()
  const unsubscribe = store.subscribe(listener)
  const first = store.add(input)
  const snapshot = store.getSnapshot()
  expect(store.getSnapshot()).toBe(snapshot)
  unsubscribe()
  const second = store.add({ ...input, filePath: "b.ts" })
  expect(listener).toHaveBeenCalledTimes(1)
  expect(snapshot).toEqual([first])
  expect(first.body).toBe("simplify")
  expect(JSON.parse(sessionStorage.getItem(key) ?? "null")).toEqual([
    first,
    second,
  ])
  expect(createAnnotationsStore("/two").getSnapshot()).toEqual([])
  expect(createAnnotationsStore("/one").getSnapshot()).toEqual([first, second])
  store.clearAll()
  expect(sessionStorage.getItem(key)).toBeNull()
})
it("protects resolved notes and reopens sent feedback on edits", () => {
  const store = createAnnotationsStore("/one")
  const a = store.add(input)
  const b = store.add(input)
  store.setStatus(b.id, "resolved")
  store.markSent([a.id, b.id])
  expect(store.getSnapshot().map((n) => n.status)).toEqual(["sent", "resolved"])
  store.clearResolved()
  store.update(a.id, " revised ")
  expect(createAnnotationsStore("/one").getSnapshot()).toEqual([
    expect.objectContaining({ id: a.id, status: "open", body: "revised" }),
  ])
  store.remove(a.id)
  expect(store.getSnapshot()).toEqual([])
})
it("retains valid records from damaged storage and works without writes", () => {
  sessionStorage.setItem(key, "{")
  const store = createAnnotationsStore("/one")
  expect(store.getSnapshot()).toEqual([])
  const note = store.add(input)
  sessionStorage.setItem(
    key,
    JSON.stringify([null, note, note, { ...note, id: "bad", endLine: 1 }]),
  )
  expect(createAnnotationsStore("/one").getSnapshot()).toEqual([note])
  vi.spyOn(Storage.prototype, "setItem").mockImplementation(() => {
    throw new Error("quota")
  })
  store.update(note.id, "offline")
  expect(store.getSnapshot()[0]?.body).toBe("offline")
})
it("groups by file, orders ranges, preserves fences and omits resolved comments", () => {
  const a = createAnnotationsStore("/one").add(input)
  const text = formatReviewBatch([
    a,
    { ...a, filePath: "b.ts", status: "sent" },
    { ...a, startLine: 4, endLine: 4, codeExcerpt: "+```", body: "early" },
    { ...a, status: "resolved", body: "omit" },
  ])
  expect(text).toContain("### `a.ts` (L4)\n\n````diff\n+```\n````\n\nearly")
  expect(text).toContain("#### (L12–L18)")
  expect(text.indexOf("####")).toBeLessThan(text.indexOf("### `b.ts`"))
  expect(text).not.toContain("omit")
  expect(formatReviewBatch([])).toBe("")
})
