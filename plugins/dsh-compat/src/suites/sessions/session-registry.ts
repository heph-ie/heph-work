import { PromptAdapter } from "./prompt-adapter.js"
import type {
  Listenable,
  SessionBinding,
  SessionListSnapshot,
  SessionReference,
  SessionRegistryConfig,
  SessionRuntimeSnapshot,
} from "./types.js"

class Observable<T> implements Listenable<T> {
  private disposed = false
  private listeners = new Set<() => void>()
  constructor(private value: T) {}
  getSnapshot = () => this.value
  subscribe = (listener: () => void) => {
    if (this.disposed) return () => {}
    this.listeners.add(listener)
    return () => {
      this.listeners.delete(listener)
    }
  }
  set(value: T) {
    this.value = value
    for (const listener of [...this.listeners]) listener()
  }
  dispose() {
    this.disposed = true
    this.listeners.clear()
  }
}

type EventRow = { turnId: string; id?: string }
type TurnRow = { id: string; threadId: string }

class SessionGeneration {
  readonly counts = new Map<string, number>()
  readonly binding: SessionBinding
  readonly runtime: Observable<SessionRuntimeSnapshot>
  private live = true
  private unsubscribe: (() => void)[] = []
  constructor(
    { client, stores }: SessionRegistryConfig,
    row: SessionRuntimeSnapshot,
  ) {
    const sessionId = row.id
    this.runtime = new Observable(row)
    const events = new Observable<readonly EventRow[]>([])
    let history: EventRow[] = []
    const sync = () => {
      const turns = (stores.turn.getSnapshot() as readonly TurnRow[]).filter(
        (t) => t.threadId === sessionId,
      )
      const ids = new Set(turns.map((t) => t.id))
      const current =
        stores.turnEvent?.getSnapshot().filter((e) => ids.has(e.turnId)) ?? []
      const merged = new Map(history.map((e) => [e.id ?? e, e]))
      for (const event of current as EventRow[])
        merged.set(event.id ?? event, event)
      events.set([...merged.values()])
    }
    const loadThrough = async (seq: number) => {
      if (!this.live) throw new Error("Session released")
      if (events.getSnapshot().length > seq) return
      const turns = (await client.call("turn.listByThread", {
        threadId: sessionId,
      })) as TurnRow[]
      if (!this.live) return
      const pages = await Promise.all(
        turns.map(
          (t) =>
            client.call("turnEvent.listByTurn", { turnId: t.id }) as Promise<
              EventRow[]
            >,
        ),
      )
      if (!this.live) return
      history = pages.flat()
      sync()
    }
    sync()
    this.unsubscribe.push(stores.turn.subscribe(sync), () => events.dispose())
    if (stores.turnEvent)
      this.unsubscribe.push(stores.turnEvent.subscribe(sync))
    const adapter = new PromptAdapter(client, sessionId, () => this.live)
    this.binding = {
      id: sessionId,
      sessionId,
      ctx: { sessionId },
      eventSource: {
        getEvents: events.getSnapshot,
        subscribe: events.subscribe,
        loadThrough,
      },
      session: {
        sessionId,
        prompt: adapter.prompt,
        getSnapshot: this.runtime.getSnapshot,
        subscribe: this.runtime.subscribe,
        loadThrough,
      },
    }
  }
  dispose() {
    this.live = false
    this.runtime.dispose()
    for (const stop of this.unsubscribe.splice(0)) stop()
    this.counts.clear()
  }
}

interface HostRow {
  id: string
  title?: string
  header?: { cwd?: string }
  parentId?: string
  blank?: boolean
  running?: boolean
}

