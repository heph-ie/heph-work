import type {
  AgentProfile,
  ArtifactRef,
  BotCheckInState,
  BotSuggestion,
  Channel,
  ContextHandoff,
  DaemonEventEnvelope,
  DecisionGate,
  DelegatedQuestion,
  DelegatedTask,
  MemberSession,
  MemoryEntry,
  Message,
  MessageDelivery,
  Thread,
  ThreadRuntimeHold,
  Turn,
  TurnEvent,
  Workspace,
  Worktree,
} from "@heph/protocol"
import { StoreDomainEventSchema } from "@heph/protocol"
import type { Locale } from "./i18n/index.js"
import { providerForEvent } from "./lib/provider-subagents.js"
import { removeThreadAnchors } from "./lib/stream-anchors.js"
import { indexActivity } from "./lib/thread-activity.js"
import type { SlashSource } from "./primitives/SlashCommandPill.js"
import { createTurnHistory } from "./turn-history.js"

export type WorkbenchEvent =
  DaemonEventEnvelope | { type: "plugins.themesChanged" }

/**
 * Minimal `useSyncExternalStore`-compatible reactive store. Snapshots are
 * replaced (never mutated) so React subscribers re-render only on real
 * identity changes; updates to one store never notify another store's
 * listeners.
 */
export interface Store<T> {
  getSnapshot(): T
  subscribe(listener: () => void): () => void
  set(updater: (prev: T) => T): void
}

export function createStore<T>(initial: T): Store<T> {
  let snapshot = initial
  const listeners = new Set<() => void>()
  return {
    getSnapshot: () => snapshot,
    subscribe(listener: () => void): () => void {
      listeners.add(listener)
      return () => {
        listeners.delete(listener)
      }
    },
    set(updater: (prev: T) => T): void {
      const next = updater(snapshot)
      if (Object.is(next, snapshot)) {
        return
      }
      snapshot = next
      for (const listener of [...listeners]) {
        listener()
      }
    },
  }
}

type TimelineIndex<T> = Pick<
  Store<ReadonlyMap<string, readonly T[]>>,
  "getSnapshot" | "subscribe"
>

function indexBy<T>(
  source: Store<readonly T[]>,
  key: (item: T) => string | undefined,
) {
  let previous: readonly T[] | undefined
  let groups = new Map<string, T[]>()
  return {
    subscribe: source.subscribe,
    // Only the live append path knows the previous rows are unchanged.
    append(before: readonly T[], after: readonly T[], row: T) {
      if (previous !== before) return
      previous = after
      const id = key(row)
      if (id === undefined) return
      groups = new Map(groups).set(id, [...(groups.get(id) ?? []), row])
    },
    getSnapshot() {
      const items = source.getSnapshot()
      if (previous === items) return groups
      const next = new Map<string, T[]>()
      for (const row of items) {
        const id = key(row)
        if (id === undefined) continue
        const group = next.get(id)
        if (group) group.push(row)
        else next.set(id, [row])
      }
      // Keep settled rows referentially stable when a token arrives elsewhere.
      for (const [id, rows] of next) {
        const old = groups.get(id)
        if (
          old?.length === rows.length &&
          rows.every((row, i) => row === old[i])
        )
          next.set(id, old)
      }
      previous = items
      groups = next
      return groups
    },
  }
}

