import type { HephClientContext } from "@heph/plugin-sdk/client"
import { z } from "zod"

export const annotationInputSchema = z.object({
  comparisonKind: z
    .enum(["review_all", "staged", "unstaged", "untracked", "commit"])
    .optional(),
  leftFingerprint: z.string().min(1).optional(),
  rightFingerprint: z.string().min(1).optional(),
  filePath: z.string().min(1),
  side: z.enum(["additions", "deletions"]),
  startLine: z.number().int().positive(),
  endLine: z.number().int().positive(),
  codeExcerpt: z.string(),
  body: z.string().trim().min(1),
})
export const annotationSchema = annotationInputSchema
  .extend({
    id: z.string().min(1),
    revision: z.number().int().positive().default(1),
    status: z.enum(["open", "sent", "resolved"]),
    resolutionNote: z.string().optional(),
    resolvedByAgentId: z.string().optional(),
    createdAt: z.number(),
    updatedAt: z.number(),
  })
  .refine((a) => a.startLine <= a.endLine)
const annotations = annotationSchema.array()
const mutationResult = z.union([
  annotations,
  z
    .object({ conflict: z.literal(true), annotations })
    .transform((result) => result.annotations),
])
export type Annotation = z.infer<typeof annotationSchema>
type Input = z.infer<typeof annotationInputSchema>
type Rpc = HephClientContext["rpc"]
type Snapshot = readonly Annotation[]
type Change = (notes: Snapshot) => Snapshot

function identity(note: Annotation) {
  return {
    id: note.id,
    expectedStatus: note.status,
    expectedRevision: note.revision,
  }
}

