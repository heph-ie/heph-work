import { z } from "zod"

const schema = z
  .object({
    id: z.string().min(1),
    filePath: z.string().min(1),
    side: z.enum(["additions", "deletions"]),
    startLine: z.number().int().positive(),
    endLine: z.number().int().positive(),
    codeExcerpt: z.string(),
    body: z.string().trim().min(1),
    status: z.enum(["open", "sent", "resolved"]),
    createdAt: z.number(),
    updatedAt: z.number(),
  })
  .refine((a) => a.startLine <= a.endLine)
export type Annotation = z.infer<typeof schema>
type Input = Omit<Annotation, "id" | "createdAt" | "updatedAt" | "status">

export function createAnnotationsStore(worktreePath: string) {
  const key = `heph.diffAnnotations.v1:${worktreePath}`
  let notes: readonly Annotation[] = []
  try {
    const raw: unknown = JSON.parse(sessionStorage.getItem(key) ?? "[]")
    const seen = new Set<string>()
    if (Array.isArray(raw))
      notes = raw.flatMap((item) => {
        const parsed = schema.safeParse(item)
        if (!parsed.success || seen.has(parsed.data.id)) return []
        seen.add(parsed.data.id)
        return [parsed.data]
      })
  } catch {
    /* Storage may be blocked or corrupted. */
  }
  const listeners = new Set<() => void>()
  function commit(next: readonly Annotation[]) {
    notes = next
    try {
      if (next.length) sessionStorage.setItem(key, JSON.stringify(next))
      else sessionStorage.removeItem(key)
    } catch {
      /* Keep the live session usable when storage is full. */
    }
    for (const listener of listeners) listener()
  }
  function change(
    matches: (a: Annotation) => boolean,
    patch: Partial<Pick<Annotation, "status" | "body">>,
  ) {
    commit(
      notes.map((a) =>
        matches(a) ? { ...a, ...patch, updatedAt: Date.now() } : a,
      ),
    )
  }
  return {
    getSnapshot: () => notes,
    subscribe(listener: () => void) {
      listeners.add(listener)
      return () => {
        listeners.delete(listener)
      }
    },
    add(input: Input) {
      const now = Date.now()
      const note = schema.parse({
        ...input,
        id: crypto.randomUUID(),
        createdAt: now,
        updatedAt: now,
        status: "open",
      })
      commit([...notes, note])
      return note
    },
    update(id: string, body: string) {
      if (body.trim())
        change((a) => a.id === id, { body: body.trim(), status: "open" })
    },
    remove(id: string) {
      commit(notes.filter((a) => a.id !== id))
    },
    setStatus(id: string, status: Annotation["status"]) {
      change((a) => a.id === id, { status })
    },
    markSent(ids: string[]) {
      const sent = new Set(ids)
      change((a) => sent.has(a.id) && a.status === "open", { status: "sent" })
    },
    clearResolved() {
      commit(notes.filter((a) => a.status !== "resolved"))
    },
    clearAll() {
      commit([])
    },
  }
}
export type AnnotationsStore = ReturnType<typeof createAnnotationsStore>
const stores = new Map<string, AnnotationsStore>()
export function annotationsFor(path: string) {
  let store = stores.get(path)
  if (!store) {
    store = createAnnotationsStore(path)
    stores.set(path, store)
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
