import { randomUUID } from "node:crypto"
import type { DatabaseSync, StatementSync } from "node:sqlite"
import type {
  AgentProfile,
  ArtifactRef,
  Channel,
  ContextHandoff,
  ContextUsage,
  DecisionGate,
  DelegatedQuestion,
  DelegatedTask,
  MemberSession,
  Message,
  Thread,
  Turn,
  TurnEvent,
  TurnEventSummary,
  TurnEventsInput,
  TurnEventsPage,
  Workspace,
  Worktree,
} from "@heph/protocol"
import {
  type Automation,
  type AutomationCreate,
  AutomationCreateSchema,
  type AutomationPatch,
  AutomationPatchSchema,
  type AutomationRun,
  type AutomationRunCreate,
  AutomationRunCreateSchema,
  type AutomationRunPatch,
  AutomationRunPatchSchema,
  AutomationRunSchema,
  AutomationSchema,
  assertAutomationExecution,
  type WorkTodo,
  type WorkTodoCreate,
  WorkTodoCreateSchema,
  type WorkTodoNoteCreate,
  WorkTodoNoteSchema,
  type WorkTodoPatch,
  WorkTodoPatchSchema,
  WorkTodoSchema,
  workTodoBindingPatch,
} from "@heph/protocol"
import { DeliveriesRepo } from "./deliveries.js"
import type { EffectLane, EffectWorkerPool } from "./effect-worker.js"
import { BotCheckInsRepo, BotSuggestionsRepo, MemoriesRepo } from "./memory.js"
import {
  type EffectHandler,
  EventHub,
  jparse,
  mapAgent,
  mapArtifact,
  mapChannel,
  mapContextHandoff,
  mapDelegatedQuestion,
  mapDelegatedTask,
  mapGate,
  mapMemberSession,
  mapMessage,
  mapThread,
  mapTurn,
  mapTurnEvent,
  mapWorkspace,
  mapWorktree,
  Orchestrator,
  StatementCache,
  type StoreCommand,
} from "./orchestrator.js"
import { assertReplay, fingerprint } from "./request-fingerprint.js"
import { UsageRepo } from "./usage.js"

type ReadRow = Record<string, unknown>

export class OutboxRepo {
  constructor(private readonly orchestrator: Orchestrator) {}

  listPending(lane?: EffectLane): Array<{
    id: string
    lane: EffectLane
    kind: string
    payload: unknown
    attempts: number
    createdAt: string
  }> {
    const rows = (
      lane
        ? this.orchestrator
            .sql(
              "SELECT * FROM outbox_effects WHERE status = 'pending' AND lane = ?",
            )
            .all(lane)
        : this.orchestrator
            .sql("SELECT * FROM outbox_effects WHERE status = 'pending'")
            .all()
    ) as ReadRow[]
    return rows.map((row) => ({
      id: String(row.id),
      lane: row.lane as EffectLane,
      kind: String(row.kind),
      payload: jparse(row.payload),
      attempts: Number(row.attempts),
      createdAt: String(row.created_at),
    }))
  }

  recoverStaleDispatched(): number {
    return this.orchestrator.dispatch<number>({ type: "outbox.recover" }).value
  }
  markDispatched(id: string): string | undefined {
    return this.orchestrator.dispatch<string | undefined>({
      type: "outbox.claim",
      id,
    }).value
  }
  markCompleted(id: string, claimId: string): boolean {
    return this.orchestrator.dispatch<boolean>({
      type: "outbox.settle",
      id,
      claimId,
    }).value
  }
  markFailed(id: string, claimId: string, error: unknown): boolean {
    return this.orchestrator.dispatch<boolean>({
      type: "outbox.settle",
      id,
      claimId,
      error: error instanceof Error ? error.message : String(error),
    }).value
  }
}

export class WorkspacesRepo {
  constructor(private readonly store: HephStore) {}

  create(input: { name: string; rootPath: string }): Workspace {
    return this.store.orchestrator.dispatch<Workspace>({
      type: "workspace.create",
      name: input.name,
      rootPath: input.rootPath,
    }).value
  }

  update(id: string, patch: { name: string }): Workspace {
    return this.store.orchestrator.dispatch<Workspace>({
      type: "workspace.update",
      id,
      name: patch.name,
    }).value
  }

  delete(workspaceId: string) {
    return this.store.orchestrator.dispatch<{ deletedWorkspaceId: string }>({
      type: "workspace.delete",
      workspaceId,
    }).value
  }

  get(id: string): Workspace | undefined {
    const row = this.store.sql("SELECT * FROM workspaces WHERE id = ?").get(id)
    return row ? mapWorkspace(row as ReadRow) : undefined
  }

  list(): Workspace[] {
    return (
      this.store
        .sql("SELECT * FROM workspaces ORDER BY created_at")
        .all() as ReadRow[]
    ).map(mapWorkspace)
  }
}

export class AgentsRepo {
  ensureEngine(
    input: Omit<
      Extract<StoreCommand, { type: "agent.ensureEngine" }>,
      "type" | "effects"
    >,
  ): AgentProfile {
    return this.store.orchestrator.dispatch<AgentProfile>({
      ...input,
      type: "agent.ensureEngine",
    }).value
  }
  constructor(private readonly store: HephStore) {}

  openHome(agentId: string, rootPath: string, newChat?: { title?: string }) {
    const { store } = this
    return store.orchestrator.transaction(() => {
      const agent = this.get(agentId)
      if (!agent || agent.archivedAt || agent.kind !== "role")
        throw new Error("Expected an active Bot")
      const row = store
        .sql("SELECT * FROM workspaces WHERE bot_agent_id = ?")
        .get(agentId)
      const workspace = row
        ? mapWorkspace(row)
        : store.orchestrator.dispatch<Workspace>({
            type: "workspace.create",
            name: agent.name,
            botAgentId: agentId,
            rootPath,
          }).value
      const workspaceId = workspace.id
      const channel =
        store.channels
          .listByWorkspace(workspaceId)
          .find((c) => c.kind === "dm" && c.leadAgentId === agentId) ??
        store.channels.create({
          workspaceId,
          kind: "dm",
          name: agent.name,
          leadAgentId: agentId,
          memberAgentIds: [agentId],
        })
      const threads = store.threads
        .listByChannel(channel.id)
        .filter(
          (t) =>
            !t.parentThreadId &&
            !(
              t.origin?.kind === "automation" &&
              t.origin.sourceId === `bot-checkin:${agentId}`
            ),
        )
      const create = (title: string) => {
        const thread = store.threads.create({
          workspaceId,
          channelId: channel.id,
          title,
        })
        threads.push(thread)
        return thread
      }
      const primary = threads[0] ?? create(agent.name)
      const thread = newChat
        ? create(
            newChat.title?.trim() || `${agent.name} · ${threads.length + 1}`,
          )
        : primary
      return { workspace, channel, thread, threads }
    })
  }

  setPinned(id: string, pinned: boolean): AgentProfile {
    return this.store.orchestrator.dispatch<AgentProfile>({
      type: "agent.update",
      id,
      pinned,
    }).value
  }

  requireAvailable(id: string, workspaceId: string): AgentProfile {
    return this.store.orchestrator.requireAvailableAgent(id, workspaceId)
  }

  create(input: {
    workspaceId?: string
    name: string
    providerId: string
    description?: string
    systemPrompt?: string
    avatar?: AgentProfile["avatar"]
    permissionPolicy?: AgentProfile["permissionPolicy"]
    defaultModel?: string | null
    defaultConfigOptions?: Record<string, string>
    botConfig?: AgentProfile["botConfig"]
    hostToolsPolicy?: AgentProfile["hostToolsPolicy"]
  }): AgentProfile {
    return this.store.orchestrator.dispatch<AgentProfile>({
      type: "agent.create",
      ...input,
    }).value
  }