export class SessionRegistry {
  private catalog = new Map<string, SessionRuntimeSnapshot>()
  private active = new Map<string, SessionGeneration>()
  private snapshot = new Observable<SessionListSnapshot>({ ids: [], byId: {} })
  readonly list: Listenable<SessionListSnapshot> = this.snapshot
  readonly ready: Promise<void>
  private sequence = 0
  private closed = false
  private stops: (() => void)[] = []
  constructor(private config: SessionRegistryConfig) {
    const { stores, nav } = config
    let scheduled = false
    const schedule = () => {
      if (scheduled) return
      scheduled = true
      queueMicrotask(() => {
        scheduled = false
        void this.refresh()
      })
    }
    this.stops.push(
      stores.thread.subscribe(() => {
        this.project()
        schedule()
      }),
      stores.turn.subscribe(schedule),
    )
    if (nav?.route) this.stops.push(nav.route.subscribe(() => this.project()))
    this.ready = this.refresh()
  }
  private project() {
    const route = this.config.nav?.route?.getSnapshot()
    const current =
      route?.threadId ??
      (route?.kind === "dm" || route?.kind === "channel"
        ? this.config.stores.thread
            .getSnapshot()
            .find((t) => t.channelId === route.channelId)?.id
        : undefined)
    const byId: SessionListSnapshot["byId"] = Object.create(null)
    for (const [id, row] of this.catalog) {
      const retainedBy = Object.fromEntries(this.active.get(id)?.counts ?? [])
      delete retainedBy.mainView
      if (id === current) retainedBy.mainView = 1
      byId[id] = { ...row, retainedBy }
    }
    this.snapshot.set({ ids: [...this.catalog.keys()], byId })
  }
  async refresh() {
    if (this.closed) return
    const request = ++this.sequence
    let rows: unknown
    try {
      rows = await this.config.client.call("dsh.sessions.list")
    } catch {
      return
    }
    if (this.closed || request !== this.sequence || !Array.isArray(rows)) return
    this.catalog.clear()
    for (const row of rows as HostRow[]) {
      this.catalog.set(row.id, {
        id: row.id,
        displayTitle: row.title,
        cwd: row.header?.cwd,
        parentId: row.parentId ?? null,
        blank: row.blank === true,
        running: row.running === true,
      })
    }
    for (const [id, generation] of this.active) {
      const row = this.catalog.get(id)
      if (row) generation.runtime.set(row)
      else {
        this.active.delete(id)
        generation.dispose()
      }
    }
    this.project()
  }
  binding(id: string) {
    return this.active.get(id)?.binding
  }
  retain(
    sessionId: string,
    options: { source?: string; facets?: readonly string[] } = {},
  ): SessionReference {
    if (this.closed) throw new Error("Session registry disposed")
    const row = this.catalog.get(sessionId)
    if (!row) throw new Error(`Unknown session "${sessionId}"`)
    const generation =
      this.active.get(sessionId) ?? new SessionGeneration(this.config, row)
    this.active.set(sessionId, generation)
    const source = options.source ?? "unknown"
    const { counts, binding } = generation
    counts.set(source, (counts.get(source) ?? 0) + 1)
    this.project()
    let released = false
    let referenceBinding = binding
    const release = () => {
      if (released || this.active.get(sessionId) !== generation) return
      released = true
      const remaining = (counts.get(source) ?? 1) - 1
      if (remaining) counts.set(source, remaining)
      else counts.delete(source)
      // Other holders keep the original binding. Retire only this reference.
      if (counts.size) {
        const retired = new PromptAdapter(
          this.config.client,
          sessionId,
          () => false,
        )
        referenceBinding = {
          ...binding,
          session: { ...binding.session, prompt: retired.prompt },
        }
      } else {
        this.active.delete(sessionId)
        generation.dispose()
      }
      this.project()
    }
    // The catalog and currently hydrated events are available synchronously.
    return {
      sessionId,
      get binding() {
        return referenceBinding
      },
      ready: Promise.resolve(binding),
      release,
      [Symbol.dispose]: release,
    }
  }
  create(input: { cwd?: string; workspaceId?: string } = {}) {
    return this.mutate("dsh.sessions.create", input)
  }
  fork(input: { sessionId: string; atSeq: number; increaseTitle?: boolean }) {
    return this.mutate("dsh.sessions.fork", input)
  }
  private async mutate(method: string, input: object): Promise<string> {
    if (this.closed) throw new Error("Session registry disposed")
    const result = (await this.config.client.call(method, input)) as {
      id?: unknown
    }
    if (typeof result?.id !== "string" || !result.id)
      throw new Error("Missing session id")
    await this.refresh()
    return result.id
  }
  dispose() {
    if (this.closed) return
    this.closed = true
    for (const stop of this.stops.splice(0)) stop()
    for (const generation of this.active.values()) generation.dispose()
    this.active.clear()
    this.snapshot.dispose()
    this.project()
  }
}
