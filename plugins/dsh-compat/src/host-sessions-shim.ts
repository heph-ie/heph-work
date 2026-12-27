import {
  appendFileSync,
  existsSync,
  mkdirSync,
  readFileSync,
  writeFileSync,
} from "node:fs"
import path from "node:path"
import { zstdCompressSync, zstdDecompressSync } from "node:zlib"
import { rootContext } from "@heph/kernel"
import type {
  Message,
  StoreDomainEvent,
  Thread,
  TurnEvent,
} from "@heph/protocol"
import type { HephStore } from "@heph/store"
import type { Context, Events } from "cordis"
import {
  DSH_SESSION_EVENT_TYPE,
  type DshCompatSession,
  type DshSessionEvent,
  type DshSessionSnapshot,
} from "./dsh-types.js"

/**
 * DSH `ctx.sessions` shim: projects every Heph `Thread` (DM and channel
 * threads alike) into a live `CompatSession` view and translates the
 * committed domain event stream into Cordis `session/created` /
 * `session/event` deliveries.
 *
 * Human messages and contiguous runs of assistant deltas share one
 * zero-based sequence across live delivery, snapshots and fork cuts.
 *
 * Session views are live: getters re-read the store on access (a fork's
 * worktree checkout lands after `thread.created`, so a creation-time cwd
 * snapshot would go stale). Only events are push-based.
 */

/** 7-kind TurnEvent → DSH SessionEvent translation. */
export function translateTurnEvent(
  event: TurnEvent,
  seq: number,
): DshSessionEvent {
  const translated = translateTurnEventKind(event, seq)
  // The golden projection reads `event.time` unguarded; every event
  // carries its record timestamp.
  return { ...translated, time: event.createdAt }
}

function translateTurnEventKind(
  event: TurnEvent,
  seq: number,
): DshSessionEvent {
  const payload = (event.payload ?? {}) as Record<string, unknown>
  switch (event.kind) {
    case "text_delta": {
      const text = typeof payload.text === "string" ? payload.text : ""
      return {
        seq,
        type: DSH_SESSION_EVENT_TYPE.ASSISTANT_MESSAGE,
        data: { message: { content: [{ type: "text", text }] } },
      }
    }
    case "tool_call": {
      return {
        seq,
        type: DSH_SESSION_EVENT_TYPE.TOOL_CALL,
        data: {
          callId: stringOr(payload.toolCallId, `evt:${event.id}`),
          name: stringOr(payload.title, stringOr(payload.kind, "tool")),
          arguments: stringify(payload.rawInput ?? payload.content ?? {}),
        },
      }
    }
    case "tool_result": {
      const failed = payload.status === "failed"
      const text = extractText(payload.content ?? payload.output)
      return {
        seq,
        type: DSH_SESSION_EVENT_TYPE.TOOL_RESULT,
        data: {
          message: {
            content: [{ type: "text", text }],
            ...(stringOr(payload.toolCallId, "") !== ""
              ? { source: { callId: payload.toolCallId } }
              : {}),
          },
          ...(failed ? { error: text } : {}),
        },
      }
    }
    case "thinking": {
      return {
        seq,
        type: DSH_SESSION_EVENT_TYPE.THINKING,
        data: { text: extractText(payload) },
      }
    }
    case "plan_step": {
      const entries = Array.isArray(payload.entries) ? payload.entries : []
      return {
        seq,
        type: DSH_SESSION_EVENT_TYPE.TODO_WRITE,
        data: {
          todos: entries.map((entry) => {
            const item = entry as Record<string, unknown>
            return {
              status: stringOr(item.status, "pending"),
              content: stringOr(item.content, ""),
            }
          }),
        },
      }
    }
    case "diff": {
      return { seq, type: DSH_SESSION_EVENT_TYPE.DIFF, data: payload }
    }
    case "error": {
      const message = stringOr(payload.text, stringOr(payload.error, "error"))
      return {
        seq,
        type: DSH_SESSION_EVENT_TYPE.TURN_END,
        data: { reason: { kind: "error", error: message } },
      }
    }
  }
}