export function createAnnotationsStore(worktreePath: string, client: Rpc) {
  const { signal } = client
  let confirmed: Snapshot = []
  let notes: Snapshot = []
  let error: string | undefined
  const listeners = new Set<() => void>()
  const pending: Change[] = []
  let tail = Promise.resolve()

  function publish(next: Snapshot) {
    notes = next
    for (const listener of listeners) listener()
  }

  signal?.addEventListener(
    "abort",
    () => {
      pending.length = 0
      confirmed = []
      error = undefined
      publish(confirmed)
      listeners.clear()
    },
    { once: true },
  )

  // Apply later optimistic edits over each daemon snapshot, including
  // refreshes that were already in flight when the user started editing.
  function enqueue(
    method: string,
    params: object,
    apply?: Change,
    expected: Snapshot = [],
  ) {
    if (signal?.aborted) return Promise.resolve()
    // A rejected optimistic edit can have the same revision as a remote
    // edit. Only replay dependent actions against the text actually seen.
    const matches = (snapshot: Snapshot) =>
      expected.every((before) =>
        snapshot.some(
          (a) =>
            a.id === before.id &&
            a.revision === before.revision &&
            a.status === before.status &&
            a.body === before.body,
        ),
      )
    const change =
      apply &&
      ((snapshot: Snapshot) => (matches(snapshot) ? apply(snapshot) : snapshot))
    if (change) pending.push(change)
    tail = tail.then(async () => {
      if (signal?.aborted) return
      try {
        const result = matches(confirmed)
          ? await client.call(`diff.annotations.${method}`, {
              worktreePath,
              ...params,
            })
          : await client.call("diff.annotations.list", { worktreePath })
        if (signal?.aborted) return
        // The daemon returns its locked snapshot on conflicts.
        confirmed = mutationResult.parse(result)
        error = undefined
      } catch (cause) {
        if (signal?.aborted) return
        error = cause instanceof Error ? cause.message : String(cause)
      }
      if (change) pending.shift()
      publish(
        pending.reduce<Snapshot>((current, apply) => apply(current), confirmed),
      )
    })
    if (change) publish(change(notes))
    return tail
  }

  function revise(
    id: string,
    status: Annotation["status"],
    body?: string,
  ): Change {
    const updatedAt = Date.now()
    return (notes) =>
      notes.map((a) =>
        a.id === id
          ? {
              ...a,
              status,
              revision: a.revision + 1,
              body: body ?? a.body,
              updatedAt,
              resolutionNote: undefined,
              resolvedByAgentId: undefined,
            }
          : a,
      )
  }
  return {
    getSnapshot: () => notes,
    getError: () => error,
    refresh: () => enqueue("list", {}),
    subscribe(listener: () => void) {
      if (signal?.aborted) return () => {}
      listeners.add(listener)
      return () => {
        listeners.delete(listener)
      }
    },
    add(input: Input) {
      const now = Date.now()
      const fields = annotationInputSchema.parse(input)
      const id = crypto.randomUUID()
      const note = annotationSchema.parse({
        ...fields,
        id,
        createdAt: now,
        updatedAt: now,
        status: "open",
      })
      enqueue("add", { ...fields, id }, (notes) => [...notes, note])
      return note
    },
    update(id: string, body: string, before = notes.find((a) => a.id === id)) {
      const value = body.trim()
      if (value && before)
        enqueue(
          "update",
          { ...identity(before), body: value },
          revise(id, "open", value),
          [before],
        )
    },
    remove(id: string) {
      const before = notes.find((a) => a.id === id)
      if (before)
        enqueue(
          "remove",
          identity(before),
          (notes) => notes.filter((a) => a.id !== id),
          [before],
        )
    },
    setStatus(id: string, status: Annotation["status"]) {
      const before = notes.find((a) => a.id === id)
      if (before)
        enqueue(
          "setStatus",
          { ...identity(before), status },
          revise(id, status),
          [before],
        )
    },
    markSent(ids: string[], delivered: Snapshot = notes) {
      const sent = delivered.filter(
        (a) => a.status === "open" && ids.includes(a.id),
      )
      if (!sent.length) return
      const revisions = Object.fromEntries(sent.map((a) => [a.id, a.revision]))
      const updatedAt = Date.now()
      enqueue(
        "markSent",
        { ids: sent.map((a) => a.id), revisions },
        (notes) =>
          notes.map((a) =>
            Object.hasOwn(revisions, a.id)
              ? { ...a, status: "sent", revision: a.revision + 1, updatedAt }
              : a,
          ),
        sent,
      )
    },
    clearResolved() {
      enqueue("clear", { onlyResolved: true }, (notes) =>
        notes.filter((a) => a.status !== "resolved"),
      )
    },
    clearAll() {
      enqueue("clear", {}, () => [])
    },
  }
}
export type AnnotationsStore = ReturnType<typeof createAnnotationsStore>
const stores = new WeakMap<Rpc, Map<string, AnnotationsStore>>()
export function annotationsFor(path: string, client: Rpc) {
  let paths = stores.get(client)
  if (!paths) {
    paths = new Map()
    stores.set(client, paths)
  }
  let store = paths.get(path)
  if (!store) {
    store = createAnnotationsStore(path, client)
    paths.set(path, store)
  }
  return store
}

export function rangeLabel({
  startLine,
  endLine,
}: Pick<Annotation, "startLine" | "endLine">) {
  return startLine === endLine ? `L${startLine}` : `L${startLine}–L${endLine}`
}
function fence(value: string, min: number) {
  let length = min
  for (const match of value.matchAll(/`+/g))
    length = Math.max(length, match[0].length + 1)
  return "`".repeat(length)
}
export function formatReviewBatch(notes: readonly Annotation[]) {
  const groups = new Map<string, Annotation[]>()
  for (const a of notes) {
    if (a.status === "resolved") continue
    const group = groups.get(a.filePath) ?? []
    group.push(a)
    groups.set(a.filePath, group)
  }
  const sections = Array.from(groups, ([path, items]) => {
    const ticks = fence(path, 1)
    const name = ticks + (path.includes("`") ? ` ${path} ` : path) + ticks
    return items
      .sort((a, b) => a.startLine - b.startLine)
      .map((a, i) => {
        const block = fence(a.codeExcerpt, 3)
        return `${i === 0 ? `### ${name}` : "####"} (${rangeLabel(a)})\n\n${block}diff\n${a.codeExcerpt}\n${block}\n\n${a.body}`
      })
      .join("\n\n")
  })
  return sections.length
    ? ["Please address these inline diff review comments:", ...sections].join(
        "\n\n",
      )
    : ""
}
