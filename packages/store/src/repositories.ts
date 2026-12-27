import type { DatabaseSync, StatementSync } from "node:sqlite"
import type {
  AgentProfile,
  AgentTemplate,
  ArtifactRef,
  Channel,
  ContextHandoff,
  DecisionGate,
  DelegatedQuestion,
  DelegatedTask,
  MemberSession,
  Message,
  StoreDomainEvent,
  Thread,
  Turn,
  TurnEvent,
  Workspace,
  Worktree,
} from "@heph/protocol"
import { transitionOutbox } from "@heph/protocol"
import type { EffectLane, EffectWorkerPool } from "./effect-worker.js"
import {
  type EffectHandler,
  EventHub,
  jparse,
  mapAgent,
  mapAgentTemplate,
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
  updateOutbox,
} from "./orchestrator.js"

type ReadRow = Record<string, unknown>

export class OutboxRepo {
  constructor(private readonly cache: StatementCache) {}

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
        ? this.cache
            .sql(
              "SELECT * FROM outbox_effects WHERE status = 'pending' AND lane = ?",
            )
            .all(lane)
        : this.cache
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
    const next = transitionOutbox("dispatched", { type: "recover_stale" })
    if (next.kind !== "accepted") return 0
    return Number(
      this.cache
        .sql(
          "UPDATE outbox_effects SET status = ?, dispatched_at = NULL WHERE status = 'dispatched'",
        )
        .run(next.state).changes,
    )
  }
  markDispatched(id: string): void {
    updateOutbox(this.cache, id, { type: "dispatch" })
  }
  markDone(id: string): void {
    updateOutbox(this.cache, id, { type: "succeed" })
  }
  markFailed(id: string, error: unknown): void {
    updateOutbox(this.cache, id, { type: "fail" }, error)
  }
}