  update(
    id: string,
    patch: {
      name?: string
      providerId?: string
      description?: string
      systemPrompt?: string
      avatar?: AgentProfile["avatar"]
      permissionPolicy?: AgentProfile["permissionPolicy"]
      defaultModel?: string | null
      defaultConfigOptions?: Record<string, string>
      botConfig?: AgentProfile["botConfig"]
      hostToolsPolicy?: AgentProfile["hostToolsPolicy"]
    },
  ): AgentProfile {
    return this.store.orchestrator.dispatch<AgentProfile>({
      type: "agent.update",
      id,
      ...patch,
    }).value
  }

  unarchive(id: string): AgentProfile {
    return this.store.orchestrator.dispatch<AgentProfile>({
      type: "agent.unarchive",
      id,
    }).value
  }
  listAll() {
    return (
      this.store
        .sql("SELECT * FROM agent_profiles ORDER BY name")
        .all() as ReadRow[]
    ).map(mapAgent)
  }
  archive(id: string): AgentProfile {
    return this.store.orchestrator.dispatch<AgentProfile>({
      type: "agent.archive",
      id,
    }).value
  }

  remove(id: string): AgentProfile {
    return this.store.orchestrator.dispatch<AgentProfile>({
      type: "agent.remove",
      id,
    }).value
  }

  get(id: string): AgentProfile | undefined {
    const row = this.store
      .sql("SELECT * FROM agent_profiles WHERE id = ?")
      .get(id)
    return row ? mapAgent(row as ReadRow) : undefined
  }

  listByWorkspace(
    workspaceId?: string,
    opts?: { includeArchived?: boolean },
  ): AgentProfile[] {
    const rows = this.store
      .sql(
        `SELECT * FROM agent_profiles WHERE (
          workspace_id IS NULL OR workspace_id = ?
          OR id = (SELECT bot_agent_id FROM workspaces WHERE id = ?)
        ) AND (? OR archived_at IS NULL) ORDER BY name`,
      )
      .all(
        workspaceId ?? null,
        workspaceId ?? null,
        opts?.includeArchived ? 1 : 0,
      ) as ReadRow[]
    return rows.map(mapAgent)
  }
}

export class ChannelsRepo {
  constructor(private readonly store: HephStore) {}

  create(input: {
    origin?: Thread["origin"]

    workspaceId: string
    kind: Channel["kind"]
    name: string
    leadAgentId: string
    memberAgentIds: string[]
    maxAutoHops?: number
  }): Channel {
    return this.store.orchestrator.dispatch<Channel>({
      type: "channel.create",
      ...input,
    }).value
  }

  rename(channelId: string, name: string): Channel {
    return this.store.orchestrator.dispatch<Channel>({
      type: "channel.rename",
      channelId,
      name,
    }).value
  }
  delete(channelId: string) {
    return this.store.orchestrator.dispatch<{ deletedChannelId: string }>({
      type: "channel.delete",
      channelId,
    }).value
  }

  addMember(channelId: string, agentId: string): Channel {
    return this.store.orchestrator.dispatch<Channel>({
      type: "channel.addMember",
      channelId,
      agentId,
    }).value
  }

  /** Throws when `agentId` is the channel lead — reassign first. */
  removeMember(channelId: string, agentId: string): Channel {
    return this.store.orchestrator.dispatch<Channel>({
      type: "channel.removeMember",
      channelId,
      agentId,
    }).value
  }

  reassignLead(channelId: string, leadAgentId: string): Channel {
    return this.store.orchestrator.dispatch<Channel>({
      type: "channel.reassignLead",
      channelId,
      leadAgentId,
    }).value
  }

  get(id: string): Channel | undefined {
    const row = this.store.sql("SELECT * FROM channels WHERE id = ?").get(id)
    if (!row) {
      return undefined
    }
    const members = (
      this.store
        .sql(
          "SELECT agent_id FROM channel_members WHERE channel_id = ? ORDER BY agent_id",
        )
        .all(id) as ReadRow[]
    ).map((member) => String(member.agent_id))
    return mapChannel(row as ReadRow, members)
  }

  listByWorkspace(workspaceId: string): Channel[] {
    const rows = this.store
      .sql("SELECT * FROM channels WHERE workspace_id = ? ORDER BY created_at")
      .all(workspaceId) as ReadRow[]
    return rows.map((row) => {
      const members = (
        this.store
          .sql(
            "SELECT agent_id FROM channel_members WHERE channel_id = ? ORDER BY agent_id",
          )
          .all(String(row.id)) as ReadRow[]
      ).map((member) => String(member.agent_id))
      return mapChannel(row, members)
    })
  }
}

export class ThreadsRepo {
  detachSubagent(threadId: string): Thread {
    return this.store.orchestrator.dispatch<Thread>({
      type: "thread.detachSubagent",
      threadId,
    }).value
  }
  constructor(private readonly store: HephStore) {}

  create(input: {
    /** Isolated checkouts need the thread ID before Git runs outside the transaction. */
    preallocatedThreadId?: string
    origin?: Thread["origin"]
    channelId: string
    workspaceId: string
    title?: string
    parentThreadId?: string
    forkFromTurnId?: string
    relationshipToParent?: Thread["relationshipToParent"]
    rootThreadId?: string
    permissionPolicyCeiling?: Thread["permissionPolicyCeiling"]
    activeAgentProfileId?: string
    repoPath?: string
    worktreeId?: string
    originCwd?: string
  }): Thread {
    return this.store.orchestrator.dispatch<Thread>({
      type: "thread.create",
      ...input,
    }).value
  }

  createFork(input: {
    threadId: string
    forkFromTurnId: string
    title?: string
    repoPath?: string
    worktreeId?: string
  }): Thread {
    return this.store.orchestrator.dispatch<Thread>({
      type: "thread.createFork",
      ...input,
    }).value
  }

  setActiveAgent(threadId: string, agentProfileId: string): Thread {
    return this.store.orchestrator.dispatch<Thread>({
      type: "thread.setActiveAgent",
      threadId,
      agentProfileId,
    }).value
  }

  /**
   * DB-first convergence: re-parent every thread bound to the worktree back
   * onto the workspace root, preserving `originCwd` (first set from the
   * worktree path), then clear the binding. Returns the affected row count.
   */
  reparentFromWorktree(worktreeId: string, workspaceId: string): number {
    return this.store.orchestrator.dispatch<number>({
      type: "thread.reparentFromWorktree",
      worktreeId,
      workspaceId,
    }).value
  }

  /**
   * Binds an existing thread to an active worktree: sets `worktreeId` and
   * follows `repoPath` to the worktree path (mirroring `thread.create`), so
   * a later `worktree.remove` converges symmetrically — `originCwd` is
   * filled from the worktree path and `repoPath` returns to the workspace
   * root. Rejects missing threads/worktrees, non-active worktrees, and
   * cross-workspace bindings.
   */
  bindWorktree(threadId: string, worktreeId: string): Thread {
    return this.store.orchestrator.dispatch<Thread>({
      type: "thread.bindWorktree",
      threadId,
      worktreeId,
    }).value
  }

  delete(threadId: string) {
    return this.store.orchestrator.dispatch<{
      deletedThreadId: string
      deletedChildThreadIds: string[]
      worktreeIds: string[]
    }>({
      type: "thread.delete",
      threadId,
    }).value
  }

  get(id: string): Thread | undefined {
    const row = this.store.sql("SELECT * FROM threads WHERE id = ?").get(id)
    return row ? mapThread(row as ReadRow) : undefined
  }

  listByChannel(channelId: string): Thread[] {
    return (
      this.store
        .sql(
          "SELECT * FROM threads WHERE channel_id = ? ORDER BY created_at, rowid",
        )
        .all(channelId) as ReadRow[]
    ).map(mapThread)
  }