function stringOr(value: unknown, fallback: string): string {
  return typeof value === "string" && value !== "" ? value : fallback
}

function stringify(value: unknown): string {
  if (typeof value === "string") return value
  try {
    return JSON.stringify(value) ?? ""
  } catch {
    return String(value)
  }
}

function extractText(payload: unknown): string {
  if (typeof payload === "string") return payload
  if (Array.isArray(payload)) {
    return payload
      .map((block) => {
        const item = block as { text?: unknown }
        return typeof item?.text === "string" ? item.text : ""
      })
      .join("")
  }
  if (payload !== null && typeof payload === "object") {
    const text = (payload as { text?: unknown }).text
    if (typeof text === "string") return text
  }
  return ""
}

/** Same derivation rule as `@core/acp-runtime`'s `threadCwd`. */
export function deriveThreadCwd(store: HephStore, thread: Thread): string {
  if (thread.worktreeId !== undefined) {
    const worktree = store.worktrees.get(thread.worktreeId)
    if (worktree !== undefined) return worktree.path
  }
  if (thread.repoPath !== undefined) return thread.repoPath
  return store.workspaces.get(thread.workspaceId)?.rootPath ?? ""
}

type EventRow = Record<string, unknown>

function streaming(event: TurnEvent) {
  return event.kind === "text_delta" || event.kind === "thinking"
}

function mergeDelta(first: TurnEvent, next: TurnEvent): TurnEvent | undefined {
  if (
    !streaming(first) ||
    first.turnId !== next.turnId ||
    first.kind !== next.kind
  )
    return
  return {
    ...first,
    payload: { text: extractText(first.payload) + extractText(next.payload) },
  }
}

export function aggregateTurnEvents(events: readonly TurnEvent[]): TurnEvent[] {
  const result: TurnEvent[] = []
  for (const event of events) {
    const last = result.at(-1)
    const merged = last && mergeDelta(last, event)
    if (merged) result[result.length - 1] = merged
    else result.push(event)
  }
  return result
}

interface Projected {
  event: DshSessionEvent
  source?: TurnEvent
}

const logHeader = { type: "session", hephLogVersion: 2 }

function frame(records: readonly unknown[]) {
  return zstdCompressSync(
    Buffer.from(
      `${records.map((record) => JSON.stringify(record)).join("\n")}\n`,
    ),
  )
}

/**
 * Duck-typed fork host (mirrors @core/acp-runtime's ForkWorktreeHost):
 * avoids a hard module-graph import; resolved lazily at fork time via
 * the `getAcp` config override or the `ctx.acp` service.
 */
export interface DshAcpForkHost {
  forkThread(opts: {
    threadId: string
    forkFromTurnId: string
    title?: string
  }): Promise<{ thread: Thread; inheritedEventCount: number }>
}

export interface DshSessionsConfig {
  /**
   * Lazy ACP fork-host override. Defaults to the `ctx.acp` service;
   * cordis sibling-plugin service access throws, so embedders that mount
   * acp-runtime outside this plugin's fiber should wire this getter.
   */
  getAcp?: () => DshAcpForkHost | undefined
  /**
   * Session log root the DSH projection reads (`<root>/<ws>/<sessionId>/
   * session*.jsonl.zstd`, multi-frame zstd JSONL). Defaults to
   * `<homeDir>/sessions` — the DSH home convention the golden plugin
   * derives from its own `dshHomePath` data file.
   */
  sessionsDir?: string
}

function resolveAcpHost(ctx: Context): DshAcpForkHost | undefined {
  try {
    // Cordis sibling-service access is typed via the acp-runtime module
    // augmentation, which this duck-typed module deliberately does not
    // import — resolve through the service property generically, via
    // the realm root (sibling provisions are invisible from this
    // plugin's own fiber in cordis 4 rc).
    const candidate: unknown = (
      rootContext(ctx) as unknown as Record<string, unknown>
    ).acp
    if (
      candidate !== null &&
      typeof candidate === "object" &&
      typeof (candidate as DshAcpForkHost).forkThread === "function"
    ) {
      return candidate as DshAcpForkHost
    }
    return undefined
  } catch {
    // Unprovided cordis service access throws — the plugin is unmounted.
    return undefined
  }
}