// Reuse the orchestrator's event sequence and publish only after commit.
function mutate<T>(
  store: HephStore,
  run: (events: StoreDomainEvent[], event: Orchestrator["event"]) => T,
): T {
  const events: StoreDomainEvent[] = []
  store.db.exec("BEGIN IMMEDIATE")
  let result: T
  try {
    // biome-ignore lint/complexity/useLiteralKeys: TypeScript requires bracket access for this private transaction helper.
    result = run(events, store.orchestrator["event"].bind(store.orchestrator))
    store.db.exec("COMMIT")
  } catch (error) {
    store.db.exec("ROLLBACK")
    throw error
  }
  for (const event of events) store.events.emit(event)
  return result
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
    return mutate(this.store, (events, event) => {
      if (!this.get(workspaceId))
        throw new Error(`Workspace ${workspaceId} not found`)
      const rows = this.store
        .sql("SELECT id FROM threads WHERE workspace_id = ?")
        .all(workspaceId)
      this.store.orchestrator.deleteThreads(rows.map((row) => String(row.id)))
      this.store
        .sql(`DELETE FROM channel_members WHERE channel_id IN
        (SELECT id FROM channels WHERE workspace_id = ?)`)
        .run(workspaceId)
      for (const table of ["channels", "worktrees", "agent_profiles"]) {
        this.store
          .sql(`DELETE FROM ${table} WHERE workspace_id = ?`)
          .run(workspaceId)
      }
      this.store.sql("DELETE FROM workspaces WHERE id = ?").run(workspaceId)
      events.push(event("workspace.deleted", workspaceId, { workspaceId }))
      return { deletedWorkspaceId: workspaceId }
    })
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

export class AgentTemplatesRepo {
  constructor(private readonly store: HephStore) {}

  create(input: {
    name: string
    providerId: string
    description?: string
    systemPrompt?: string
    avatar?: AgentTemplate["avatar"]
    permissionPolicy?: AgentTemplate["permissionPolicy"]
    hostToolsPolicy?: AgentTemplate["hostToolsPolicy"]
  }): AgentTemplate {
    return this.store.orchestrator.dispatch<AgentTemplate>({
      type: "agent_template.create",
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
      avatar?: AgentTemplate["avatar"]
      permissionPolicy?: AgentTemplate["permissionPolicy"]
      hostToolsPolicy?: AgentTemplate["hostToolsPolicy"]
    },
  ): AgentTemplate {
    return this.store.orchestrator.dispatch<AgentTemplate>({
      type: "agent_template.update",
      id,
      ...patch,
    }).value
  }

  delete(id: string): string {
    return this.store.orchestrator.dispatch<string>({
      type: "agent_template.delete",
      id,
    }).value
  }

  get(id: string): AgentTemplate | undefined {
    const row = this.store
      .sql("SELECT * FROM agent_templates WHERE id = ?")
      .get(id)
    return row ? mapAgentTemplate(row as ReadRow) : undefined
  }

  list(): AgentTemplate[] {
    return (
      this.store
        .sql("SELECT * FROM agent_templates ORDER BY name, created_at")
        .all() as ReadRow[]
    ).map(mapAgentTemplate)
  }
}

export class AgentsRepo {
  constructor(private readonly store: HephStore) {}

  create(input: {
    workspaceId: string
    templateId?: string
    name?: string
    providerId?: string
    description?: string
    systemPrompt?: string
    avatar?: AgentProfile["avatar"]
    permissionPolicy?: AgentProfile["permissionPolicy"]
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
      hostToolsPolicy?: AgentProfile["hostToolsPolicy"]
    },
  ): AgentProfile {
    return this.store.orchestrator.dispatch<AgentProfile>({
      type: "agent.update",
      id,
      ...patch,
    }).value
  }

  archive(id: string): AgentProfile {
    return mutate(this.store, (events, event) => {
      // Apply the existing lead guard and membership changes in this transaction.
      // biome-ignore lint/complexity/useLiteralKeys: TypeScript requires bracket access for this private transaction helper.
      const outcome = this.store.orchestrator["apply"]({
        type: "agent.archive",
        id,
      })
      events.push(...outcome.events)
      const rows = this.store
        .sql(`UPDATE threads SET active_agent_profile_id = (
        SELECT a.id FROM channels c JOIN agent_profiles a ON a.id = c.lead_agent_id
        WHERE c.id = threads.channel_id AND a.archived_at IS NULL
      ) WHERE active_agent_profile_id = ?
        AND relationship_to_parent IS NOT 'subagent' RETURNING *`)
        .all(id)
      for (const row of rows) {
        const thread = mapThread(row)
        events.push(event("thread.updated", thread.workspaceId, { thread }))
      }
      return outcome.value as AgentProfile
    })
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
    workspaceId: string,
    opts?: { includeArchived?: boolean },
  ): AgentProfile[] {
    const includeArchived = opts?.includeArchived ?? false
    const rows = includeArchived
      ? (this.store
          .sql(
            "SELECT * FROM agent_profiles WHERE workspace_id = ? ORDER BY name",
          )
          .all(workspaceId) as ReadRow[])
      : (this.store
          .sql(
            "SELECT * FROM agent_profiles WHERE workspace_id = ? AND archived_at IS NULL ORDER BY name",
          )
          .all(workspaceId) as ReadRow[])
    return rows.map(mapAgent)
  }
}

export class ChannelsRepo {
  constructor(private readonly store: HephStore) {}

  create(input: {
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
  constructor(private readonly store: HephStore) {}

  create(input: {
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
    return mutate(this.store, (events, event) => {
      const thread = this.get(threadId)
      if (!thread) throw new Error(`Thread ${threadId} not found`)
      if (
        !thread.parentThreadId &&
        this.store.channels.get(thread.channelId)?.kind === "channel" &&
        this.store
          .sql(`SELECT id FROM threads WHERE channel_id = ?
          ORDER BY created_at, rowid LIMIT 1`)
          .get(thread.channelId)?.id === threadId
      )
        throw new Error("Cannot delete the main root thread")

      const rows = this.store
        .sql(`WITH RECURSIVE subtree(id) AS (
        SELECT ? UNION SELECT t.id FROM threads t JOIN subtree s
          ON t.parent_thread_id = s.id
      ) SELECT * FROM threads WHERE id IN subtree`)
        .all(threadId)
        .map(mapThread)
      const ids = rows.map((row) => row.id)
      const candidates = new Set(
        rows.flatMap((row) => (row.worktreeId ? [row.worktreeId] : [])),
      )
      for (const task of this.store
        .sql(`SELECT worktree_id FROM delegated_tasks
        WHERE child_thread_id IN (SELECT value FROM json_each(?))
        AND worktree_id IS NOT NULL`)
        .all(JSON.stringify(ids))) {
        candidates.add(String(task.worktree_id))
      }
      this.store.orchestrator.deleteThreads(ids)
      const worktreeIds = [...candidates].filter((id) =>
        this.store
          .sql(
            `SELECT id FROM worktrees WHERE id = ? AND status = 'active'
          AND NOT EXISTS (SELECT 1 FROM threads WHERE worktree_id = worktrees.id)
          AND NOT EXISTS (SELECT 1 FROM delegated_tasks WHERE worktree_id = worktrees.id)`,
          )
          .get(id),
      )
      for (const row of rows) {
        events.push(
          event("thread.deleted", row.workspaceId, {
            threadId: row.id,
            channelId: row.channelId,
          }),
        )
      }
      return {
        deletedThreadId: threadId,
        deletedChildThreadIds: ids.filter((id) => id !== threadId),
        worktreeIds,
      }
    })
  }

  get(id: string): Thread | undefined {
    const row = this.store.sql("SELECT * FROM threads WHERE id = ?").get(id)
    return row ? mapThread(row as ReadRow) : undefined
  }

  listByChannel(channelId: string): Thread[] {
    return (
      this.store
        .sql("SELECT * FROM threads WHERE channel_id = ? ORDER BY created_at")
        .all(channelId) as ReadRow[]
    ).map(mapThread)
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
    threadId: string
    authorType: Message["authorType"]
    authorLabel: string
    agentProfileId?: string
    body: string
    rootRequestId?: string
    hopCount?: number
    attachments?: Message["attachments"]
    artifactIds?: string[]
  }): Message {
    return this.store.orchestrator.dispatch<Message>({
      type: "message.append",
      ...input,
    }).value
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
          "JOIN channels c ON t.channel_id = c.id " +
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
    tokenUsage?: { inputTokens: number; outputTokens: number }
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

export class DelegatedTasksRepo {
  constructor(private readonly store: HephStore) {}

  create(input: {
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
  }): DelegatedTask {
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
          WHERE child_thread_id = ?
          ORDER BY created_at DESC, rowid DESC
          LIMIT 1`,
      )
      .get(childThreadId)
    return row ? mapDelegatedTask(row as ReadRow) : undefined
  }

  getByClientRequestId(
    parentThreadId: string,
    clientRequestId: string,
  ): DelegatedTask | undefined {
    const row = this.store
      .sql(
        `SELECT * FROM delegated_tasks
          WHERE parent_thread_id = ? AND client_request_id = ?`,
      )
      .get(parentThreadId, clientRequestId)
    return row ? mapDelegatedTask(row as ReadRow) : undefined
  }

  listByParent(parentThreadId: string): DelegatedTask[] {
    return (
      this.store
        .sql(
          `SELECT * FROM delegated_tasks
            WHERE parent_thread_id = ?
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
            WHERE workspace_id = ?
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

  markDelivered(id: string, targetAcpSessionId?: string): ContextHandoff {
    return this.store.orchestrator.dispatch<ContextHandoff>({
      type: "context_handoff.markDelivered",
      id,
      targetAcpSessionId,
    }).value
  }

  listByThreadAgent(
    threadId: string,
    targetAgentProfileId: string,
  ): ContextHandoff[] {
    return (
      this.store
        .sql(
          `SELECT * FROM context_handoffs
            WHERE thread_id = ? AND target_agent_profile_id = ?
            ORDER BY version`,
        )
        .all(threadId, targetAgentProfileId) as ReadRow[]
    ).map(mapContextHandoff)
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

export class HephStore {
  readonly db: DatabaseSync
  readonly events: EventHub
  readonly orchestrator: Orchestrator
  readonly outbox: OutboxRepo
  readonly workspaces: WorkspacesRepo
  readonly agentTemplates: AgentTemplatesRepo
  readonly agents: AgentsRepo
  readonly channels: ChannelsRepo
  readonly threads: ThreadsRepo
  readonly memberSessions: MemberSessionsRepo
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
    this.outbox = new OutboxRepo(this.cache)
    this.workspaces = new WorkspacesRepo(this)
    this.agentTemplates = new AgentTemplatesRepo(this)
    this.agents = new AgentsRepo(this)
    this.channels = new ChannelsRepo(this)
    this.threads = new ThreadsRepo(this)
    this.memberSessions = new MemberSessionsRepo(this)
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

  sql(text: string): StatementSync {
    return this.cache.sql(text)
  }
}