  listRecentByWorkspace(workspaceId: string, limit: number) {
    if (!Number.isSafeInteger(limit) || limit < 1) {
      throw new RangeError("Invalid recent thread limit")
    }
    // Threads are hard-deleted. Last activity is the most recent ledger
    // entry, or creation time for an empty thread.
    return this.store
      .sql(
        `SELECT t.id AS threadId, c.id AS channelId,
          coalesce(nullif(t.title, ''), c.name) AS title,
          coalesce(last.created_at, t.created_at) AS updatedAt,
          (SELECT count(*) FROM messages WHERE thread_id = t.id) AS messageCount,
          a.name AS leadAgentName,
          coalesce(substr(last.body, 1, 120), '') AS lastMessagePreview
         FROM threads t
         JOIN channels c ON c.id = t.channel_id AND c.workspace_id = t.workspace_id
         JOIN agent_profiles a ON a.id = c.lead_agent_id
         LEFT JOIN messages last ON last.id = (
           SELECT id FROM messages WHERE thread_id = t.id ORDER BY sequence DESC LIMIT 1
         )
         WHERE t.workspace_id = ?
         ORDER BY updatedAt DESC, last.rowid DESC, t.rowid DESC LIMIT ?`,
      )
      .all(workspaceId, limit) as unknown as {
      threadId: string
      channelId: string
      title: string
      updatedAt: string
      messageCount: number
      leadAgentName: string
      lastMessagePreview: string
    }[]
  }

  /**
   * Deterministic root -> threadId ancestry path. With `forkFromTurnId`,
   * validates that the fork point's turn sits on this chain.
   */
  getAncestorChain(threadId: string, forkFromTurnId?: string): Thread[] {
    const chain: Thread[] = []
    const visited = new Set<string>()
    let current: Thread | undefined = this.get(threadId)
    while (current) {
      if (visited.has(current.id)) {
        throw new Error("thread ancestry cycle detected")
      }
      visited.add(current.id)
      chain.push(current)
      current = current.parentThreadId
        ? this.get(current.parentThreadId)
        : undefined
    }
    if (chain.length === 0) {
      throw new Error(`thread ${threadId} not found`)
    }
    chain.reverse()
    if (forkFromTurnId !== undefined) {
      const turn = this.store.turns.get(forkFromTurnId)
      if (!turn) {
        throw new Error(`turn ${forkFromTurnId} not found`)
      }
      if (!chain.some((thread) => thread.id === turn.threadId)) {
        throw new Error("fork point is not on the thread ancestor chain")
      }
    }
    return chain
  }
}

export class MemberSessionsRepo {
  constructor(private readonly store: HephStore) {}

  upsert(input: {
    threadId: string
    agentProfileId: string
    acpSessionId?: string
    status?: MemberSession["status"]
    lastSeenSequence?: number
    stoppedThroughSequence?: number
    pendingForkPrefix?: string
  }): MemberSession {
    return this.store.orchestrator.dispatch<MemberSession>({
      type: "member_session.upsert",
      ...input,
    }).value
  }

  updateContextUsage(
    memberSessionId: string,
    contextUsage: ContextUsage,
  ): MemberSession {
    return this.store.orchestrator.dispatch<MemberSession>({
      type: "member_session.update_context_usage",
      memberSessionId,
      contextUsage,
    }).value
  }

  markPendingForkPrefix(
    threadId: string,
    agentProfileId: string,
    prefix: string,
  ): MemberSession {
    return this.store.orchestrator.dispatch<MemberSession>({
      type: "member_session.markPendingForkPrefix",
      threadId,
      agentProfileId,
      prefix,
    }).value
  }

  /** Watermark advance: sessions already at/above `sequence` stay untouched. */
  advanceStoppedThrough(threadId: string, sequence: number): number {
    return this.store.orchestrator.dispatch<number>({
      type: "member_session.advanceStoppedThrough",
      threadId,
      sequence,
    }).value
  }

  clearAppliedPersona(id: string, resetFulfilled = false): MemberSession {
    return this.store.orchestrator.dispatch<MemberSession>({
      type: "member_session.clearAppliedPersona",
      resetFulfilled,
      id,
    }).value
  }

  markPersonaApplied(
    threadId: string,
    agentProfileId: string,
    personaHash: string,
  ): MemberSession {
    return this.store.orchestrator.dispatch<MemberSession>({
      type: "member_session.markPersonaApplied",
      threadId,
      agentProfileId,
      personaHash,
    }).value
  }

  remove(id: string): string {
    return this.store.orchestrator.dispatch<string>({
      type: "member_session.remove",
      id,
    }).value
  }

  get(id: string): MemberSession | undefined {
    const row = this.store
      .sql("SELECT * FROM member_sessions WHERE id = ?")
      .get(id)
    return row ? mapMemberSession(row as ReadRow) : undefined
  }

  getByThreadAgent(
    threadId: string,
    agentProfileId: string,
  ): MemberSession | undefined {
    const row = this.store
      .sql(
        "SELECT * FROM member_sessions WHERE thread_id = ? AND agent_profile_id = ?",
      )
      .get(threadId, agentProfileId)
    return row ? mapMemberSession(row as ReadRow) : undefined
  }

  listByThread(threadId: string): MemberSession[] {
    return (
      this.store
        .sql("SELECT * FROM member_sessions WHERE thread_id = ? ORDER BY id")
        .all(threadId) as ReadRow[]
    ).map(mapMemberSession)
  }
}

export interface MessageSearchHit {
  messageId: string
  channelId: string
  threadId: string
  workspaceId: string
  sequence: number
  authorLabel: string
  channelTitle: string
  threadTitle: string
  snippet: string
  createdAt: string
}

function messageSnippet(body: string, query: string, channel: string): string {
  const text = body.trim().replace(/\s+/g, " ") || channel.trim()
  const width = 160
  if (text.length <= width) return text
  const needle = query.replace(/\s+/g, " ").toLowerCase()
  const match = text.toLowerCase().indexOf(needle)
  const padding = Math.max(0, Math.floor((width - needle.length) / 2))
  const start = Math.max(0, Math.min(match - padding, text.length - width))
  return text
    .slice(start, start + width)
    .replace(/^[\uDC00-\uDFFF]|[\uD800-\uDBFF]$/g, "")
    .trim()
}

export class MessagesRepo {
  constructor(private readonly store: HephStore) {}

  append(input: {
    executionConfig?: Message["executionConfig"]
    executionAttemptId?: string
    threadId: string
    authorType: Message["authorType"]
    authorLabel: string
    agentProfileId?: string
    body: string
    rootRequestId?: string
    hopCount?: number
    notice?: Message["notice"]
    delegationTargets?: Message["delegationTargets"]
    attachments?: Message["attachments"]
    artifactIds?: string[]
  }): Message {
    return this.store.orchestrator.dispatch<Message>({
      type: "message.append",
      ...input,
    }).value
  }

  listPageByThread(
    threadId: string,
    {
      afterSequence = 0,
      limit = 100,
    }: { afterSequence?: number; limit?: number } = {},
  ): { messages: Message[]; hasMore: boolean } {
    if (
      !Number.isSafeInteger(limit) ||
      limit < 1 ||
      limit >= Number.MAX_SAFE_INTEGER
    )
      throw new RangeError("Invalid message page limit")
    const rows = this.store
      .sql(
        "SELECT * FROM messages WHERE thread_id = ? AND sequence > ? ORDER BY sequence ASC LIMIT ?",
      )
      .all(threadId, afterSequence, limit + 1)
    return {
      messages: rows.slice(0, limit).map(mapMessage),
      hasMore: rows.length > limit,
    }
  }

  get(id: string): Message | undefined {
    const row = this.store.sql("SELECT * FROM messages WHERE id = ?").get(id)
    return row ? mapMessage(row as ReadRow) : undefined
  }

