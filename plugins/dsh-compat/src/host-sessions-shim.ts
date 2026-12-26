import { appendFileSync, existsSync, mkdirSync } from "node:fs"
import path from "node:path"
import { zstdCompressSync } from "node:zlib"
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
 * Projection universe (Stage 1 Rev 2/3): 1:1 with `turn_events` — each
 * committed `turn_event` is exactly one DSH session event, sequenced
 * 0-based along the thread's ancestor chain by `(turns.rowid,
 * turn_events.sequence)`, the same window `store.turnEvents
 * .countThroughTurn` uses for `inheritedEventCount`. That makes the
 * durable fork cut align exactly: a session forked with
 * `inheritedEventCount = N` replays live events from `seq >= N`.
 * `message.appended` / `turn.started` / `turn.completed` do not project;
 * `session/title` is never emitted because Heph titles are set only at
 * thread creation (no update command) and surface via `session.title`.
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

function mapEventRow(row: EventRow): TurnEvent {
  return {
    id: String(row.id),
    turnId: String(row.turn_id),
    ...(row.parent_id === null || row.parent_id === undefined
      ? {}
      : { parentId: String(row.parent_id) }),
    sequence: Number(row.sequence),
    kind: row.kind as TurnEvent["kind"],
    payload: row.payload === null ? undefined : JSON.parse(String(row.payload)),
    createdAt: String(row.created_at),
  }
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

  private writeLogEvent(threadId: string, event: DshSessionEvent): void {
    if (typeof zstdCompressSync !== "function") return
    const logPath = this.sessionLogPath(threadId)
    if (logPath === undefined) return
    mkdirSync(path.dirname(logPath), { recursive: true })
    const line = `${JSON.stringify({
      seq: event.seq,
      type: event.type,
      data: event.data,
      ...(event.time !== undefined ? { time: event.time } : {}),
    })}\n`
    appendFileSync(logPath, zstdCompressSync(Buffer.from(line, "utf8")))
  }

  private backfillSessionLogs(): void {
    if (typeof zstdCompressSync !== "function") return
    for (const session of this.list()) {
      this.writeSessionLogIfAbsent(session.id)
    }
  }

  /** Write a session's projected universe to its log when absent. */
  private writeSessionLogIfAbsent(threadId: string): void {
    const logPath = this.sessionLogPath(threadId)
    if (logPath === undefined || existsSync(logPath)) return
    const session = this.session(threadId)
    if (session === undefined) return
    const events = session.snapshotEvents()
    if (events.length === 0) return
    const body = events
      .map((event) =>
        JSON.stringify({
          seq: event.seq,
          type: event.type,
          data: event.data,
          ...(event.time !== undefined ? { time: event.time } : {}),
        }),
      )
      .join("\n")
    mkdirSync(path.dirname(logPath), { recursive: true })
    appendFileSync(logPath, zstdCompressSync(Buffer.from(`${body}\n`, "utf8")))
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
        return self.countUniverse(threadId) === 0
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

  private chainOf(threadId: string): string[] {
    return this.store.threads.getAncestorChain(threadId).map((t) => t.id)
  }

  /**
   * Extended projection universe: human `messages` rows and `turn_events`
   * rows merged in chronological order. The tuple sort key is
   * `(created_at, rank, seq, record_id)` — rank 0 = human message, rank
   * 1 = turn event — so a human message always precedes the turn it
   * triggers, and turn events keep their stable relative order. The same
   * ordering defines seqs, `snapshotEvents`, and the fork cut, keeping
   * them mutually consistent (Rev 2 BF-5).
   */
  private universeFrom(chain: string[]): string {
    const placeholders = chain.map(() => "?").join(", ")
    return `FROM (
        SELECT 1 AS rank,
               COALESCE(te.sequence, -1) AS s,
               te.id AS record_id,
               te.turn_id AS turn_id,
               te.sequence AS te_sequence,
               te.parent_id AS parent_id,
               te.kind AS kind,
               te.payload AS payload,
               te.created_at AS created_at,
               NULL AS message_body
        FROM turn_events te
        JOIN turns t ON t.id = te.turn_id
        WHERE t.thread_id IN (${placeholders})
        UNION ALL
        SELECT 0 AS rank,
               -1 AS s,
               m.id AS record_id,
               NULL AS turn_id,
               NULL AS te_sequence,
               NULL AS parent_id,
               'user_message' AS kind,
               NULL AS payload,
               m.created_at AS created_at,
               m.body AS message_body
        FROM messages m
        WHERE m.thread_id IN (${placeholders}) AND m.author_type = 'human'
      ) u`
  }

  private universeOrdered(chain: string[], tail = ""): string {
    return `${this.universeFrom(chain)}
      ORDER BY u.created_at, u.rank, u.s, u.record_id${tail}`
  }

  private universeArgs(chain: string[], offset?: number): (string | number)[] {
    return offset === undefined
      ? [...chain, ...chain]
      : [...chain, ...chain, offset]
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

  /** Full projected universe in seq order (the `snapshotEvents` body). */
  snapshotEvents(threadId: string): DshSessionEvent[] {
    const chain = this.chainOf(threadId)
    const rows = this.store
      .sql(`SELECT * ${this.universeOrdered(chain)}`)
      .all(...this.universeArgs(chain)) as EventRow[]
    return rows.map((row, index) =>
      row.rank === 0
        ? this.userMessageEvent(index, row)
        : translateTurnEvent(
            mapEventRow({
              id: row.record_id,
              turn_id: row.turn_id,
              parent_id: row.parent_id,
              sequence: row.te_sequence,
              kind: row.kind,
              payload: row.payload,
              created_at: row.created_at,
            }),
            index,
          ),
    )
  }

  private countUniverse(threadId: string): number {
    const chain = this.chainOf(threadId)
    const row = this.store
      .sql(`SELECT COUNT(*) AS n ${this.universeFrom(chain)}`)
      .get(...this.universeArgs(chain)) as EventRow
    return Number(row.n)
  }

  /**
   * Extended fork cut: every universe row up to and including the last
   * event of `forkFromTurnId` (human messages interleaved before that
   * point are inherited too). This is the DSH-side `inheritedEventCount`
   * — the acp-runtime store counter stays turn-events-only.
   */
  private inheritedCut(threadId: string, forkFromTurnId: string): number {
    const chain = this.chainOf(threadId)
    const cut = this.store
      .sql(
        `SELECT created_at, s, record_id ${this.universeFrom(chain)}
         WHERE u.turn_id = ?
         ORDER BY u.created_at DESC, u.rank DESC, u.s DESC, u.record_id DESC
         LIMIT 1`,
      )
      .get(...this.universeArgs(chain), String(forkFromTurnId)) as
      | EventRow
      | undefined
    if (cut === undefined) {
      return 0
    }
    const row = this.store
      .sql(
        `SELECT COUNT(*) AS n ${this.universeFrom(chain)}
         WHERE (u.created_at, u.rank, u.s, u.record_id) <= (?, 1, ?, ?)`,
      )
      .get(
        ...this.universeArgs(chain),
        String(cut.created_at),
        Number(cut.s),
        String(cut.record_id),
      ) as EventRow
    return Number(row.n)
  }

  /** 0-based ordinal of a committed event inside its session universe. */
  private seqFor(turnId: string, sequence: number): number {
    const turn = this.store.turns.get(turnId)
    if (turn === undefined) return 0
    const chain = this.chainOf(turn.threadId)
    const event = this.store
      .sql(
        "SELECT id, created_at FROM turn_events WHERE turn_id = ? AND sequence = ?",
      )
      .get(turnId, sequence) as EventRow | undefined
    if (event === undefined) return 0
    const row = this.store
      .sql(
        `SELECT COUNT(*) AS n ${this.universeFrom(chain)}
          WHERE (u.created_at, u.rank, u.s, u.record_id) < (?, 1, ?, ?)`,
      )
      .get(
        ...this.universeArgs(chain),
        String(event.created_at),
        sequence,
        String(event.id),
      ) as EventRow
    return Number(row.n)
  }

  /** 0-based ordinal of a committed human message in its universe. */
  private seqForMessage(messageId: string): number {
    const message = this.store
      .sql("SELECT thread_id, created_at FROM messages WHERE id = ?")
      .get(messageId) as EventRow | undefined
    if (message === undefined) return 0
    const chain = this.chainOf(String(message.thread_id))
    const row = this.store
      .sql(
        `SELECT COUNT(*) AS n ${this.universeFrom(chain)}
          WHERE (u.created_at, u.rank, u.s, u.record_id) < (?, 0, -1, ?)`,
      )
      .get(
        ...this.universeArgs(chain),
        String(message.created_at),
        String(messageId),
      ) as EventRow
    return Number(row.n)
  }

  private onDomainEvent(event: StoreDomainEvent): void {
    if (event.type === "thread.created") {
      const thread = (event.payload as { thread: Thread }).thread
      const session = this.session(thread.id)
      if (session !== undefined) {
        this.emitIsolated("session/created", session)
      }
      return
    }
    if (event.type === "turn_event.appended") {
      const appended = (event.payload as { turnEvent: TurnEvent }).turnEvent
      const turn = this.store.turns.get(appended.turnId)
      if (turn === undefined) return
      const session = this.session(turn.threadId)
      if (session === undefined) return
      const seq = this.seqFor(appended.turnId, appended.sequence)
      const projected = translateTurnEvent(appended, seq)
      this.writeLogEvent(turn.threadId, projected)
      this.emitIsolated("session/event", session, projected)
      return
    }
    if (event.type === "message.appended") {
      // Human messages join the DSH universe as user/message rows so
      // the canvas renders user nodes and derives thread titles from
      // them (the golden acceptance bar). Agent/system rows are already
      // represented through their turns' events.
      const message = (event.payload as { message: Message }).message
      if (message.authorType !== "human") return
      const session = this.session(message.threadId)
      if (session === undefined) return
      const projected = this.userMessageEvent(this.seqForMessage(message.id), {
        message_body: message.body,
        created_at: message.createdAt,
      })
      this.writeLogEvent(message.threadId, projected)
      this.emitIsolated("session/event", session, projected)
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
    const total = this.countUniverse(input.sessionId)
    if (input.atSeq > total) {
      throw new Error(`atSeq ${input.atSeq} exceeds session length ${total}`)
    }
    const chain = this.chainOf(input.sessionId)
    const fromCut = this.store
      .sql(
        `SELECT created_at, rank, s, record_id ${this.universeOrdered(chain, " LIMIT 1 OFFSET ?")}`,
      )
      .get(...this.universeArgs(chain, input.atSeq - 1)) as EventRow | undefined
    if (fromCut === undefined) {
      throw new Error(`atSeq ${input.atSeq} exceeds session length ${total}`)
    }
    const nextTurn = this.store
      .sql(
        `SELECT turn_id ${this.universeFrom(chain)}
         WHERE u.turn_id IS NOT NULL
           AND (u.created_at, u.rank, u.s, u.record_id) >= (?, ?, ?, ?)
         ORDER BY u.created_at, u.rank, u.s, u.record_id
         LIMIT 1`,
      )
      .get(
        ...this.universeArgs(chain),
        String(fromCut.created_at),
        Number(fromCut.rank),
        Number(fromCut.s),
        String(fromCut.record_id),
      ) as EventRow | undefined
    if (nextTurn === undefined) {
      throw new Error(
        `atSeq ${input.atSeq} points past the last turn — cannot fork`,
      )
    }
    const forkFromTurnId = String(nextTurn.turn_id)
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
    this.writeSessionLogIfAbsent(result.thread.id)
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
        blank: this.countUniverse(session.id) === 0,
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