function createTurnEventStore() {
  const source = createStore<readonly TurnEvent[]>(EMPTY_ENTITIES)
  const turnEventsByTurnId = indexBy(source, (event) => event.turnId)
  // Text and thinking deltas don't change the inspector outline.
  const overviewEventsByTurnId = indexBy(source, (event) =>
    event.kind === "tool_call" ||
    event.kind === "tool_result" ||
    event.kind === "plan_step" ||
    event.kind === "diff"
      ? event.turnId
      : undefined,
  )
  const providerEventsByThreadId = indexBy(
    source,
    (event) => providerForEvent(event)?.parentThreadId,
  )
  const positions = new Map<string, number>()
  const turnEvent: Store<readonly TurnEvent[]> = {
    ...source,
    set(update) {
      source.set((previous) => {
        const next = update(previous)
        if (next === previous) return previous
        positions.clear()
        for (const [index, event] of next.entries())
          positions.set(event.id, index)
        return next
      })
    },
  }

  function appendTurnEvent(event: TurnEvent) {
    source.set((previous) => {
      const index = positions.get(event.id)
      // Replays may replace an event, as can a fresh hydration. Let each
      // index rebuild lazily from the replacement snapshot in those cases.
      if (index !== undefined) return Object.freeze(previous.with(index, event))
      const next = Object.freeze([...previous, event])
      positions.set(event.id, previous.length)
      turnEventsByTurnId.append(previous, next, event)
      overviewEventsByTurnId.append(previous, next, event)
      providerEventsByThreadId.append(previous, next, event)
      return next
    })
  }
  return {
    turnEvent,
    turnEventsByTurnId,
    overviewEventsByTurnId,
    providerEventsByThreadId,
    appendTurnEvent,
  }
}

export function readIndexedGroup<T>(
  value: ReadonlyMap<string, readonly T[]> | readonly T[],
  id: string,
  keyOf: (item: T) => string,
): readonly T[] {
  return "get" in value
    ? (value.get(id) ?? EMPTY_ENTITIES)
    : value.filter((item) => keyOf(item) === id)
}

export type ConnectionState =
  | "idle"
  | "connecting"
  | "online"
  | "offline"
  | "auth_failed"
  | "switching"
  | "closed"

export interface MessageCard {
  kind: "command" | "tool" | "artifact"
  name: string
  payload: unknown
}

export type CommandResultMessage = Message & {
  card: MessageCard & { kind: "command" }
}

export interface DaemonEndpointInfo {
  url: string
  label?: string
}

export interface DaemonSnapshot {
  /** Never carries the token; credentials stay inside the RPC client. */
  endpoint: DaemonEndpointInfo | null
  state: ConnectionState
  /** Set when the event stream detected a seq gap (`seq > lastSeq + 1`). */
  missedEvents: boolean
}

export function upsertById<T extends { id: string }>(
  list: readonly T[],
  next: T,
): readonly T[] {
  const index = list.findIndex((item) => item.id === next.id)
  const updated = index === -1 ? [...list, next] : list.with(index, next)
  return Object.freeze(updated)
}

function removeWhere<T>(
  store: Store<readonly T[]>,
  matches: (item: T) => boolean,
): void {
  store.set((prev) => {
    const next = prev.filter((item) => !matches(item))
    return next.length === prev.length ? prev : Object.freeze(next)
  })
}

export function removeById<T extends { id: string }>(
  list: readonly T[],
  id: string,
): readonly T[] {
  const index = list.findIndex((item) => item.id === id)
  if (index === -1) {
    return list
  }
  return Object.freeze(list.toSpliced(index, 1))
}

type SlashCatalogs = ReadonlyMap<string, ReadonlyMap<string, SlashSource>>

/**
 * Event-driven projections of the daemon's canonical graph. Entities
 * hydrate from `DaemonEventEnvelope`s (snapshots are embedded in event
 * payloads, so consumers never re-derive shapes from table rows) and are
 * seeded on connect from the daemon's read-only hydration RPCs, then
 * kept fresh by the live stream. Ephemeral: `resetEphemeral()` clears
 * them on daemon switch. The daemon snapshot itself is owned by the
 * `DaemonRpcClient`.
 */