export class DshSessionsService {
  constructor(
    private readonly ctx: Context,
    readonly store: HephStore,
    private readonly config: DshSessionsConfig = {},
  ) {
    const unsubscribe = store.events.subscribe((event) => {
      try {
        this.onDomainEvent(event)
      } catch {
        // Projection failures must never break the store emitter.
      }
    })
    ctx.effect(() => unsubscribe, "dsh-compat.sessions.subscribe")
    this.backfillSessionLogs()
  }

  /**
   * Session log persistence (BF-5): the golden DSH plugin projects its
   * canvas from per-session zstd JSONL logs under the DSH home. Every
   * projected event is appended as one zstd frame (multi-frame files
   * are the DSH append convention); logs missing at startup (daemon
   * restart, plugin installed late) are rebuilt from the store, which
   * stays the source of truth.
   */
  private sessionsRoot(): string | undefined {
    if (this.config.sessionsDir !== undefined) return this.config.sessionsDir
    const homeDir = (this.ctx as import("@heph/kernel").HostContext).homeDir
    return typeof homeDir === "string" && homeDir !== ""
      ? path.join(homeDir, "sessions")
      : undefined
  }

  private sessionLogPath(threadId: string): string | undefined {
    const root = this.sessionsRoot()
    if (root === undefined) return undefined
    return path.join(root, "heph", threadId, "session.jsonl.zstd")
  }

  private readonly pending = new Map<string, TurnEvent>()
  private readonly nextSeq = new Map<string, number>()

  private publish(threadId: string, event: DshSessionEvent) {
    const session = this.session(threadId)
    if (!session) return
    this.nextSeq.set(threadId, event.seq + 1)
    const file = this.sessionLogPath(threadId)
    if (file && typeof zstdCompressSync === "function") {
      mkdirSync(path.dirname(file), { recursive: true })
      appendFileSync(
        file,
        frame(existsSync(file) ? [event] : [logHeader, event]),
      )
    }
    this.emitIsolated("session/event", session, event)
  }

  private backfillSessionLogs() {
    for (const session of this.list()) this.seedLog(session.id)
  }

  private seedLog(threadId: string) {
    const file = this.sessionLogPath(threadId)

    const rows = this.project(threadId)
    const last = rows.at(-1)?.source
    if (last && streaming(last)) {
      const turn = this.store.turns.get(last.turnId)
      if (
        turn?.threadId === threadId &&
        ["running", "queued", "waiting_gate"].includes(turn.status)
      ) {
        this.pending.set(threadId, last)
        rows.pop()
      }
    }
    this.nextSeq.set(threadId, rows.length)
    if (!file || typeof zstdCompressSync !== "function") return
    if (existsSync(file)) {
      try {
        const body = zstdDecompressSync(readFileSync(file)).toString()
        const header = JSON.parse(body.split("\n", 1)[0])
        if (
          header.hephLogVersion === 2 &&
          body.split("\n").length === rows.length + 2
        )
          return
      } catch {
        // Incomplete frame or invalid header: rebuild from SQLite.
      }
    } else if (!rows.length) return
    mkdirSync(path.dirname(file), { recursive: true })
    writeFileSync(file, frame([logHeader, ...rows.map((row) => row.event)]))
  }

  /** Every thread in the workspace graph, oldest first. */
  list(): DshCompatSession[] {
    const rows = this.store
      .sql("SELECT id FROM threads ORDER BY created_at, id")
      .all() as EventRow[]
    return rows
      .map((row) => this.session(String(row.id)))
      .filter((session): session is DshCompatSession => session !== undefined)
  }

  session(threadId: string): DshCompatSession | undefined {
    if (this.store.threads.get(threadId) === undefined) return undefined
    return this.buildView(threadId)
  }