  search(input: {
    query: string
    workspaceId?: string
    limit?: number
  }): MessageSearchHit[] {
    const query = input.query.trim()
    if (!query) return []
    const limit = Math.min(100, Math.max(1, Math.trunc(input.limit ?? 30)))
    const pattern = `%${query.replace(/[\\%_]/g, "\\$&")}%`
    const rows = this.store
      .sql(
        "SELECT m.id AS messageId, c.id AS channelId, t.id AS threadId, " +
          "c.workspace_id AS workspaceId, m.sequence, m.author_label AS authorLabel, " +
          "c.name AS channelTitle, coalesce(t.title, '') AS threadTitle, " +
          "m.body AS snippet, m.created_at AS createdAt " +
          "FROM messages m JOIN threads t ON m.thread_id = t.id " +
          "JOIN channels c ON t.channel_id = c.id AND t.workspace_id = c.workspace_id " +
          "WHERE (? IS NULL OR c.workspace_id = ?) AND (" +
          "m.body LIKE ? ESCAPE '\\' OR c.name LIKE ? ESCAPE '\\' OR " +
          "t.title LIKE ? ESCAPE '\\') " +
          "ORDER BY m.created_at DESC, m.sequence DESC LIMIT ?",
      )
      .all(
        input.workspaceId ?? null,
        input.workspaceId ?? null,
        pattern,
        pattern,
        pattern,
        Number.isNaN(limit) ? 30 : limit,
      ) as unknown as MessageSearchHit[]
    return rows.map((hit) => ({
      ...hit,
      snippet: messageSnippet(hit.snippet, query, hit.channelTitle),
    }))
  }

  recentByThread(
    threadId: string,
    limit: number,
    beforeSequence = Number.MAX_SAFE_INTEGER,
  ): Message[] {
    const rows = this.store
      .sql(
        "SELECT * FROM messages WHERE thread_id = ? AND sequence < ? ORDER BY sequence DESC LIMIT ?",
      )
      .all(threadId, beforeSequence, limit) as ReadRow[]
    return rows.map(mapMessage)
  }

  listByThread(threadId: string, afterSequence?: number): Message[] {
    const rows = afterSequence
      ? (this.store
          .sql(
            "SELECT * FROM messages WHERE thread_id = ? AND sequence > ? ORDER BY sequence",
          )
          .all(threadId, afterSequence) as ReadRow[])
      : (this.store
          .sql("SELECT * FROM messages WHERE thread_id = ? ORDER BY sequence")
          .all(threadId) as ReadRow[])
    return rows.map(mapMessage)
  }
}

export class TurnsRepo {
  constructor(private readonly store: HephStore) {}

  start(input: {
    threadId: string
    memberSessionId: string
    agentProfileId?: string
    triggerMessageId?: string
    triggerSequence?: number
  }): Turn {
    return this.store.orchestrator.dispatch<Turn>({
      type: "turn.start",
      ...input,
    }).value
  }

  complete(input: {
    turnId: string
    completedReply?: string
    lastSeenSequence?: number
    clearPendingForkPrefix?: string
    tokenUsage?: Turn["tokenUsage"]
    durationMs?: number
    artifactIds?: string[]
  }): Turn {
    return this.store.orchestrator.dispatch<Turn>({
      type: "turn.complete",
      ...input,
    }).value
  }

  fail(turnId: string, message?: string): Turn {
    return this.store.orchestrator.dispatch<Turn>({
      type: "turn.fail",
      turnId,
      message,
    }).value
  }

  cancel(turnId: string): Turn {
    return this.store.orchestrator.dispatch<Turn>({
      type: "turn.cancel",
      turnId,
    }).value
  }

  /** Single atomic `UPDATE ... WHERE handed_off = 0`; true iff claimed here. */
  claimHandoff(turnId: string): boolean {
    return this.store.orchestrator.dispatch<boolean>({
      type: "turn.claimHandoff",
      turnId,
    }).value
  }

  get(id: string): Turn | undefined {
    const row = this.store.sql("SELECT * FROM turns WHERE id = ?").get(id)
    return row ? mapTurn(row as ReadRow) : undefined
  }

  recentByThread(threadId: string, limit: number, beforeId?: string): Turn[] {
    const rows = this.store
      .sql(
        "SELECT * FROM turns WHERE thread_id = ? AND (? IS NULL OR rowid < " +
          "(SELECT rowid FROM turns WHERE thread_id = ? AND id = ?)) ORDER BY rowid DESC LIMIT ?",
      )
      .all(
        threadId,
        beforeId ?? null,
        threadId,
        beforeId ?? null,
        limit,
      ) as ReadRow[]
    return rows.map(mapTurn)
  }

  listByThread(threadId: string): Turn[] {
    return (
      this.store
        .sql("SELECT * FROM turns WHERE thread_id = ? ORDER BY rowid")
        .all(threadId) as ReadRow[]
    ).map(mapTurn)
  }
}

export class TurnEventsRepo {
  constructor(private readonly store: HephStore) {}

  append(input: {
    turnId: string
    parentId?: string
    kind: TurnEvent["kind"]
    payload: unknown
  }): TurnEvent {
    return this.store.orchestrator.dispatch<TurnEvent>({
      type: "turn_event.append",
      ...input,
    }).value
  }

  get(id: string): TurnEvent | undefined {
    const row = this.store.sql("SELECT * FROM turn_events WHERE id = ?").get(id)
    return row ? mapTurnEvent(row as ReadRow) : undefined
  }

  listByTurn(turnId: string): TurnEvent[] {
    return (
      this.store
        .sql("SELECT * FROM turn_events WHERE turn_id = ? ORDER BY sequence")
        .all(turnId) as ReadRow[]
    ).map(mapTurnEvent)
  }

  summary(turnId: string): TurnEventSummary {
    // The (turn_id, kind) covering index avoids loading historical payloads.
    const counts = this.store
      .sql(`SELECT kind, COUNT(*) AS n FROM turn_events
            WHERE turn_id = ? GROUP BY kind`)
      .all(turnId)
    return {
      turnId,
      eventCount: counts.reduce((sum, row) => sum + Number(row.n), 0),
      kinds: counts.map((row) => row.kind as TurnEvent["kind"]),
      toolCount: Number(counts.find((row) => row.kind === "tool_call")?.n ?? 0),
    }
  }

  page({
    threadId,
    turnIds,
    afterSequence,
    limit,
    maxBytes,
  }: TurnEventsInput): Pick<
    TurnEventsPage,
    "events" | "hasMore" | "nextAfterSequence"
  > {
    // Resolve the opaque cursor to two indexed seeks. Ordering by turn first
    // keeps concurrent turns contiguous without sorting their event payloads.
    const cursor = afterSequence
      ? this.store
          .sql(`SELECT t.rowid AS position, e.sequence
            FROM turn_events e JOIN turns t ON t.id = e.turn_id
            WHERE e.rowid = ? AND t.thread_id = ?`)
          .get(afterSequence, threadId)
      : undefined
    if (afterSequence && !cursor) throw new Error("Invalid turn event cursor")
    const turns = this.store.sql(`SELECT rowid AS position, id FROM turns
        WHERE thread_id = ? AND rowid >= ? ORDER BY rowid`)
    const rows = this.store.sql(`SELECT rowid AS cursor, * FROM turn_events
        WHERE turn_id = ? AND sequence > ? ORDER BY sequence`)
    const selected = turnIds && new Set(turnIds)
    const events: TurnEvent[] = []
    let nextAfterSequence = afterSequence
    let bytes = 2 // JSON array brackets
    for (const turn of turns.iterate(threadId, cursor?.position ?? 0)) {
      if (selected && !selected.has(String(turn.id))) continue
      const sequence = cursor?.position === turn.position ? cursor.sequence : -1
      for (const row of rows.iterate(turn.id, sequence)) {
        if (events.length === limit)
          return { events, hasMore: true, nextAfterSequence }
        const event = mapTurnEvent(row)
        bytes +=
          Buffer.byteLength(JSON.stringify(event)) + (events.length ? 1 : 0)
        // Never strand a client on a single large tool result.
        if (events.length && bytes > maxBytes)
          return { events, hasMore: true, nextAfterSequence }
        events.push(event)
        nextAfterSequence = Number(row.cursor)
      }
    }
    return { events, hasMore: false, nextAfterSequence }
  }