export interface WorkbenchStores {
  localeStore: Store<Locale>
  themeStore: Store<"light" | "dark">
  colorThemeStore: Store<string>
  themeRevision: Store<number>
  clientPluginErrors: Store<Record<string, string>>
  messageDeliveries: Store<readonly MessageDelivery[]>
  activity: Pick<
    Store<ReturnType<typeof indexActivity>>,
    "getSnapshot" | "subscribe"
  >
  activeHolds: Store<readonly ThreadRuntimeHold[]>
  stopping: Store<readonly string[]>
  daemon: Store<DaemonSnapshot>
  workspace: Store<readonly Workspace[]>
  agent: Store<readonly AgentProfile[]>
  channel: Store<readonly Channel[]>
  thread: Store<readonly Thread[]>
  memberSession: Store<readonly MemberSession[]>
  contextHandoff: Store<readonly ContextHandoff[]>
  messagesByThreadId: TimelineIndex<Message>
  turnsByThreadId: TimelineIndex<Turn>
  turnHistory: ReturnType<typeof createTurnHistory>
  turnEventsByTurnId: TimelineIndex<TurnEvent>
  overviewEventsByTurnId: TimelineIndex<TurnEvent>
  providerEventsByThreadId: TimelineIndex<TurnEvent>
  /** Explicit segment choices survive row windowing and inspector switches. */
  workLogDisclosure: Map<string, boolean>
  slashCatalogs: Store<SlashCatalogs>
  commandResult: Store<readonly CommandResultMessage[]>
  message: Store<readonly Message[]>
  turn: Store<readonly Turn[]>
  turnEvent: Store<readonly TurnEvent[]>
  gate: Store<readonly DecisionGate[]>
  worktree: Store<readonly Worktree[]>
  artifact: Store<readonly ArtifactRef[]>
  memories: Store<readonly MemoryEntry[]>
  botSuggestions: Store<readonly BotSuggestion[]>
  botCheckIns: Store<readonly BotCheckInState[]>
  delegatedTask: Store<readonly DelegatedTask[]>
  delegatedQuestion: Store<readonly DelegatedQuestion[]>
  beginHydration(newSocket?: boolean): {
    current(): boolean
    finish(seq?: number): void
  }
  applyEnvelope(envelope: WorkbenchEvent): void
  removeThreads(ids: Set<string>, workspaceId: string): void
  resetEphemeral(): void
}

const EMPTY_ENTITIES: readonly never[] = Object.freeze([])