  private buildView(threadId: string): DshCompatSession {
    const store = this.store
    const self = this
    return {
      get id() {
        return threadId
      },
      get title() {
        return store.threads.get(threadId)?.title
      },
      get header() {
        const current = store.threads.get(threadId)
        return {
          ...(current !== undefined
            ? { cwd: deriveThreadCwd(store, current) }
            : {}),
          ...(current?.parentThreadId !== undefined
            ? { parentSession: current.parentThreadId }
            : {}),
        }
      },
      get inheritedEventCount() {
        const forkFromTurnId = store.threads.get(threadId)?.forkFromTurnId
        return forkFromTurnId === undefined
          ? 0
          : self.inheritedCut(threadId, forkFromTurnId)
      },
      get blank() {
        return self.isBlank(threadId)
      },
      get running() {
        return self.hasActiveTurn(threadId)
      },
      snapshotEvents() {
        return self.snapshotEvents(threadId)
      },
    }
  }

  /** True while the thread has a queued/running/gate-waiting turn. */
  private hasActiveTurn(threadId: string): boolean {
    const row = this.store
      .sql(
        "SELECT COUNT(*) AS n FROM turns WHERE thread_id = ? AND status IN ('queued', 'running', 'waiting_gate')",
      )
      .get(threadId) as EventRow
    return Number(row.n) > 0
  }

  // Use insertion order for same-millisecond deltas across turns.
  private project(threadId: string): Projected[] {
    const result: Projected[] = []
    const chain = this.store.threads.getAncestorChain(threadId)
    // A fork can cut inside an inherited turn. Skip intermediate branches
    // and apply that cut directly to the ancestor that owns the turn.
    for (let index = chain.length - 1; index > 0; index--) {
      const cut = chain[index].forkFromTurnId
      if (!cut) continue
      const owner = this.store.turns.get(cut)?.threadId
      while (index > 1 && chain[index - 1].id !== owner) {
        chain.splice(index - 1, 1)
        index--
      }
    }
    for (const [index, thread] of chain.entries()) {
      const rows = this.store
        .sql(`
        SELECT 1 AS rank, te.rowid AS ordinal, te.id, te.turn_id, te.parent_id,
               te.sequence, te.kind, te.payload, te.created_at, NULL AS message_body
        FROM turn_events te JOIN turns t ON t.id=te.turn_id
        WHERE t.thread_id=?
        UNION ALL
        SELECT 0, m.rowid, m.id, NULL, NULL, NULL, 'user_message', NULL, m.created_at, m.body
        FROM messages m WHERE m.thread_id=? AND m.author_type='human'
        ORDER BY created_at, rank, ordinal
      `)
        .all(thread.id, thread.id) as EventRow[]
      const cut = chain[index + 1]?.forkFromTurnId
      const end =
        cut === undefined
          ? rows.length
          : rows.findLastIndex((row) => row.turn_id === cut) + 1
      const batch: TurnEvent[] = []
      const drain = () => {
        for (const source of aggregateTurnEvents(batch)) {
          result.push({
            source,
            event: translateTurnEvent(source, result.length),
          })
        }
        batch.length = 0
      }
      for (const row of rows.slice(0, end)) {
        if (row.turn_id === null) {
          drain()
          result.push({ event: this.userMessageEvent(result.length, row) })
        } else {
          batch.push({
            id: String(row.id),
            turnId: String(row.turn_id),
            sequence: Number(row.sequence),
            ...(row.parent_id === null
              ? {}
              : { parentId: String(row.parent_id) }),
            kind: row.kind as TurnEvent["kind"],
            payload:
              row.payload === null
                ? undefined
                : JSON.parse(String(row.payload)),
            createdAt: String(row.created_at),
          })
        }
      }
      drain()
    }
    return result
  }

  /**
   * A human message projected as a DSH `user/message` event. No
   * `source` is attached: absent provenance reads as a real user row,
   * never an injected one.
   */
  private userMessageEvent(seq: number, row: EventRow): DshSessionEvent {
    return {
      seq,
      type: DSH_SESSION_EVENT_TYPE.USER_MESSAGE,
      data: {
        content: [{ type: "text", text: String(row.message_body ?? "") }],
      },
      time: String(row.created_at ?? new Date().toISOString()),
    }
  }