  /**
   * Exact count of turn events on the ancestor chain up to and including
   * `forkFromTurnId` — the `inheritedEventCount` for Logical Fork.
   */
  countThroughTurn(threadId: string, forkFromTurnId: string): number {
    const chain = this.store.threads.getAncestorChain(threadId, forkFromTurnId)
    // `rowid` gives true insertion order, immune to same-ms createdAt ties.
    const placeholders = chain.map(() => "?").join(", ")
    const row = this.store
      .sql(
        `SELECT COUNT(*) AS n
           FROM turn_events te
           JOIN turns t ON t.id = te.turn_id
          WHERE t.thread_id IN (${placeholders})
            AND t.rowid <= (SELECT rowid FROM turns WHERE id = ?)`,
      )
      .get(...chain.map((thread) => thread.id), forkFromTurnId) as ReadRow
    return Number(row.n)
  }
}

export class GatesRepo {
  constructor(private readonly store: HephStore) {}

  raise(input: {
    workspaceId: string
    threadId: string
    turnId?: string
    kind: DecisionGate["kind"]
    title: string
    payload: unknown
  }): DecisionGate {
    return this.store.orchestrator.dispatch<DecisionGate>({
      type: "gate.raise",
      ...input,
    }).value
  }

  /** Strictly human-only; sets `resolvedBy: "human"` + `resolvedAt`. */
  resolve(gateId: string, resolution: unknown, actor: string): DecisionGate {
    return this.store.orchestrator.dispatch<DecisionGate>({
      type: "gate.resolve",
      gateId,
      resolution,
      actor,
    }).value
  }

  cancel(gateId: string): boolean {
    return this.store.orchestrator.dispatch<boolean>({
      type: "gate.cancel",
      gateId,
    }).value
  }

  get(id: string): DecisionGate | undefined {
    const row = this.store
      .sql("SELECT * FROM decision_gates WHERE id = ?")
      .get(id)
    return row ? mapGate(row as ReadRow) : undefined
  }

  listPending(workspaceId?: string): DecisionGate[] {
    const rows = workspaceId
      ? (this.store
          .sql(
            "SELECT * FROM decision_gates WHERE status = 'pending' AND workspace_id = ? ORDER BY created_at, id",
          )
          .all(workspaceId) as ReadRow[])
      : (this.store
          .sql(
            "SELECT * FROM decision_gates WHERE status = 'pending' ORDER BY created_at, id",
          )
          .all() as ReadRow[])
    return rows.map(mapGate)
  }

  list(filter?: {
    workspaceId?: string
    status?: "pending" | "resolved" | "cancelled" | "all"
    limit?: number
  }): DecisionGate[] {
    const clauses: string[] = []
    const params: Array<string | number> = []
    if (filter?.workspaceId) {
      clauses.push("workspace_id = ?")
      params.push(filter.workspaceId)
    }
    if (filter?.status && filter.status !== "all") {
      clauses.push("status = ?")
      params.push(filter.status)
    }
    const where = clauses.length > 0 ? `WHERE ${clauses.join(" AND ")}` : ""
    const limit = Math.max(0, Math.trunc(filter?.limit ?? 100))
    params.push(limit)
    const rows = this.store
      .sql(
        `SELECT * FROM decision_gates ${where} ORDER BY created_at DESC, rowid DESC LIMIT ?`,
      )
      .all(...params) as ReadRow[]
    return rows.map(mapGate)
  }
}

export class WorktreesRepo {
  constructor(private readonly store: HephStore) {}

  create(input: {
    workspaceId: string
    repoPath: string
    path: string
    branch: string
    baseRef?: string
    checkoutIdentity?: string
  }): Worktree {
    return this.store.orchestrator.dispatch<Worktree>({
      type: "worktree.create",
      ...input,
    }).value
  }

  /** Converges DB-first (threads re-parented, snapshot event emitted). */
  remove(worktreeId: string): Worktree {
    return this.store.orchestrator.dispatch<Worktree>({
      type: "worktree.remove",
      worktreeId,
    }).value
  }

  get(id: string): Worktree | undefined {
    const row = this.store.sql("SELECT * FROM worktrees WHERE id = ?").get(id)
    return row ? mapWorktree(row as ReadRow) : undefined
  }

  activeByPath(path: string): Worktree | undefined {
    const row = this.store
      .sql(
        "SELECT * FROM worktrees WHERE status = 'active' AND path = ? ORDER BY rowid DESC LIMIT 1",
      )
      .get(path)
    return row ? mapWorktree(row as ReadRow) : undefined
  }

  list(): Worktree[] {
    return (
      this.store
        .sql("SELECT * FROM worktrees ORDER BY created_at, id")
        .all() as ReadRow[]
    ).map(mapWorktree)
  }

  listByWorkspace(workspaceId: string): Worktree[] {
    return (
      this.store
        .sql(
          "SELECT * FROM worktrees WHERE workspace_id = ? ORDER BY created_at, id",
        )
        .all(workspaceId) as ReadRow[]
    ).map(mapWorktree)
  }
}

export class ArtifactsRepo {
  constructor(private readonly store: HephStore) {}

  attach(input: {
    workspaceId: string
    threadId: string
    turnId?: string
    kind: string
    label: string
    uri: string
    metadata?: unknown
  }): ArtifactRef {
    return this.store.orchestrator.dispatch<ArtifactRef>({
      type: "artifact.attach",
      ...input,
    }).value
  }

  get(id: string): ArtifactRef | undefined {
    const row = this.store.sql("SELECT * FROM artifacts WHERE id = ?").get(id)
    return row ? mapArtifact(row as ReadRow) : undefined
  }

  listByThread(threadId: string): ArtifactRef[] {
    return (
      this.store
        .sql(
          "SELECT * FROM artifacts WHERE thread_id = ? ORDER BY created_at, id",
        )
        .all(threadId) as ReadRow[]
    ).map(mapArtifact)
  }
}

type CreateDelegatedTask = {
  targetWorkspaceId?: string
  workspaceId: string
  parentThreadId: string
  parentTurnId?: string
  childThreadId: string
  targetAgentProfileId: string
  title: string
  prompt: string
  isolation: DelegatedTask["isolation"]
  mode: DelegatedTask["mode"]
  status?: DelegatedTask["status"]
  completionWake: DelegatedTask["completionWake"]
  permissionPolicy: DelegatedTask["permissionPolicy"]
  worktreeId?: string
  clientRequestId?: string
  handoffVersion?: number
}

type DelegationReservation = { task: DelegatedTask; created: boolean }

export class DelegatedTasksRepo {
  constructor(private readonly store: HephStore) {}

  reserve(
    input: Omit<CreateDelegatedTask, "childThreadId" | "worktreeId"> & {
      repoPath: string
    },
    originalRequest?: Record<string, unknown>,
  ): DelegationReservation {
    return this.store.orchestrator.dispatch<DelegationReservation>({
      type: "delegated_task.reserve",
      originalRequest,
      ...input,
    }).value
  }

  create(input: CreateDelegatedTask): DelegatedTask {
    return this.store.orchestrator.dispatch<DelegatedTask>({
      type: "delegated_task.create",
      ...input,
    }).value
  }

  update(
    taskId: string,
    patch: {
      status?: DelegatedTask["status"]
      completionWake?: DelegatedTask["completionWake"]
      worktreeId?: string | null
      resultSummary?: string
      errorMessage?: string
      handoffVersion?: number
      completedAt?: string
    },
  ): DelegatedTask {
    return this.store.orchestrator.dispatch<DelegatedTask>({
      type: "delegated_task.update",
      taskId,
      ...patch,
    }).value
  }