export function createWorkbenchStores(): WorkbenchStores {
  const daemon = createStore<DaemonSnapshot>({
    endpoint: null,
    state: "idle",
    missedEvents: false,
  })
  const clientPluginErrors = createStore<Record<string, string>>({})
  const themeRevision = createStore(0)
  const workspace = createStore<readonly Workspace[]>(EMPTY_ENTITIES)
  const agent = createStore<readonly AgentProfile[]>(EMPTY_ENTITIES)
  const channel = createStore<readonly Channel[]>(EMPTY_ENTITIES)
  const thread = createStore<readonly Thread[]>(EMPTY_ENTITIES)
  const memberSession = createStore<readonly MemberSession[]>(EMPTY_ENTITIES)
  const contextHandoff = createStore<readonly ContextHandoff[]>(EMPTY_ENTITIES)
  const slashCatalogs = createStore<SlashCatalogs>(new Map())
  const commandResult =
    createStore<readonly CommandResultMessage[]>(EMPTY_ENTITIES)
  const message = createStore<readonly Message[]>(EMPTY_ENTITIES)
  const turn = createStore<readonly Turn[]>(EMPTY_ENTITIES)
  const {
    turnEvent,
    turnEventsByTurnId,
    overviewEventsByTurnId,
    providerEventsByThreadId,
    appendTurnEvent,
  } = createTurnEventStore()
  const turnsByThreadId = indexBy(turn, (t) => t.threadId)
  const turnHistory = createTurnHistory(turnsByThreadId, turnEvent)
  const workLogDisclosure = new Map<string, boolean>()
  function pruneDisclosures(removed: (threadId: string) => boolean) {
    for (const key of workLogDisclosure.keys()) {
      if (removed(key.slice(0, key.indexOf(":")))) workLogDisclosure.delete(key)
    }
  }
  // A refreshed snapshot can replace the thread list after missed deletions.
  thread.subscribe(() => {
    if (!workLogDisclosure.size) return
    const live = new Set(thread.getSnapshot().map((t) => t.id))
    pruneDisclosures((id) => !live.has(id))
  })
  const gate = createStore<readonly DecisionGate[]>(EMPTY_ENTITIES)
  const worktree = createStore<readonly Worktree[]>(EMPTY_ENTITIES)
  const artifact = createStore<readonly ArtifactRef[]>(EMPTY_ENTITIES)
  const messageDeliveries = createStore<readonly MessageDelivery[]>([])
  const activeHolds = createStore<readonly ThreadRuntimeHold[]>([])
  const stopping = createStore<readonly string[]>([])
  const memories = createStore<readonly MemoryEntry[]>(EMPTY_ENTITIES)
  const botSuggestions = createStore<readonly BotSuggestion[]>(EMPTY_ENTITIES)
  const botCheckIns = createStore<readonly BotCheckInState[]>(EMPTY_ENTITIES)
  const delegatedTask = createStore<readonly DelegatedTask[]>(EMPTY_ENTITIES)
  const delegatedQuestion =
    createStore<readonly DelegatedQuestion[]>(EMPTY_ENTITIES)

  // Rebuild lazily once per change, shared by every mounted activity consumer.
  let activityIndex: ReturnType<typeof indexActivity> | undefined
  const listeners = new Set<() => void>()
  for (const source of [
    thread,
    memberSession,
    message,
    turn,
    gate,
    delegatedTask,
    delegatedQuestion,
    messageDeliveries,
    activeHolds,
  ]) {
    source.subscribe(() => {
      activityIndex = undefined
      for (const listener of listeners) listener()
    })
  }
  const activity = {
    subscribe(listener: () => void) {
      listeners.add(listener)
      return () => {
        listeners.delete(listener)
      }
    },
    getSnapshot() {
      activityIndex ??= indexActivity({
        threads: thread.getSnapshot(),
        sessions: memberSession.getSnapshot(),
        messages: message.getSnapshot(),
        turns: turn.getSnapshot(),
        gates: gate.getSnapshot(),
        tasks: delegatedTask.getSnapshot(),
        questions: delegatedQuestion.getSnapshot(),
        deliveries: messageDeliveries.getSnapshot(),
        holds: activeHolds.getSnapshot(),
      })
      return activityIndex
    },
  }

  function removeThreads(
    ids: Set<string>,
    scope: string,
    deleteWorkspace = false,
  ): void {
    removeThreadAnchors(
      daemon.getSnapshot().endpoint?.url ?? "local",
      (workspace, id) =>
        workspace === scope && (deleteWorkspace || ids.has(id)),
    )
    const workspaceId = deleteWorkspace ? scope : undefined
    const turnIds = new Set(
      turn
        .getSnapshot()
        .filter((t) => ids.has(t.threadId))
        .map((t) => t.id),
    )
    const related = (item: DelegatedTask | DelegatedQuestion) =>
      item.workspaceId === workspaceId ||
      ids.has(item.parentThreadId) ||
      ids.has(item.childThreadId)
    turnHistory.forget(ids, turnIds)
    pruneDisclosures((id) => ids.has(id))
    removeWhere(activeHolds, (h) => ids.has(h.threadId))
    removeWhere(messageDeliveries, (d) => ids.has(d.threadId))
    removeWhere(turnEvent, (e) => turnIds.has(e.turnId))
    removeWhere(turn, (t) => ids.has(t.threadId))
    removeWhere(memberSession, (s) => ids.has(s.threadId))
    removeWhere(
      contextHandoff,
      (h) => ids.has(h.threadId) || h.workspaceId === workspaceId,
    )
    removeWhere(commandResult, (m) => ids.has(m.threadId))
    removeWhere(message, (m) => ids.has(m.threadId))
    removeWhere(
      gate,
      (g) => g.workspaceId === workspaceId || ids.has(g.threadId),
    )
    removeWhere(
      artifact,
      (a) => a.workspaceId === workspaceId || ids.has(a.threadId),
    )
    removeWhere(delegatedQuestion, related)
    removeWhere(delegatedTask, related)
    removeWhere(thread, (t) => ids.has(t.id))
  }

  let generation = 0
  let buffered: DaemonEventEnvelope[] | undefined
  function beginHydration(newSocket?: boolean) {
    const owner = ++generation
    if (newSocket || !buffered) buffered = []
    const current = () => generation === owner
    return {
      current,
      finish(seq = -1) {
        if (!current()) return
        const events = buffered
        buffered = undefined
        for (const event of events ?? [])
          if (event.seq > seq) applyEnvelope(event)
        // A complete snapshot reconciles deletions missed while offline.
        // Failed or superseded hydrations cannot prove a thread is gone.
        if (seq >= 0 && Number.isSafeInteger(seq)) {
          const live = new Set(thread.getSnapshot().map((row) => row.id))
          removeThreadAnchors(
            daemon.getSnapshot().endpoint?.url ?? "local",
            (_, id) => !live.has(id),
          )
        }
      },
    }
  }

  function applyEnvelope(envelope: WorkbenchEvent): void {
    if (!("seq" in envelope) || envelope.type === "plugins.themesChanged") {
      themeRevision.set((revision) => revision + 1)
      return
    }
    if (buffered) {
      buffered.push(envelope)
      return
    }
    // Runtime-validated by the protocol schema; unknown future event
    // types are ignored for forward compatibility. (The protocol union's
    // discriminator is string-typed, so narrowing happens via these
    // per-case payload casts instead of the union itself.)
    let validated: unknown
    try {
      validated = StoreDomainEventSchema.parse(envelope)
    } catch {
      return
    }
    const { type, payload } = validated as { type: string; payload: unknown }
    switch (type) {
      case "memory_entry.upserted": {
        const { memoryEntry } = payload as { memoryEntry: MemoryEntry }
        memories.set((prev) => upsertById(prev, memoryEntry))
        return
      }
      case "memory_entry.deleted": {
        const { id } = payload as { id: string }
        memories.set((prev) => removeById(prev, id))
        return
      }
      case "bot_suggestion.upserted": {
        const { botSuggestion } = payload as { botSuggestion: BotSuggestion }
        botSuggestions.set((prev) =>
          botSuggestion.status === "open"
            ? upsertById(prev, botSuggestion)
            : removeById(prev, botSuggestion.id),
        )
        return
      }
      case "bot_check_in.updated": {
        const { botCheckIn } = payload as { botCheckIn: BotCheckInState }
        botCheckIns.set((prev) => [
          ...prev.filter(
            (row) => row.agentProfileId !== botCheckIn.agentProfileId,
          ),
          botCheckIn,
        ])
        return
      }
      case "delivery.updated": {
        const { delivery } = payload as { delivery: MessageDelivery }
        messageDeliveries.set((prev) =>
          prev.some(
            (d) => d.id === delivery.id && d.revision >= delivery.revision,
          )
            ? prev
            : upsertById(prev, delivery),
        )
        return
      }
      case "acp.hold_changed": {
        const { hold } = payload as { hold: ThreadRuntimeHold }
        activeHolds.set((prev) => {
          const rest = prev.filter((h) => h.handleId !== hold.handleId)
          return hold.backgroundTaskCount > 0 ? [...rest, hold] : rest
        })
        return
      }
      case "workspace.deleted": {
        const { workspaceId } = payload as { workspaceId: string }
        const belongs = (item: { workspaceId?: string | null }) =>
          item.workspaceId === workspaceId
        removeThreads(
          new Set(
            thread
              .getSnapshot()
              .filter(belongs)
              .map((t) => t.id),
          ),
          workspaceId,
          true,
        )
        removeWhere(memories, belongs)
        botSuggestions.set((items) =>
          items.map((item) =>
            item.targetWorkspaceId === workspaceId
              ? { ...item, targetWorkspaceId: undefined }
              : item,
          ),
        )
        removeWhere(channel, belongs)
        removeWhere(agent, belongs)
        removeWhere(worktree, belongs)
        workspace.set((prev) => removeById(prev, workspaceId))
        return
      }
      case "channel.deleted": {
        const { channelId } = payload as { channelId: string }
        removeThreads(
          new Set(
            thread
              .getSnapshot()
              .filter((t) => t.channelId === channelId)
              .map((t) => t.id),
          ),
          envelope.workspaceId,
        )
        channel.set((prev) => removeById(prev, channelId))
        return
      }
      case "thread.deleted": {
        const { threadId } = payload as { threadId: string }
        removeThreads(new Set([threadId]), envelope.workspaceId)
        return
      }
      case "workspace.created":
      case "workspace.updated": {
        const current = (payload as { workspace: Workspace }).workspace
        workspace.set((prev) => upsertById(prev, current))
        return
      }
      case "agent_profile.added":
      case "agent_profile.updated": {
        const current = (payload as { agentProfile: AgentProfile }).agentProfile
        agent.set((prev) => upsertById(prev, current))
        return
      }
      case "agent_profile.removed": {
        // Tombstone carries the full snapshot (events.ts); the id rides
        // along inside it.
        const removed = (payload as { agentProfile: AgentProfile }).agentProfile
        removeWhere(memories, (row) => row.agentProfileId === removed.id)
        removeWhere(botSuggestions, (row) => row.agentProfileId === removed.id)
        removeWhere(botCheckIns, (row) => row.agentProfileId === removed.id)
        agent.set((prev) => removeById(prev, removed.id))
        return
      }
      case "channel.created":
      case "channel.updated": {
        const current = (payload as { channel: Channel }).channel
        channel.set((prev) => upsertById(prev, current))
        return
      }
      case "thread.created":
      case "thread.updated": {
        const current = (payload as { thread: Thread }).thread
        thread.set((prev) => upsertById(prev, current))
        return
      }
      case "member_session.upserted": {
        const current = (payload as { memberSession: MemberSession })
          .memberSession
        memberSession.set((prev) => upsertById(prev, current))
        return
      }
      case "member_session.removed": {
        // Bare-id tombstone (events.ts).
        const removedId = (payload as { memberSessionId: string })
          .memberSessionId
        memberSession.set((prev) => removeById(prev, removedId))
        return
      }
      case "context_handoff.recorded":
      case "context_handoff.updated": {
        const current = (payload as { contextHandoff: ContextHandoff })
          .contextHandoff
        contextHandoff.set((prev) => upsertById(prev, current))
        return
      }
      case "message.appended": {
        const appended = (payload as { message: Message }).message
        message.set((prev) => upsertById(prev, appended))
        return
      }
      case "turn.started":
      case "turn.updated":
      case "turn.completed": {
        const current = (payload as { turn: Turn }).turn
        turn.set((prev) => upsertById(prev, current))
        turnHistory.update(current)
        return
      }
      case "turn_event.appended": {
        const appended = (payload as { turnEvent: TurnEvent }).turnEvent
        appendTurnEvent(appended)
        turnHistory.appended(appended.turnId)
        return
      }
      case "decision_gate.updated":
      case "gate.raised":
      case "gate.resolved": {
        const updated = (payload as { gate: DecisionGate }).gate
        gate.set((prev) => upsertById(prev, updated))
        return
      }
      case "gate.cancelled": {
        // Bare-id tombstone (events.ts).
        const cancelledId = (payload as { gateId: string }).gateId
        gate.set((prev) => {
          const existing = prev.find((g) => g.id === cancelledId)
          if (!existing || existing.status === "cancelled") {
            return prev
          }
          return upsertById(prev, { ...existing, status: "cancelled" })
        })
        return
      }
      case "worktree.updated":
      case "worktree.created":
      case "worktree.removed": {
        // `created` upserts the snapshot; `removed` carries the full
        // snapshot (events.ts) and drops it from the projection.
        const snapshot = (payload as { worktree: Worktree }).worktree
        if (type === "worktree.removed") {
          const root = workspace
            .getSnapshot()
            .find((w) => w.id === snapshot.workspaceId)?.rootPath
          thread.set((prev) =>
            prev.map((t) =>
              t.worktreeId === snapshot.id
                ? {
                    ...t,
                    worktreeId: undefined,
                    originCwd: t.originCwd ?? snapshot.path,
                    repoPath: root,
                  }
                : t,
            ),
          )
          worktree.set((prev) => removeById(prev, snapshot.id))
          return
        }
        worktree.set((prev) => upsertById(prev, snapshot))
        return
      }
      case "artifact.updated":
      case "artifact.attached": {
        const attached = (payload as { artifactRef: ArtifactRef }).artifactRef
        artifact.set((prev) => upsertById(prev, attached))
        return
      }
      case "delegated_task.created":
      case "delegated_task.updated": {
        const current = (payload as { delegatedTask: DelegatedTask })
          .delegatedTask
        delegatedTask.set((prev) =>
          current.detachedAt
            ? removeById(prev, current.id)
            : upsertById(prev, current),
        )
        return
      }
      case "delegated_question.updated":
      case "delegated_question.raised":
      case "delegated_question.answered": {
        const current = (payload as { delegatedQuestion: DelegatedQuestion })
          .delegatedQuestion
        delegatedQuestion.set((prev) => upsertById(prev, current))
        return
      }
      case "delegated_question.cancelled": {
        const cancelledId = (payload as { delegatedQuestionId: string })
          .delegatedQuestionId
        delegatedQuestion.set((prev) => {
          const existing = prev.find((q) => q.id === cancelledId)
          if (!existing || existing.status === "cancelled") {
            return prev
          }
          return upsertById(prev, { ...existing, status: "cancelled" })
        })
        return
      }
      default:
    }
  }

  function resetEphemeral(): void {
    generation++
    turnHistory.reset()
    buffered = undefined
    clientPluginErrors.set(() => ({}))
    workspace.set(() => EMPTY_ENTITIES)
    agent.set(() => EMPTY_ENTITIES)
    channel.set(() => EMPTY_ENTITIES)
    thread.set(() => EMPTY_ENTITIES)
    memberSession.set(() => EMPTY_ENTITIES)
    contextHandoff.set(() => EMPTY_ENTITIES)
    slashCatalogs.set(() => new Map())
    commandResult.set(() => EMPTY_ENTITIES)
    message.set(() => EMPTY_ENTITIES)
    turn.set(() => EMPTY_ENTITIES)
    workLogDisclosure.clear()
    turnEvent.set(() => EMPTY_ENTITIES)
    gate.set(() => EMPTY_ENTITIES)
    worktree.set(() => EMPTY_ENTITIES)
    artifact.set(() => EMPTY_ENTITIES)
    activeHolds.set(() => [])
    messageDeliveries.set(() => [])
    stopping.set(() => [])
    memories.set(() => EMPTY_ENTITIES)
    botSuggestions.set(() => EMPTY_ENTITIES)
    botCheckIns.set(() => EMPTY_ENTITIES)
    delegatedTask.set(() => EMPTY_ENTITIES)
    delegatedQuestion.set(() => EMPTY_ENTITIES)
  }

  return {
    localeStore: createStore<Locale>("en"),
    themeStore: createStore<"light" | "dark">("light"),
    colorThemeStore: createStore<string>("default"),
    themeRevision,
    clientPluginErrors,
    daemon,
    workspace,
    activity,
    agent,
    channel,
    thread,
    memberSession,
    contextHandoff,
    messagesByThreadId: indexBy(message, (m) => m.threadId),
    turnsByThreadId,
    turnHistory,
    turnEventsByTurnId,
    overviewEventsByTurnId,
    providerEventsByThreadId,
    workLogDisclosure,
    slashCatalogs,
    commandResult,
    message,
    turn,
    turnEvent,
    gate,
    worktree,
    artifact,
    stopping,
    activeHolds,
    messageDeliveries,
    delegatedTask,
    delegatedQuestion,
    memories,
    botSuggestions,
    botCheckIns,
    beginHydration,
    applyEnvelope,
    removeThreads,
    resetEphemeral,
  }
}