  snapshotEvents(threadId: string) {
    return this.project(threadId).map((row) => row.event)
  }

  private inheritedCut(threadId: string, turnId: string) {
    return (
      this.project(threadId).findLastIndex(
        (row) => row.source?.turnId === turnId,
      ) + 1
    )
  }

  private isBlank(threadId: string) {
    return (
      !this.pending.has(threadId) &&
      (this.nextSeq.get(threadId) ?? this.project(threadId).length) === 0
    )
  }

  private flush(threadId: string) {
    const pending = this.pending.get(threadId)
    if (!pending) return
    this.pending.delete(threadId)
    this.publish(
      threadId,
      translateTurnEvent(pending, this.nextSeq.get(threadId) ?? 0),
    )
  }

  private onDomainEvent(event: StoreDomainEvent): void {
    if (event.type === "thread.created") {
      const thread = (event.payload as { thread: Thread }).thread
      if (thread.parentThreadId) this.seedLog(thread.id)
      else this.nextSeq.set(thread.id, 0)
      const session = this.session(thread.id)
      if (session) this.emitIsolated("session/created", session)
      return
    }
    // The store publishes turn.completed for success, failure and cancellation.
    if (event.type === "turn.started" || event.type === "turn.completed") {
      const { turn } = event.payload as {
        turn: { id: string; threadId: string }
      }
      if (
        event.type === "turn.started" ||
        this.pending.get(turn.threadId)?.turnId === turn.id
      )
        this.flush(turn.threadId)
      return
    }
    if (event.type === "turn_event.appended") {
      const { turnEvent: next } = event.payload as { turnEvent: TurnEvent }
      const id = this.store.turns.get(next.turnId)?.threadId
      if (!id) return
      const previous = this.pending.get(id)
      const merged = previous && mergeDelta(previous, next)
      if (merged) {
        this.pending.set(id, merged)
        return
      }
      this.flush(id)
      if (streaming(next)) this.pending.set(id, next)
      else this.publish(id, translateTurnEvent(next, this.nextSeq.get(id) ?? 0))
    }
    if (event.type === "message.appended") {
      const { message } = event.payload as { message: Message }
      if (message.authorType !== "human") return
      const id = message.threadId
      this.flush(id)
      this.publish(
        id,
        this.userMessageEvent(this.nextSeq.get(id) ?? 0, {
          message_body: message.body,
          created_at: message.createdAt,
        }),
      )
    }
  }

  /**
   * Per-emit isolation: a throwing DSH listener aggregates into an
   * `AggregateError`; it must never escape into the store subscription
   * (cordis isolates per hook, EventHub isolates per listener, and this
   * try/catch seals the seam).
   */
  private emitIsolated<K extends "session/created" | "session/event">(
    name: K,
    ...args: Parameters<Events[K]>
  ): void {
    try {
      this.ctx.emit(name, ...args)
    } catch {
      // Listener errors stay inside the shim; the projection is authoritative.
    }
  }