  get(id: string): DelegatedTask | undefined {
    const row = this.store
      .sql("SELECT * FROM delegated_tasks WHERE id = ?")
      .get(id)
    return row ? mapDelegatedTask(row as ReadRow) : undefined
  }

  getByChildThread(childThreadId: string): DelegatedTask | undefined {
    const row = this.store
      .sql(
        `SELECT * FROM delegated_tasks
          WHERE child_thread_id = ? AND detached_at IS NULL
          ORDER BY created_at DESC, rowid DESC
          LIMIT 1`,
      )
      .get(childThreadId)
    return row ? mapDelegatedTask(row as ReadRow) : undefined
  }

  getByClientRequestId(
    parentThreadId: string,
    clientRequestId: string,
    originalRequest?: object,
  ): DelegatedTask | undefined {
    const row = this.store
      .sql(
        `SELECT * FROM delegated_tasks
          WHERE parent_thread_id = ? AND client_request_id = ?`,
      )
      .get(parentThreadId, clientRequestId)
    if (row && originalRequest) assertReplay(row, fingerprint(originalRequest))
    return row ? mapDelegatedTask(row as ReadRow) : undefined
  }

  listByParent(parentThreadId: string): DelegatedTask[] {
    return (
      this.store
        .sql(
          `SELECT * FROM delegated_tasks
            WHERE parent_thread_id = ? AND detached_at IS NULL
            ORDER BY created_at, rowid`,
        )
        .all(parentThreadId) as ReadRow[]
    ).map(mapDelegatedTask)
  }

  listByWorkspace(workspaceId: string): DelegatedTask[] {
    return (
      this.store
        .sql(
          `SELECT * FROM delegated_tasks
            WHERE workspace_id = ? AND detached_at IS NULL
            ORDER BY created_at DESC, rowid DESC`,
        )
        .all(workspaceId) as ReadRow[]
    ).map(mapDelegatedTask)
  }

  listActive(workspaceId?: string): DelegatedTask[] {
    const rows = workspaceId
      ? (this.store
          .sql(
            `SELECT * FROM delegated_tasks
              WHERE workspace_id = ?
                AND status IN ('queued', 'starting', 'running', 'waiting_question')
              ORDER BY created_at, rowid`,
          )
          .all(workspaceId) as ReadRow[])
      : (this.store
          .sql(
            `SELECT * FROM delegated_tasks
              WHERE status IN ('queued', 'starting', 'running', 'waiting_question')
              ORDER BY created_at, rowid`,
          )
          .all() as ReadRow[])
    return rows.map(mapDelegatedTask)
  }
}

export class DelegatedQuestionsRepo {
  constructor(private readonly store: HephStore) {}

  raise(input: {
    workspaceId: string
    taskId: string
    parentThreadId: string
    childThreadId: string
    childTurnId?: string
    question: string
    options?: DelegatedQuestion["options"]
    context?: unknown
  }): DelegatedQuestion {
    return this.store.orchestrator.dispatch<DelegatedQuestion>({
      type: "delegated_question.raise",
      ...input,
    }).value
  }

  answer(
    questionId: string,
    answer: string,
    answeredBy: NonNullable<DelegatedQuestion["answeredBy"]>,
  ): DelegatedQuestion {
    return this.store.orchestrator.dispatch<DelegatedQuestion>({
      type: "delegated_question.answer",
      questionId,
      answer,
      answeredBy,
    }).value
  }

  cancel(questionId: string): boolean {
    return this.store.orchestrator.dispatch<boolean>({
      type: "delegated_question.cancel",
      questionId,
    }).value
  }

  get(id: string): DelegatedQuestion | undefined {
    const row = this.store
      .sql("SELECT * FROM delegated_questions WHERE id = ?")
      .get(id)
    return row ? mapDelegatedQuestion(row as ReadRow) : undefined
  }

  listPendingByParent(parentThreadId: string): DelegatedQuestion[] {
    return (
      this.store
        .sql(
          `SELECT * FROM delegated_questions
            WHERE parent_thread_id = ? AND status = 'pending'
            ORDER BY created_at, rowid`,
        )
        .all(parentThreadId) as ReadRow[]
    ).map(mapDelegatedQuestion)
  }

  listPendingByChild(childThreadId: string): DelegatedQuestion[] {
    return (
      this.store
        .sql(
          `SELECT * FROM delegated_questions
            WHERE child_thread_id = ? AND status = 'pending'
            ORDER BY created_at, rowid`,
        )
        .all(childThreadId) as ReadRow[]
    ).map(mapDelegatedQuestion)
  }

  listByWorkspace(
    workspaceId: string,
    status: DelegatedQuestion["status"] | "all" = "all",
  ): DelegatedQuestion[] {
    const rows =
      status === "all"
        ? (this.store
            .sql(
              `SELECT * FROM delegated_questions
                WHERE workspace_id = ?
                ORDER BY created_at DESC, rowid DESC`,
            )
            .all(workspaceId) as ReadRow[])
        : (this.store
            .sql(
              `SELECT * FROM delegated_questions
                WHERE workspace_id = ? AND status = ?
                ORDER BY created_at DESC, rowid DESC`,
            )
            .all(workspaceId, status) as ReadRow[])
    return rows.map(mapDelegatedQuestion)
  }
}

export class ContextHandoffsRepo {
  constructor(private readonly store: HephStore) {}

  record(input: {
    workspaceId: string
    threadId: string
    targetAgentProfileId: string
    targetAcpSessionId?: string
    baseAcpSessionId?: string
    strategy: ContextHandoff["strategy"]
    version?: number
    coveredFromSeq: number
    coveredToSeq: number
    omittedMessageIds?: string[]
    renderedText: string
    deliveryStatus?: ContextHandoff["deliveryStatus"]
  }): ContextHandoff {
    return this.store.orchestrator.dispatch<ContextHandoff>({
      type: "context_handoff.record",
      ...input,
    }).value
  }

  markDelivered(
    id: string,
    targetAcpSessionId?: string,
    deliveredTurnId?: string,
  ): ContextHandoff {
    return this.store.orchestrator.dispatch<ContextHandoff>({
      type: "context_handoff.markDelivered",
      id,
      targetAcpSessionId,
      deliveredTurnId,
    }).value
  }

  listByThread(threadId: string): ContextHandoff[] {
    return this.store
      .sql(
        "SELECT * FROM context_handoffs WHERE thread_id = ? ORDER BY target_agent_profile_id, version",
      )
      .all(threadId)
      .map(mapContextHandoff)
  }

  listPendingForTarget(
    threadId: string,
    targetAgentProfileId: string,
  ): ContextHandoff[] {
    return this.listByThreadAgent(threadId, targetAgentProfileId, true)
  }

  listByThreadAgent(
    threadId: string,
    targetAgentProfileId: string,
    pendingOnly = false,
  ): ContextHandoff[] {
    return this.store
      .sql(
        `SELECT * FROM context_handoffs
            WHERE thread_id = ? AND target_agent_profile_id = ?
            ${pendingOnly ? "AND delivery_status = 'pending'" : ""}
            ORDER BY version`,
      )
      .all(threadId, targetAgentProfileId)
      .map(mapContextHandoff)
  }

  latestVersion(threadId: string, targetAgentProfileId: string): number {
    const row = this.store
      .sql(
        `SELECT COALESCE(MAX(version), 0) AS latest
           FROM context_handoffs
          WHERE thread_id = ? AND target_agent_profile_id = ?`,
      )
      .get(threadId, targetAgentProfileId) as ReadRow
    return Number(row.latest)
  }
}

// The three flat protocol schemas supply a fixed column list. Requests only
// supply bound values, and every patch uses the same cached UPDATE statement.
abstract class AutomationTable<
  T extends Automation | AutomationRun | WorkTodo,
