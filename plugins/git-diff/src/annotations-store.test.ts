/** @vitest-environment jsdom */
import { expect, it, vi } from "vitest"
import {
  annotationsFor,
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
const note = {
  ...input,
  body: "simplify",
  id: "first",
  revision: 1,
  status: "open" as const,
  createdAt: 1,
  updatedAt: 1,
}
const worktreePath = "/one"

it.each(["resolve", "reject"] as const)(
  "drops queued writes and ignores a late list %s after revocation",
  async (settlement) => {
    const lifetime = new AbortController()
    const first = Promise.withResolvers<unknown>()
    const call = vi
      .fn()
      .mockReturnValueOnce(first.promise)
      .mockResolvedValue([])
    const client = { call, signal: lifetime.signal }
    const store = annotationsFor(worktreePath, client)
    const loading = store.refresh()
    await Promise.resolve()
    store.add(input)
    store.clearAll()
    store.add(input)
    expect(store.getSnapshot()).toHaveLength(1)
    lifetime.abort()
    if (settlement === "resolve") first.resolve([note])
    else first.reject(new Error("old daemon closed"))
    await loading
    await store.refresh()
    expect(call.mock.calls).toEqual([
      ["diff.annotations.list", { worktreePath }],
    ])
    expect(store.getSnapshot()).toEqual([])
    expect(store.getError()).toBeUndefined()
    const next = annotationsFor(worktreePath, {
      call: vi.fn().mockResolvedValue([note]),
    })
    await next.refresh()
    expect(next.getSnapshot()).toEqual([note])
    expect(store.getSnapshot()).toEqual([])
  },
)

it("shares a stable snapshot only within a client and worktree", async () => {
  const call = vi.fn().mockResolvedValue([note])
  const client = { call }
  const store = annotationsFor(worktreePath, client)
  const listener = vi.fn()
  const unsubscribe = store.subscribe(listener)
  await store.refresh()
  unsubscribe()
  expect(call).toHaveBeenCalledWith("diff.annotations.list", { worktreePath })
  expect(store.getSnapshot()).toEqual([note])
  expect(annotationsFor(worktreePath, client).getSnapshot()).toBe(
    store.getSnapshot(),
  )
  expect(annotationsFor("/two", client).getSnapshot()).toEqual([])
  expect(annotationsFor(worktreePath, { call }).getSnapshot()).toEqual([])
  await store.refresh()
  expect(listener).toHaveBeenCalledTimes(1)
})

it("keeps optimistic edits over late hydration and sends mutations in order", async () => {
  const call = vi.fn().mockResolvedValueOnce([note])
  const store = createAnnotationsStore(worktreePath, { call })
  const hydration = store.refresh()
  const added = store.add(input)
  expect(added.body).toBe("simplify")
  store.update(added.id, " revised ")
  expect(store.getSnapshot()).toEqual([
    { ...added, revision: 2, body: "revised", updatedAt: expect.any(Number) },
  ])
  const saved = { ...added, revision: 2, body: "revised", updatedAt: 10 }
  call.mockResolvedValueOnce([note, added]).mockResolvedValue([note, saved])
  await hydration
  expect(store.getSnapshot().map((a) => a.body)).toEqual([
    "simplify",
    "revised",
  ])
  await store.refresh()
  expect(call.mock.calls).toEqual([
    ["diff.annotations.list", { worktreePath }],
    [
      "diff.annotations.add",
      { worktreePath, ...input, body: "simplify", id: added.id },
    ],
    [
      "diff.annotations.update",
      {
        worktreePath,
        id: added.id,
        body: "revised",
        expectedRevision: 1,
        expectedStatus: "open",
      },
    ],
    ["diff.annotations.list", { worktreePath }],
  ])
  expect(store.getSnapshot()).toEqual([note, saved])
})

it("protects resolutions from markSent, clears metadata on reopen and forwards deletes", async () => {
  const resolved = {
    ...note,
    status: "resolved",
    resolutionNote: "fixed",
    resolvedByAgentId: "agent",
  }
  const call = vi
    .fn()
    .mockResolvedValueOnce([resolved, { ...note, id: "second" }])
    .mockResolvedValueOnce([
      resolved,
      { ...note, id: "second", status: "sent", revision: 2 },
    ])
    .mockResolvedValueOnce([
      { ...note, revision: 2 },
      { ...note, id: "second", status: "sent", revision: 2 },
    ])
    .mockResolvedValueOnce([
      { ...resolved, revision: 3 },
      { ...note, id: "second", status: "sent", revision: 2 },
    ])
    .mockResolvedValueOnce([
      { ...note, id: "second", status: "sent", revision: 2 },
    ])
    .mockResolvedValue([])
  const store = createAnnotationsStore(worktreePath, { call })
  await store.refresh()
  store.markSent(["first", "second"])
  expect(store.getSnapshot().map((a) => a.status)).toEqual(["resolved", "sent"])
  store.setStatus("first", "open")
  expect(store.getSnapshot()[0]?.resolutionNote).toBeUndefined()
  expect(store.getSnapshot()[0]?.resolvedByAgentId).toBeUndefined()
  store.setStatus("first", "resolved")
  store.clearResolved()
  expect(store.getSnapshot().map((a) => a.id)).toEqual(["second"])
  store.remove("second")
  expect(store.getSnapshot()).toEqual([])
  store.clearAll()
  await store.refresh()
  expect(call.mock.calls.slice(1, -1)).toEqual([
    [
      "diff.annotations.markSent",
      { worktreePath, ids: ["second"], revisions: { second: 1 } },
    ],
    [
      "diff.annotations.setStatus",
      {
        worktreePath,
        id: "first",
        status: "open",
        expectedRevision: 1,
        expectedStatus: "resolved",
      },
    ],
    [
      "diff.annotations.setStatus",
      {
        worktreePath,
        id: "first",
        status: "resolved",
        expectedRevision: 2,
        expectedStatus: "open",
      },
    ],
    ["diff.annotations.clear", { worktreePath, onlyResolved: true }],
    [
      "diff.annotations.remove",
      {
        worktreePath,
        id: "second",
        expectedRevision: 2,
        expectedStatus: "sent",
      },
    ],
    ["diff.annotations.clear", { worktreePath }],
  ])
})

it("rolls back failed mutations and recovers on the next refresh", async () => {
  const call = vi
    .fn()
    .mockResolvedValueOnce([note])
    .mockRejectedValueOnce(new Error("offline"))
    .mockResolvedValue([])
  const store = createAnnotationsStore(worktreePath, { call })
  await store.refresh()
  store.remove(note.id)
  expect(store.getSnapshot()).toEqual([])
  await vi.waitFor(() => expect(store.getError()).toBe("offline"))
  expect(store.getSnapshot()).toEqual([note])
  await store.refresh()
  expect(store.getError()).toBeUndefined()
  expect(store.getSnapshot()).toEqual([])
})
it("groups by file, orders ranges, preserves fences and omits resolved comments", () => {
  const a = note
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

it("hydrates legacy notes and restores daemon text on a send conflict", async () => {
  const remote = { ...note, revision: 2, body: "not delivered" }
  const call = vi
    .fn()
    .mockResolvedValueOnce([{ ...note, revision: undefined }])
    .mockResolvedValueOnce({ conflict: true, annotations: [remote] })
  const store = createAnnotationsStore(worktreePath, { call })
  await store.refresh()
  expect(store.getSnapshot()).toEqual([note])
  store.markSent([note.id])
  expect(store.getSnapshot()[0]).toMatchObject({ revision: 2, status: "sent" })
  await vi.waitFor(() => expect(store.getSnapshot()).toEqual([remote]))
  expect(store.getError()).toBeUndefined()
})

it("does not replay a queued send over a conflicting edit with the same revision", async () => {
  const remote = { ...note, revision: 2, body: "remote" }
  const call = vi
    .fn()
    .mockResolvedValueOnce([note])
    .mockResolvedValueOnce({ conflict: true, annotations: [remote] })
    .mockResolvedValue([remote])
  const store = createAnnotationsStore(worktreePath, { call })
  await store.refresh()
  store.update(note.id, "local")
  store.markSent([note.id])
  await store.refresh()
  expect(store.getSnapshot()).toEqual([remote])
  expect(call).not.toHaveBeenCalledWith(
    "diff.annotations.markSent",
    expect.anything(),
  )
})

it("retains both reviewed revisions and the quoted excerpt across edits", async () => {
  const revision = {
    comparisonKind: "staged" as const,
    leftFingerprint: "before",
    rightFingerprint: "after",
    codeExcerpt: input.codeExcerpt,
  }
  const call = vi
    .fn()
    .mockImplementation(async (_method, params) => [
      { ...note, ...revision, ...params },
    ])
  const store = createAnnotationsStore(worktreePath, { call })
  const added = store.add({ ...input, ...revision })
  expect(added).toMatchObject(revision)
  await store.refresh()
  expect(call.mock.calls[0][1]).toMatchObject(revision)
  store.update("first", "revised")
  expect(store.getSnapshot()[0]).toMatchObject({ ...revision, body: "revised" })
})