  /**
   * DSH `fork({ sessionId, atSeq, increaseTitle })` → Unified Logical
   * Fork. `atSeq` is an extended-universe ordinal; the fork point snaps
   * forward to turn granularity (the first turn at or after ordinal
   * `atSeq - 1`), and the returned cut counts the same extended
   * universe the session projection replays.
   */
  async fork(input: {
    sessionId: string
    atSeq: number
    increaseTitle?: boolean
  }): Promise<{ id: string; inheritedEventCount: number }> {
    if (!Number.isSafeInteger(input.atSeq) || input.atSeq < 1) {
      throw new Error("sessions.fork requires an integer atSeq >= 1")
    }
    const thread = this.store.threads.get(input.sessionId)
    if (thread === undefined) {
      throw new Error(`session ${input.sessionId} not found`)
    }
    const rows = this.project(input.sessionId)
    if (input.atSeq > rows.length)
      throw new Error(
        `atSeq ${input.atSeq} exceeds session length ${rows.length}`,
      )
    const forkFromTurnId = rows.slice(input.atSeq - 1).find((row) => row.source)
      ?.source?.turnId
    if (!forkFromTurnId)
      throw new Error(
        `atSeq ${input.atSeq} points past the last turn — cannot fork`,
      )
    const title = input.increaseTitle
      ? `${thread.title ?? "Session"} (fork)`
      : undefined
    const acp = this.config.getAcp?.() ?? resolveAcpHost(this.ctx)
    if (acp === undefined) {
      throw new Error(
        "sessions.fork requires @core/acp-runtime (ctx.acp or getAcp config) to be mounted",
      )
    }
    const result = await acp.forkThread({
      threadId: input.sessionId,
      forkFromTurnId,
      ...(title !== undefined ? { title } : {}),
    })
    // The child inherits the parent's canvas history through the fork
    // cut: seed its log with the ancestor universe so the golden
    // projection can replay `seq >= inheritedEventCount` in THIS run.
    if (!this.nextSeq.has(result.thread.id)) this.seedLog(result.thread.id)
    // The DSH-side cut over the extended universe is the authoritative
    // replay offset for this projection (`replayFrom`).
    const child = this.session(result.thread.id)
    return {
      id: result.thread.id,
      inheritedEventCount:
        child?.inheritedEventCount ?? result.inheritedEventCount,
    }
  }

  /**
   * Minimal v1 session creation: a DM channel + thread led by the
   * workspace's first writer agent (deterministic by name). Collaboration
   * bookkeeping (member sessions, collab MCP) stays with @core/channel-bus
   * and engages when the thread is first woken.
   */
  create(input: { cwd?: string; workspaceId?: string }): { id: string } {
    const workspace =
      input.workspaceId !== undefined
        ? this.store.workspaces.get(input.workspaceId)
        : this.store.workspaces.list()[0]
    if (workspace === undefined) {
      throw new Error("sessions.create requires a workspace")
    }
    const agents = this.store.agents
      .listByWorkspace(workspace.id)
      .sort((a, b) => a.name.localeCompare(b.name))
    const lead =
      agents.find((agent) => agent.permissionPolicy !== "readonly") ?? agents[0]
    if (lead === undefined) {
      throw new Error(
        `workspace ${workspace.id} has no agent profile to lead a DM session`,
      )
    }
    const channel = this.store.channels.create({
      workspaceId: workspace.id,
      kind: "dm",
      name: `dm:${lead.name}`,
      leadAgentId: lead.id,
      memberAgentIds: [lead.id],
    })
    const thread = this.store.threads.create({
      channelId: channel.id,
      workspaceId: workspace.id,
      ...(input.cwd !== undefined ? { repoPath: input.cwd } : {}),
    })
    return { id: thread.id }
  }

  /** Serializable projection for client RPC (`dsh.sessions.list`). */
  snapshots(): DshSessionSnapshot[] {
    return this.list().map((session) => {
      const thread = this.store.threads.get(session.id)
      const active = this.store
        .sql(
          "SELECT COUNT(*) AS n FROM turns WHERE thread_id = ? AND status IN ('queued', 'running', 'waiting_gate')",
        )
        .get(session.id) as EventRow
      return {
        id: session.id,
        ...(session.title !== undefined ? { title: session.title } : {}),
        header: session.header,
        inheritedEventCount: session.inheritedEventCount,
        ...(thread?.parentThreadId !== undefined
          ? { parentId: thread.parentThreadId }
          : {}),
        blank: session.blank,
        running: Number(active.n) > 0,
      }
    })
  }
}

declare module "cordis" {
  interface Events {
    "session/created": (session: DshCompatSession) => void
    "session/event": (session: DshCompatSession, event: DshSessionEvent) => void
  }
  interface Context {
    webServer: import("./host-webserver-shim.js").DshWebServer
    sessions: DshSessionsService
  }
}