> {
  private readonly fields: [keyof T, string][]

  constructor(
    protected readonly store: HephStore,
    private readonly table: "automations" | "automation_runs" | "work_todos",
    private readonly schema: { shape: object; parse(value: unknown): T },
  ) {
    this.fields = (Object.keys(schema.shape) as (keyof T & string)[]).map(
      (key) => [
        key,
        key === "configOptions"
          ? "config_options_json"
          : key.replace(/[A-Z]/g, (letter) => `_${letter.toLowerCase()}`),
      ],
    )
  }

  protected select(clause: string, ...params: (string | number)[]): T[] {
    return this.store
      .sql(`SELECT * FROM ${this.table} ${clause}`)
      .all(...params)
      .map((row) => {
        const value: ReadRow = {}
        for (const [key, column] of this.fields) {
          if (row[column] !== null)
            value[String(key)] =
              column === "config_options_json"
                ? JSON.parse(String(row[column]))
                : column === "enabled"
                  ? row[column] === 1
                  : row[column]
        }
        return this.schema.parse(value)
      })
  }

  get(id: string): T | undefined {
    return this.select("WHERE id = ?", id)[0]
  }

  protected remove(id: string): boolean {
    return (
      this.store.sql(`DELETE FROM ${this.table} WHERE id = ?`).run(id)
        .changes === 1
    )
  }

  protected save(values: object, id?: string): T {
    const write = () => {
      const previous = id === undefined ? undefined : this.get(id)
      if (id !== undefined && !previous)
        throw new Error(`${this.table} not found: ${id}`)
      // A poll or post may complete after deletion has settled this run.
      // Retries always create a new run.
      if (previous && "automationId" in previous && previous.finishedAt)
        return previous
      if (previous && "assigneeKind" in previous)
        values = workTodoBindingPatch(previous, values)
      const data: ReadRow = { ...previous, id: id ?? randomUUID() }
      for (const [key, value] of Object.entries(values)) {
        if (value === null) delete data[key]
        else if (value !== undefined) data[key] = value
      }
      const now = new Date().toISOString()
      if (this.table === "automation_runs") data.startedAt ??= now
      else {
        data.createdAt ??= now
        data.updatedAt = now
      }
      const entity = this.schema.parse(data)
      if ("scheduleKind" in entity) assertAutomationExecution(entity)
      this.checkReferences(entity)
      const columns = this.fields.map(([, column]) => column)
      const params = this.fields.map(([key]) => {
        const value: unknown = entity[key]
        if (value === undefined) return null
        if (key === "configOptions") return JSON.stringify(value)
        return typeof value === "boolean" ? Number(value) : String(value)
      })
      if (previous) {
        const set = columns.map((column) => `${column} = ?`).join(", ")
        this.store
          .sql(`UPDATE ${this.table} SET ${set} WHERE id = ?`)
          .run(...params, previous.id)
      } else {
        const slots = columns.map(() => "?").join(", ")
        this.store
          .sql(
            `INSERT INTO ${this.table} (${columns.join(", ")}) VALUES (${slots})`,
          )
          .run(...params)
      }
      return entity
    }
    return this.store.db.isTransaction
      ? write()
      : this.store.orchestrator.transaction(() => ({ entity: write() })).entity
  }

  private checkReferences(entity: Automation | AutomationRun | WorkTodo) {
    const { workspaceId } = entity
    const refs = [
      ["agent_profiles", "agentProfileId" in entity && entity.agentProfileId],
      ["channels", "channelId" in entity && entity.channelId],
      ["worktrees", "worktreeId" in entity && entity.worktreeId],
      [
        "agent_profiles",
        "createdByAgentId" in entity && entity.createdByAgentId,
      ],
      ["channels", "sourceChannelId" in entity && entity.sourceChannelId],
    ] as const
    for (const [table, id] of refs) {
      if (
        id &&
        !this.store
          .sql(
            `SELECT 1 FROM ${table} WHERE id = ? AND (workspace_id = ? ${table === "agent_profiles" ? "OR workspace_id IS NULL" : ""})`,
          )
          .get(id, workspaceId)
      )
        throw new Error(`Invalid foreign key: ${table} outside workspace`)
    }
    if ("sourceThreadId" in entity && entity.sourceThreadId)
      this.checkThread(
        workspaceId,
        entity.sourceThreadId,
        entity.sourceChannelId,
      )
    if ("threadId" in entity && entity.threadId)
      this.checkThread(workspaceId, entity.threadId, entity.channelId)
  }
  private checkThread(
    workspaceId: string,
    threadId: string,
    channelId?: string,
  ) {
    const row = this.store
      .sql("SELECT channel_id FROM threads WHERE id = ? AND workspace_id = ?")
      .get(threadId, workspaceId)
    if (!row || (channelId && channelId !== row.channel_id))
      throw new Error(
        "Invalid foreign key: thread outside workspace or channel",
      )
  }
}

export class AutomationsRepo extends AutomationTable<Automation> {
  constructor(store: HephStore) {
    super(store, "automations", AutomationSchema)
  }
  list(workspaceId?: string) {
    return workspaceId === undefined
      ? this.select("ORDER BY created_at, rowid")
      : this.select(
          "WHERE workspace_id = ? ORDER BY created_at, rowid",
          workspaceId,
        )
  }
  create(input: AutomationCreate) {
    return this.save(AutomationCreateSchema.parse(input))
  }
  update(id: string, patch: AutomationPatch) {
    return this.save(AutomationPatchSchema.parse(patch), id)
  }
  delete(id: string) {
    return this.remove(id)
  }
}

export class AutomationRunsRepo extends AutomationTable<AutomationRun> {
  constructor(store: HephStore) {
    super(store, "automation_runs", AutomationRunSchema)
  }
  listByAutomation(automationId: string, limit?: number) {
    if (limit !== undefined && (!Number.isSafeInteger(limit) || limit < 1))
      throw new Error("Expected a positive integer limit")
    return this.select(
      "WHERE automation_id = ? ORDER BY started_at DESC, rowid DESC LIMIT ?",
      automationId,
      limit ?? -1,
    )
  }
  listActive() {
    return this.select(
      "WHERE status IN ('queued', 'running') ORDER BY started_at, rowid",
    )
  }
  claimScheduledRun(
    automationId: string,
    scheduledFor: string,
    nextRunAt: string,
  ) {
    return this.store.orchestrator.transaction(() => {
      const item = this.store.automations.get(automationId)
      if (
        !item?.enabled ||
        item.scheduleKind !== "cron" ||
        item.nextRunAt !== scheduledFor ||
        Date.parse(scheduledFor) > Date.now()
      )
        return { automation: item ?? null, run: null }
      if (!(Date.parse(nextRunAt) > Date.parse(scheduledFor)))
        throw new Error("Next occurrence must follow scheduled occurrence")

      // BEGIN IMMEDIATE fences the comparison, insert and schedule update.
      // Even a rewound schedule must never authorize the same launch twice.
      const existing = this.store
        .sql(
          "SELECT 1 FROM automation_runs WHERE automation_id = ? AND scheduled_for = ?",
        )
        .get(automationId, scheduledFor)
      const run = existing
        ? null
        : this.save({
            automationId,
            scheduledFor,
            workspaceId: item.workspaceId,
            trigger: "schedule",
            status: "queued",
            executionAttemptId: randomUUID(),
            executionPhase: "provisioning",
            executionAgentId: item.agentProfileId,
          })
      const automation = this.store.automations.update(automationId, {
        nextRunAt,
      })
      return { automation, run }
    })
  }
  create(input: AutomationRunCreate) {
    return this.save(AutomationRunCreateSchema.parse(input))
  }
  update(id: string, patch: AutomationRunPatch) {
    return this.save(AutomationRunPatchSchema.parse(patch), id)
  }
  findRunningByThread(threadId: string): AutomationRun | undefined {
    // A paused delivery holds its thread while the attempt waits for resume.
    return this.select(
      "WHERE thread_id = ? AND status IN ('queued', 'running') ORDER BY started_at DESC, rowid DESC LIMIT 1",
      threadId,
    )[0]
  }
}

export class TodosRepo extends AutomationTable<WorkTodo> {
  constructor(store: HephStore) {
    super(store, "work_todos", WorkTodoSchema)
  }
  list({
    workspaceId,
    status,
    assigneeKind,
  }: {
    workspaceId?: string
    assigneeKind?: WorkTodo["assigneeKind"]
    status?: WorkTodo["status"]
  } = {}) {
    const conditions: string[] = []
    const params: string[] = []
    if (workspaceId !== undefined) {
      conditions.push("workspace_id = ?")
      params.push(workspaceId)
    }
    if (status !== undefined) {
      conditions.push("status = ?")
      params.push(status)
    }
    if (assigneeKind !== undefined) {
      conditions.push("assignee_kind = ?")
      params.push(assigneeKind)
    }
    const where = conditions.length ? `WHERE ${conditions.join(" AND ")}` : ""
    return this.select(`${where} ORDER BY created_at, rowid`, ...params)
  }
  create(input: WorkTodoCreate) {
    const assigneeKind =
      input.assigneeKind ?? (input.agentProfileId ? "agent" : "unassigned")
    return this.save(
      WorkTodoCreateSchema.parse({
        ...input,
        assigneeKind,
        agentProfileId:
          assigneeKind === "agent" ? input.agentProfileId : undefined,
      }),
    )
  }
  update(id: string, patch: WorkTodoPatch) {
    const data = WorkTodoPatchSchema.parse(patch)
    if (data.agentProfileId !== undefined)
      data.assigneeKind ??= data.agentProfileId ? "agent" : "unassigned"
    if (data.assigneeKind && data.assigneeKind !== "agent")
      data.agentProfileId = null
    return this.save(data, id)
  }
  delete(id: string) {
    return this.remove(id)
  }
  listNotes(todoId: string) {
    return this.store
      .sql(`
      SELECT id, todo_id AS todoId, author_kind AS authorKind,
        author_agent_id AS authorAgentId, author_label AS authorLabel,
        body, created_at AS createdAt
      FROM work_todo_notes WHERE todo_id = ? ORDER BY created_at, rowid
    `)
      .all(todoId)
      .map(({ authorAgentId, ...row }) =>
        WorkTodoNoteSchema.parse(
          authorAgentId === null ? row : { ...row, authorAgentId },
        ),
      )
  }
  addNote(input: WorkTodoNoteCreate) {
    const note = WorkTodoNoteSchema.parse({
      ...input,
      id: randomUUID(),
      createdAt: new Date().toISOString(),
    })
    const {
      id,
      todoId,
      authorKind,
      authorAgentId,
      authorLabel,
      body,
      createdAt,
    } = note
    const result = this.store
      .sql(`
      INSERT INTO work_todo_notes
        (id, todo_id, author_kind, author_agent_id, author_label, body, created_at)
      SELECT ?, id, ?, ?, ?, ?, ? FROM work_todos
      WHERE id = ? AND (? IS NULL OR EXISTS (
        SELECT 1 FROM agent_profiles
        WHERE (workspace_id IS NULL OR workspace_id = work_todos.workspace_id) AND id = ?
      ))
    `)
      .run(
        id,
        authorKind,
        authorAgentId ?? null,
        authorLabel,
        body,
        createdAt,
        todoId,
        authorAgentId ?? null,
        authorAgentId ?? null,
      )
    if (!result.changes)
      throw new Error(
        "Invalid foreign key: missing todo or author outside workspace",
      )
    return note
  }
  findRunningByThread(threadId: string): WorkTodo | undefined {
    return this.select(
      "WHERE thread_id = ? AND assignee_kind = 'agent' AND status = 'running' ORDER BY updated_at DESC, rowid DESC LIMIT 1",
      threadId,
    )[0]
  }
}

export class HephStore {
  readonly memories: MemoriesRepo
  readonly botSuggestions: BotSuggestionsRepo
  readonly botCheckIns: BotCheckInsRepo
  readonly automations: AutomationsRepo
  readonly automationRuns: AutomationRunsRepo
  readonly todos: TodosRepo
  readonly usage: UsageRepo
  readonly db: DatabaseSync
  readonly events: EventHub
  readonly orchestrator: Orchestrator
  readonly outbox: OutboxRepo
  readonly workspaces: WorkspacesRepo
  readonly agents: AgentsRepo
  readonly channels: ChannelsRepo
  readonly threads: ThreadsRepo
  readonly memberSessions: MemberSessionsRepo
  readonly deliveries: DeliveriesRepo
  readonly messages: MessagesRepo
  readonly turns: TurnsRepo
  readonly turnEvents: TurnEventsRepo
  readonly gates: GatesRepo
  readonly worktrees: WorktreesRepo
  readonly artifacts: ArtifactsRepo
  readonly delegatedTasks: DelegatedTasksRepo
  readonly delegatedQuestions: DelegatedQuestionsRepo
  readonly contextHandoffs: ContextHandoffsRepo

  private readonly cache: StatementCache

  constructor(
    db: DatabaseSync,
    options: {
      workerPool?: EffectWorkerPool
      effectHandler?: EffectHandler
    } = {},
  ) {
    this.db = db
    this.cache = new StatementCache(db)
    this.events = new EventHub()
    this.orchestrator = new Orchestrator(db, this.events, options)
    this.outbox = new OutboxRepo(this.orchestrator)
    this.memories = new MemoriesRepo(this.orchestrator)
    this.botSuggestions = new BotSuggestionsRepo(this.orchestrator)
    this.botCheckIns = new BotCheckInsRepo(this.orchestrator)
    this.automations = new AutomationsRepo(this)
    this.automationRuns = new AutomationRunsRepo(this)
    this.todos = new TodosRepo(this)
    this.usage = new UsageRepo(this)
    this.workspaces = new WorkspacesRepo(this)
    this.agents = new AgentsRepo(this)
    this.channels = new ChannelsRepo(this)
    this.threads = new ThreadsRepo(this)
    this.memberSessions = new MemberSessionsRepo(this)
    this.deliveries = new DeliveriesRepo(db, this.orchestrator)
    this.messages = new MessagesRepo(this)
    this.turns = new TurnsRepo(this)
    this.turnEvents = new TurnEventsRepo(this)
    this.gates = new GatesRepo(this)
    this.worktrees = new WorktreesRepo(this)
    this.artifacts = new ArtifactsRepo(this)
    this.delegatedTasks = new DelegatedTasksRepo(this)
    this.delegatedQuestions = new DelegatedQuestionsRepo(this)
    this.contextHandoffs = new ContextHandoffsRepo(this)
  }

  close(): void {
    if (!this.db.isOpen) return
    try {
      this.db.exec("PRAGMA wal_checkpoint(TRUNCATE)")
    } catch {
      // A read-only connection cannot checkpoint. Still release its handle.
    }
    this.db.close()
  }

  /** Pin the event fence and projections together without reserving a write lock. */
  readSnapshot<T>(
    read: (snapshotSeq: number) => T extends PromiseLike<unknown> ? never : T,
  ): T {
    this.db.exec("BEGIN")
    try {
      const row = this.sql(
        "SELECT COALESCE(MAX(seq), 0) AS seq FROM domain_events",
      ).get()
      const result = read(Number(row?.seq))
      this.db.exec("COMMIT")
      return result
    } catch (error) {
      if (this.db.isTransaction) this.db.exec("ROLLBACK")
      throw error
    }
  }

  sql(text: string): StatementSync {
    return this.cache.sql(text)
  }
}
