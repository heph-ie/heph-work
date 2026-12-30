import { randomUUID } from "node:crypto"
import type { DatabaseSync, StatementSync } from "node:sqlite"
import { isDeepStrictEqual } from "node:util"
import {
  AgentCreateSchema,
  AgentPatchSchema,
  type AgentProfile,
  AgentProfileSchema,
  type ArtifactRef,
  ArtifactRefSchema,
  BotCheckInStateSchema,
  BotSuggestionSchema,
  botHomeWorkspaceId,
  type Channel,
  ChannelSchema,
  type ContextHandoff,
  ContextHandoffDeliveryStatusSchema,
  ContextHandoffSchema,
  ContextHandoffStrategySchema,
  ContextUsageSchema,
  type DecisionGate,
  DecisionGateSchema,
  type DelegatedQuestion,
  DelegatedQuestionAnsweredBySchema,
  DelegatedQuestionSchema,
  type DelegatedTask,
  type DelegatedTaskAction,
  DelegatedTaskCompletionWakeSchema,
  DelegatedTaskIsolationSchema,
  DelegatedTaskModeSchema,
  DelegatedTaskSchema,
  DelegatedTaskStatusSchema,
  delegatedTaskToLifecycleState,
  engineLabel,
  GateOptionSchema,
  isAgentAvailable,
  isBotProfile,
  isEngineAgent,
  isProjectAllowedForBot,
  isProjectWorkspace,
  isTerminalDelegatedTaskStatus,
  type MemberSession,
  MemberSessionSchema,
  MemoryEntrySchema,
  MemorySaveInputSchema,
  type Message,
  MessageSchema,
  type OutboxStatus,
  PermissionPolicySchema,
  personaConfigHash,
  reduceDelegatedTask,
  resolveAcpPermission,
  type StoreDomainEvent,
  StoreDomainEventSchema,
  type Thread,
  ThreadOriginSchema,
  type ThreadRuntimeHold,
  ThreadRuntimeHoldSchema,
  ThreadSchema,
  type Turn,
  type TurnEvent,
  TurnEventSchema,
  TurnSchema,
  transitionOutbox,
  type Workspace,
  WorkspaceSchema,
  type Worktree,
  WorktreeSchema,
} from "@heph/protocol"
import { z } from "zod"
import { settleDeletedThreadAttempts } from "./attempts.js"
import { applyDelivery, DeliveryActionSchema } from "./deliveries.js"
import {
  EFFECT_LANES,
  type EffectLane,
  type EffectWorkerPool,
} from "./effect-worker.js"
import { compactSettledEvents } from "./maintenance.js"
import {
  applyMemoryChange,
  createSuggestion,
  expireSuggestions,
  recordCheckIn,
  resolveSuggestion,
} from "./memory-commands.js"
import { assertReplay, fingerprint } from "./request-fingerprint.js"

export function now(): string {
  return new Date().toISOString()
}

export type Row = Record<string, unknown>

/** Coerce an optional TEXT column value into `string | undefined`. */
export function opt(value: unknown): string | undefined {
  return value === null || value === undefined ? undefined : String(value)
}

/** Parse a JSON TEXT column value, treating SQL NULL as `undefined`. */
export function jparse<T>(value: unknown): T | undefined {
  if (value === null || value === undefined) {
    return undefined
  }
  return JSON.parse(String(value)) as T
}

/** Serialize an optional JSON payload for a TEXT column. */
export function jstr(value: unknown): string | null {
  if (value === undefined) {
    return null
  }
  return JSON.stringify(value)
}

export class StatementCache {
  private readonly statements = new Map<string, StatementSync>()

  constructor(private readonly db: DatabaseSync) {}

  sql(text: string): StatementSync {
    let statement = this.statements.get(text)
    if (!statement) {
      statement = this.db.prepare(text)
      this.statements.set(text, statement)
    }
    return statement
  }
}

// ---------------------------------------------------------------------------
// Row mappers: SQLite rows -> @heph/protocol entity snapshots. Values are
// trusted on read because every write path parses through the entity schema.
// ---------------------------------------------------------------------------

export function mapWorkspace(row: Row): Workspace {
  return {
    id: String(row.id),
    name: String(row.name),
    rootPath: String(row.root_path),
    kind: row.kind as Workspace["kind"],
    botAgentId: opt(row.bot_agent_id),
    createdAt: String(row.created_at),
  }
}

function nonemptyDefaults(options: AgentProfile["defaultConfigOptions"]) {
  return options && Object.keys(options).length ? options : undefined
}

export function mapAgent(row: Row): AgentProfile {
  return {
    id: String(row.id),
    kind: row.kind as AgentProfile["kind"],
    pinnedAt: opt(row.pinned_at),
    botConfig: AgentProfileSchema.shape.botConfig.parse(
      jparse(row.bot_config_json),
    ),
    workspaceId:
      opt(row.workspace_id) ?? (row.kind === "engine" ? null : undefined),
    defaultModel: opt(row.default_model),
    defaultConfigOptions: jparse<AgentProfile["defaultConfigOptions"]>(
      row.default_config_options,
    ),
    name: String(row.name),
    providerId: String(row.provider_id),
    description: opt(row.description),
    systemPrompt: opt(row.system_prompt),
    avatar: jparse<AgentProfile["avatar"]>(row.avatar),
    permissionPolicy: row.permission_policy as AgentProfile["permissionPolicy"],
    hostToolsPolicy: opt(
      row.host_tools_policy,
    ) as AgentProfile["hostToolsPolicy"],
    createdAt: String(row.created_at),
    updatedAt: opt(row.updated_at),
    archivedAt: opt(row.archived_at),
  }
}

export function mapChannel(row: Row, memberAgentIds: string[]): Channel {
  // Note: ChannelSchema intentionally carries no `createdAt` snapshot field.
  return {
    origin: jparse<Thread["origin"]>(row.origin_json),
    pinnedAt: opt(row.pinned_at),
    archivedAt: opt(row.archived_at),
    lastReadSeq:
      row.last_read_seq == null ? undefined : Number(row.last_read_seq),
    id: String(row.id),
    workspaceId: String(row.workspace_id),
    kind: row.kind as Channel["kind"],
    name: String(row.name),
    leadAgentId: String(row.lead_agent_id),
    memberAgentIds,
    maxAutoHops: Number(row.max_auto_hops),
  }
}

export function mapThread(row: Row): Thread {
  return {
    origin: jparse<Thread["origin"]>(row.origin_json),
    pinnedAt: opt(row.pinned_at),
    archivedAt: opt(row.archived_at),
    lastReadSeq:
      row.last_read_seq == null ? undefined : Number(row.last_read_seq),
    id: String(row.id),
    channelId: String(row.channel_id),
    workspaceId: String(row.workspace_id),
    title: opt(row.title),
    parentThreadId: opt(row.parent_thread_id),
    forkFromTurnId: opt(row.fork_from_turn_id),
    relationshipToParent: opt(
      row.relationship_to_parent,
    ) as Thread["relationshipToParent"],
    rootThreadId: opt(row.root_thread_id),
    permissionPolicyCeiling: opt(
      row.permission_policy_ceiling,
    ) as Thread["permissionPolicyCeiling"],
    activeAgentProfileId: opt(row.active_agent_profile_id),
    repoPath: opt(row.repo_path),
    worktreeId: opt(row.worktree_id),
    originCwd: opt(row.origin_cwd),
    createdAt: String(row.created_at),
  }
}

export function mapMemberSession(row: Row): MemberSession {
  return {
    id: String(row.id),
    threadId: String(row.thread_id),
    agentProfileId: String(row.agent_profile_id),
    acpSessionId: opt(row.acp_session_id),
    status: row.status as MemberSession["status"],
    lastSeenSequence: Number(row.last_seen_sequence),
    stoppedThroughSequence: Number(row.stopped_through_sequence),
    pendingForkPrefix: opt(row.pending_fork_prefix),
    needsSessionReset: Number(row.needs_session_reset) === 1,
    contextUsage: jparse<MemberSession["contextUsage"]>(row.context_usage),
    appliedPersonaHash: opt(row.applied_persona_hash),
    createdAt: String(row.created_at),
    updatedAt: String(row.updated_at),
  }
}

export function mapMessage(row: Row): Message {
  return {
    id: String(row.id),
    threadId: String(row.thread_id),
    sequence: Number(row.sequence),
    authorType: row.author_type as Message["authorType"],
    authorLabel: String(row.author_label),
    agentProfileId: opt(row.agent_profile_id),
    body: String(row.body),
    rootRequestId: opt(row.root_request_id),
    hopCount: Number(row.hop_count),
    executionConfig: jparse<Message["executionConfig"]>(
      row.execution_config_json,
    ),
    notice: jparse<Message["notice"]>(row.notice_json),
    delegationTargets: jparse<Message["delegationTargets"]>(
      row.delegation_targets_json,
    ),
    attachments: jparse<Message["attachments"]>(row.attachments),
    artifactIds: jparse<Message["artifactIds"]>(row.artifact_ids),
    createdAt: String(row.created_at),
  }
}

export function mapTurn(row: Row): Turn {
  return {
    id: String(row.id),
    threadId: String(row.thread_id),
    memberSessionId: String(row.member_session_id),
    agentProfileId: String(row.agent_profile_id),
    triggerMessageId: opt(row.trigger_message_id),
    triggerSequence: Number(row.trigger_sequence),
    status: row.status as Turn["status"],
    completedReply: opt(row.completed_reply),
    handedOff: Number(row.handed_off) === 1,
    tokenUsage: jparse<Turn["tokenUsage"]>(row.token_usage),
    durationMs:
      row.duration_ms === null || row.duration_ms === undefined
        ? undefined
        : Number(row.duration_ms),
    artifactIds: jparse<Turn["artifactIds"]>(row.artifact_ids),
    createdAt: String(row.created_at),
    completedAt: opt(row.completed_at),
  }
}

export function mapTurnEvent(row: Row): TurnEvent {
  return {
    id: String(row.id),
    turnId: String(row.turn_id),
    parentId: opt(row.parent_id),
    sequence: Number(row.sequence),
    kind: row.kind as TurnEvent["kind"],
    payload: jparse(row.payload),
    createdAt: String(row.created_at),
  }
}

export function mapGate(row: Row): DecisionGate {
  return {
    id: String(row.id),
    workspaceId: String(row.workspace_id),
    threadId: String(row.thread_id),
    turnId: opt(row.turn_id),
    kind: row.kind as DecisionGate["kind"],
    status: row.status as DecisionGate["status"],
    title: String(row.title),
    payload: jparse(row.payload),
    resolution: jparse(row.resolution),
    resolvedBy: opt(row.resolved_by) as DecisionGate["resolvedBy"],
    createdAt: String(row.created_at),
    resolvedAt: opt(row.resolved_at),
  }
}

export function mapWorktree(row: Row): Worktree {
  return {
    id: String(row.id),
    workspaceId: String(row.workspace_id),
    repoPath: String(row.repo_path),
    path: String(row.path),
    branch: String(row.branch),
    baseRef: opt(row.base_ref),
    checkoutIdentity: opt(row.checkout_identity),
    status: row.status as Worktree["status"],
    createdAt: String(row.created_at),
  }
}

export function mapArtifact(row: Row): ArtifactRef {
  return {
    id: String(row.id),
    workspaceId: String(row.workspace_id),
    threadId: String(row.thread_id),
    turnId: opt(row.turn_id),
    kind: String(row.kind),
    label: String(row.label),
    uri: String(row.uri),
    metadata: jparse(row.metadata),
    createdAt: String(row.created_at),
  }
}

export function mapDelegatedTask(row: Row): DelegatedTask {
  return {
    origin: "heph",
    detachedAt: opt(row.detached_at),
    id: String(row.id),
    workspaceId: String(row.workspace_id),
    parentThreadId: String(row.parent_thread_id),
    parentTurnId: opt(row.parent_turn_id),
    childThreadId: String(row.child_thread_id),
    targetWorkspaceId: opt(row.target_workspace_id),
    targetAgentProfileId: String(row.target_agent_profile_id),
    title: String(row.title),
    prompt: String(row.prompt),
    isolation: row.isolation as DelegatedTask["isolation"],
    mode: row.mode as DelegatedTask["mode"],
    status: row.status as DelegatedTask["status"],
    completionWake: row.completion_wake as DelegatedTask["completionWake"],
    permissionPolicy:
      row.permission_policy as DelegatedTask["permissionPolicy"],
    worktreeId: opt(row.worktree_id),
    resultSummary: opt(row.result_summary),
    errorMessage: opt(row.error_message),
    clientRequestId: opt(row.client_request_id),
    handoffVersion: Number(row.handoff_version),
    createdAt: String(row.created_at),
    updatedAt: String(row.updated_at),
    completedAt: opt(row.completed_at),
  }
}

export function mapDelegatedQuestion(row: Row): DelegatedQuestion {
  return {
    id: String(row.id),
    workspaceId: String(row.workspace_id),
    taskId: String(row.task_id),
    parentThreadId: String(row.parent_thread_id),
    childThreadId: String(row.child_thread_id),
    childTurnId: opt(row.child_turn_id),
    question: String(row.question),
    options: jparse<DelegatedQuestion["options"]>(row.options),
    context: jparse(row.context),
    status: row.status as DelegatedQuestion["status"],
    answer: opt(row.answer),
    answeredBy: opt(row.answered_by) as DelegatedQuestion["answeredBy"],
    createdAt: String(row.created_at),
    answeredAt: opt(row.answered_at),
  }
}

export function mapContextHandoff(row: Row): ContextHandoff {
  return {
    id: String(row.id),
    workspaceId: String(row.workspace_id),
    threadId: String(row.thread_id),
    targetAgentProfileId: String(row.target_agent_profile_id),
    targetAcpSessionId: opt(row.target_acp_session_id),
    baseAcpSessionId: opt(row.base_acp_session_id),
    deliveredTurnId: opt(row.delivered_turn_id),
    supersededById: opt(row.superseded_by_id),
    strategy: row.strategy as ContextHandoff["strategy"],
    version: Number(row.version),
    coveredFromSeq: Number(row.covered_from_seq),
    coveredToSeq: Number(row.covered_to_seq),
    omittedMessageIds: jparse<string[]>(row.omitted_message_ids) ?? [],
    renderedText: String(row.rendered_text),
    deliveryStatus: row.delivery_status as ContextHandoff["deliveryStatus"],
    createdAt: String(row.created_at),
  }
}

// ---------------------------------------------------------------------------
// Commands
// ---------------------------------------------------------------------------

export type EffectRequest = {
  lane: EffectLane
  kind: string
  payload: unknown
}

export type OutboxRecord = EffectRequest & { id: string }

/** No handler ran. Keep the effect replayable on the next startup. */
export class EffectUnavailableError extends Error {
  constructor(kind: string) {
    super(`No registered handler for effect "${kind}"`)
  }
}

export type EffectHandler = (effect: OutboxRecord) => Promise<void>

export interface CommitResult<T> {
  value: T
  events: StoreDomainEvent[]
  effectIds: string[]
}

function cmd<const L extends string, S extends z.ZodRawShape>(
  type: L,
  shape: S,
) {
  return z.object({
    type: z.literal(type),
    effects: z
      .array(
        z.object({
          lane: z.enum(EFFECT_LANES),
          kind: z.string().min(1),
          payload: z.unknown().optional(),
        }),
      )
      .optional(),
    ...shape,
  })
}

const AgentStatus = z.enum([
  "idle",
  "running",
  "waiting_gate",
  "stopped",
  "error",
])
const TurnEventKind = z.enum([
  "text_delta",
  "tool_call",
  "tool_result",
  "diff",
  "plan_step",
  "thinking",
  "error",
])

const delegationFields = {
  workspaceId: z.string().min(1),
  parentThreadId: z.string().min(1),
  parentTurnId: z.string().min(1).optional(),
  targetWorkspaceId: DelegatedTaskSchema.shape.targetWorkspaceId,
  targetAgentProfileId: z.string().min(1),
  title: z.string().min(1),
  prompt: z.string(),
  isolation: DelegatedTaskIsolationSchema,
  mode: DelegatedTaskModeSchema,
  status: DelegatedTaskStatusSchema.optional(),
  completionWake: DelegatedTaskCompletionWakeSchema,
  permissionPolicy: PermissionPolicySchema,
  clientRequestId: z.string().min(1).optional(),
  handoffVersion: z.number().int().min(1).optional(),
}

const CommandSchemas = [
  cmd("outbox.recover", {}),
  cmd("outbox.claim", { id: z.string().min(1) }),
  cmd("outbox.settle", {
    id: z.string().min(1),
    claimId: z.string().min(1),
    unavailable: z.boolean().optional(),
    error: z.string().optional(),
  }),
  cmd("workspace.delete", { workspaceId: z.string().min(1) }),
  cmd("thread.delete", { threadId: z.string().min(1) }),
  cmd("workspace.create", {
    botAgentId: z.string().min(1).optional(),
    name: z.string().min(1),
    rootPath: z.string().min(1),
  }),
  cmd("workspace.update", {
    id: z.string().min(1),
    name: z
      .string()
      .min(1)
      .refine((value) => value.trim().length > 0, {
        message: "workspace name must not be empty",
      }),
  }),
  cmd("agent.ensureEngine", {
    workspaceId: AgentCreateSchema.shape.workspaceId,
    canonical: z.boolean().optional(),
    providerId: z.string().trim().min(1).max(256),
    displayName: z.string().trim().min(1).optional(),
    permissionPolicy: AgentCreateSchema.shape.permissionPolicy,
    defaultModel: AgentCreateSchema.shape.defaultModel,
    defaultConfigOptions: AgentCreateSchema.shape.defaultConfigOptions,
    hostToolsPolicy: AgentCreateSchema.shape.hostToolsPolicy,
  }),
  cmd("memory.save", {
    ...MemorySaveInputSchema.shape,
    sourceThreadId: MemoryEntrySchema.shape.sourceThreadId,
    createdBy: MemoryEntrySchema.shape.createdBy,
  }),
  cmd("memory.forget", { id: MemoryEntrySchema.shape.id }),
  cmd("memory.restore", { id: MemoryEntrySchema.shape.id }),
  cmd("memory.delete", { id: MemoryEntrySchema.shape.id }),
  cmd("bot_suggestion.create", {
    agentProfileId: BotSuggestionSchema.shape.agentProfileId,
    targetWorkspaceId: BotSuggestionSchema.shape.targetWorkspaceId,
    sourceThreadId: BotSuggestionSchema.shape.sourceThreadId,
    checkInRunId: BotSuggestionSchema.shape.checkInRunId,
    title: BotSuggestionSchema.shape.title,
    why: BotSuggestionSchema.shape.why,
    ask: BotSuggestionSchema.shape.ask,
  }),
  cmd("bot_suggestion.resolve", {
    id: BotSuggestionSchema.shape.id,
    status: z.enum(["started", "dismissed", "expired"]),
  }),
  cmd("bot_suggestion.expire", {}),
  cmd("bot_check_in.record", {
    agentProfileId: BotCheckInStateSchema.shape.agentProfileId,
    patch: BotCheckInStateSchema.omit({
      agentProfileId: true,
      updatedAt: true,
    }).partial(),
  }),
  cmd("agent.create", AgentCreateSchema.shape),
  cmd("agent.update", {
    id: z.string().min(1),
    pinned: z.boolean().optional(),
    ...AgentPatchSchema.shape,
  }),
  cmd("agent.unarchive", { id: z.string().min(1) }),
  cmd("agent.archive", { id: z.string().min(1) }),
  cmd("agent.remove", { id: z.string().min(1) }),
  cmd("acp.commands_changed", {
    threadId: z.string().min(1),
    agentProfileId: z.string().min(1),
  }),
  cmd("acp.hold_changed", { hold: ThreadRuntimeHoldSchema }),
  cmd("conversation.organize", {
    entity: z.enum(["thread", "channel"]),
    id: z.string().min(1),
    pinned: z.boolean().optional(),
    archived: z.boolean().optional(),
    lastReadSeq: z.number().int().nonnegative().optional(),
    title: z.string().trim().min(1).optional(),
  }),
  cmd("channel.create", {
    origin: ThreadOriginSchema.optional(),
    workspaceId: z.string().min(1),
    kind: z.enum(["dm", "channel"]),
    name: z.string().min(1),
    leadAgentId: z.string().min(1),
    memberAgentIds: z.array(z.string().min(1)).min(1),
    maxAutoHops: z.number().int().min(0).optional(),
  }),
  cmd("channel.rename", {
    channelId: z.string().min(1),
    name: z.string().trim().min(1),
  }),
  cmd("channel.delete", { channelId: z.string().min(1) }),
  cmd("channel.addMember", {
    channelId: z.string().min(1),
    agentId: z.string().min(1),
  }),
  cmd("channel.removeMember", {
    channelId: z.string().min(1),
    agentId: z.string().min(1),
  }),
  cmd("channel.reassignLead", {
    channelId: z.string().min(1),
    leadAgentId: z.string().min(1),
  }),
  cmd("thread.create", {
    preallocatedThreadId: z.uuid().optional(),
    origin: ThreadOriginSchema.optional(),
    channelId: z.string().min(1),
    workspaceId: z.string().min(1),
    title: z.string().optional(),
    parentThreadId: z.string().min(1).optional(),
    forkFromTurnId: z.string().min(1).optional(),
    relationshipToParent: z.enum(["fork", "subagent"]).optional(),
    rootThreadId: z.string().min(1).optional(),
    permissionPolicyCeiling: PermissionPolicySchema.optional(),
    activeAgentProfileId: z.string().min(1).optional(),
    repoPath: z.string().min(1).optional(),
    worktreeId: z.string().min(1).optional(),
    originCwd: z.string().min(1).optional(),
  }),
  cmd("thread.createFork", {
    threadId: z.string().min(1),
    forkFromTurnId: z.string().min(1),
    title: z.string().optional(),
    repoPath: z.string().min(1).optional(),
    worktreeId: z.string().min(1).optional(),
  }),
  cmd("thread.detachSubagent", { threadId: z.string().min(1) }),
  cmd("thread.setActiveAgent", {
    threadId: z.string().min(1),
    agentProfileId: z.string().min(1),
  }),
  cmd("thread.reparentFromWorktree", {
    worktreeId: z.string().min(1),
    workspaceId: z.string().min(1),
  }),
  cmd("thread.bindWorktree", {
    threadId: z.string().min(1),
    worktreeId: z.string().min(1),
  }),
  cmd("member_session.upsert", {
    threadId: z.string().min(1),
    agentProfileId: z.string().min(1),
    acpSessionId: z.string().min(1).optional(),
    status: AgentStatus.optional(),
    lastSeenSequence: z.number().int().min(0).optional(),
    stoppedThroughSequence: z.number().int().min(0).optional(),
    pendingForkPrefix: z.string().optional(),
  }),
  cmd("member_session.update_context_usage", {
    memberSessionId: z.string().min(1),
    contextUsage: ContextUsageSchema,
  }),
  cmd("member_session.remove", { id: z.string().min(1) }),
  cmd("member_session.markPendingForkPrefix", {
    threadId: z.string().min(1),
    agentProfileId: z.string().min(1),
    prefix: z.string(),
  }),
  cmd("member_session.advanceStoppedThrough", {
    threadId: z.string().min(1),
    sequence: z.number().int().min(0),
  }),
  cmd("member_session.clearAppliedPersona", {
    id: z.string().min(1),
    resetFulfilled: z.boolean(),
  }),
  cmd("member_session.markPersonaApplied", {
    threadId: z.string().min(1),
    agentProfileId: z.string().min(1),
    personaHash: z.string().min(1),
  }),
  cmd("delivery.apply", {
    threadId: z.string().min(1),
    action: DeliveryActionSchema,
  }),
  cmd("message.append", {
    executionAttemptId: z.uuid().optional(),
    ...MessageSchema.omit({ id: true, sequence: true, createdAt: true }).shape,
    hopCount: MessageSchema.shape.hopCount.optional(),
  }),
  cmd("turn.start", {
    threadId: z.string().min(1),
    memberSessionId: z.string().min(1),
    agentProfileId: z.string().min(1).optional(),
    triggerMessageId: z.string().min(1).optional(),
    triggerSequence: z.number().int().min(0).optional(),
  }),
  cmd("turn.complete", {
    turnId: z.string().min(1),
    completedReply: z.string().optional(),
    lastSeenSequence: z.number().int().min(0).optional(),
    clearPendingForkPrefix: z.string().optional(),
    tokenUsage: TurnSchema.shape.tokenUsage,
    durationMs: z.number().int().min(0).optional(),
    artifactIds: z.array(z.string().min(1)).optional(),
  }),
  cmd("turn.fail", {
    turnId: z.string().min(1),
    message: z.string().optional(),
  }),
  cmd("turn.cancel", { turnId: z.string().min(1) }),
  cmd("turn.claimHandoff", { turnId: z.string().min(1) }),
  cmd("turn_event.append", {
    turnId: z.string().min(1),
    parentId: z.string().min(1).optional(),
    kind: TurnEventKind,
    payload: z.unknown().optional(),
  }),
  cmd("gate.raise", {
    workspaceId: z.string().min(1),
    threadId: z.string().min(1),
    turnId: z.string().min(1).optional(),
    kind: z.enum(["permission", "question"]),
    title: z.string().min(1),
    payload: z.unknown().optional(),
  }),
  cmd("gate.resolve", {
    gateId: z.string().min(1),
    resolution: z.unknown(),
    actor: z.string(),
  }),
  cmd("gate.cancel", { gateId: z.string().min(1) }),
  cmd("worktree.create", {
    workspaceId: z.string().min(1),
    repoPath: z.string().min(1),
    path: z.string().min(1),
    branch: z.string().min(1),
    baseRef: z.string().min(1).optional(),
    checkoutIdentity: z.string().min(1).optional(),
  }),
  cmd("worktree.remove", {
    worktreeId: z.string().min(1),
    force: z.boolean().optional(),
    orphanOnly: z.boolean().optional(),
    expectedThreadIds: z.array(z.string().min(1)).optional(),
  }),
  cmd("worktree.retain", { worktreeId: z.string().min(1) }),
  cmd("artifact.attach", {
    workspaceId: z.string().min(1),
    threadId: z.string().min(1),
    turnId: z.string().min(1).optional(),
    kind: z.string().min(1),
    label: z.string().min(1),
    uri: z.string().min(1),
    metadata: z.unknown().optional(),
  }),
  cmd("delegated_task.reserve", {
    originalRequest: z.record(z.string(), z.unknown()).optional(),
    ...delegationFields,
    repoPath: z.string().min(1),
  }),
  cmd("delegated_task.create", {
    ...delegationFields,
    childThreadId: z.string().min(1),
    worktreeId: z.string().min(1).optional(),
  }),
  cmd("delegated_task.update", {
    taskId: z.string().min(1),
    status: DelegatedTaskStatusSchema.optional(),
    completionWake: DelegatedTaskCompletionWakeSchema.optional(),
    worktreeId: z.string().min(1).nullable().optional(),
    resultSummary: z.string().optional(),
    errorMessage: z.string().optional(),
    handoffVersion: z.number().int().min(1).optional(),
    completedAt: z.string().optional(),
  }),
  cmd("delegated_question.raise", {
    workspaceId: z.string().min(1),
    taskId: z.string().min(1),
    parentThreadId: z.string().min(1),
    childThreadId: z.string().min(1),
    childTurnId: z.string().min(1).optional(),
    question: z.string().min(1),
    options: z.array(GateOptionSchema).optional(),
    context: z.unknown().optional(),
  }),
  cmd("delegated_question.answer", {
    questionId: z.string().min(1),
    answer: z
      .string()
      .min(1)
      .refine((value) => value.trim().length > 0, {
        message: "answer must not be empty",
      }),
    answeredBy: DelegatedQuestionAnsweredBySchema,
  }),
  cmd("delegated_question.cancel", {
    questionId: z.string().min(1),
  }),
  cmd("context_handoff.record", {
    workspaceId: z.string().min(1),
    threadId: z.string().min(1),
    targetAgentProfileId: z.string().min(1),
    targetAcpSessionId: z.string().min(1).optional(),
    baseAcpSessionId: ContextHandoffSchema.shape.baseAcpSessionId,
    strategy: ContextHandoffStrategySchema,
    version: z.number().int().min(1).optional(),
    coveredFromSeq: z.number().int().min(0),
    coveredToSeq: z.number().int().min(0),
    omittedMessageIds: z.array(z.string().min(1)).optional(),
    renderedText: z.string(),
    deliveryStatus: ContextHandoffDeliveryStatusSchema.optional(),
  }),
  cmd("context_handoff.markDelivered", {
    id: z.string().min(1),
    targetAcpSessionId: ContextHandoffSchema.shape.targetAcpSessionId,
    deliveredTurnId: ContextHandoffSchema.shape.deliveredTurnId,
  }),
] as const

export const StoreCommandSchema = z.discriminatedUnion("type", CommandSchemas)

export type StoreCommand = z.infer<typeof StoreCommandSchema>

function taskLifecycle(
  current: DelegatedTask,
  command: Extract<StoreCommand, { type: "delegated_task.update" }>,
  timestamp: string,
) {
  let state = delegatedTaskToLifecycleState(current)
  function apply(action: DelegatedTaskAction) {
    const next = reduceDelegatedTask(state, action)
    if (next.kind !== "accepted")
      throw new Error(`cannot update ${state.status} task: ${next.reason}`)
    state = next.state
  }
  // Only a newer handoff can reopen a completed or failed task.
  // A single update can also report progress for that new handoff.
  const version = command.handoffVersion ?? current.handoffVersion
  if (version < current.handoffVersion) throw new Error("stale handoff version")
  if (version > current.handoffVersion)
    apply({ type: "follow_up", nextHandoffVersion: version })
  const status = command.status
  if (status && status !== state.status) {
    const now = command.completedAt ?? timestamp
    switch (status) {
      case "queued":
        throw new Error("cannot requeue task")
      case "starting":
        apply({ type: "start" })
        break
      case "running":
        apply({ type: "run" })
        break
      case "waiting_question":
        apply({ type: "wait_question" })
        break
      case "completed":
        apply({ type: "complete", now })
        break
      case "failed":
        apply({ type: "fail", now })
        break
      case "cancelled":
        apply({ type: "cancel", now })
        break
    }
  }
  return state
}

export class EventHub {
  private readonly listeners = new Set<(event: StoreDomainEvent) => void>()

  subscribe(listener: (event: StoreDomainEvent) => void): () => void {
    this.listeners.add(listener)
    return () => {
      this.listeners.delete(listener)
    }
  }

  private readonly queue: StoreDomainEvent[] = []

  emitBatch(events: StoreDomainEvent[]): void {
    // A listener may synchronously commit another batch. Append it behind
    // every event of this commit, including those not yet delivered.
    const draining = this.queue.length > 0
    for (const event of events) this.queue.push(event)
    if (draining) return
    try {
      for (const event of this.queue) this.emit(event)
    } finally {
      this.queue.length = 0
    }
  }

  private emit(event: StoreDomainEvent): void {
    for (const listener of [...this.listeners]) {
      // One throwing subscriber must not abort delivery to the rest, nor the
      // post-commit effect drain that follows these emissions.
      try {
        listener(event)
      } catch {
        // subscriber errors are isolated; daemon-level logging comes later
      }
    }
  }
}

interface PendingTurnStream {
  peek():
    | { parentId?: string; kind: TurnEvent["kind"]; payload: unknown }
    | undefined
  clear(): void
}

type ApplyOutcome = {
  value: unknown
  events: StoreDomainEvent[]
  effects: OutboxRecord[]
}

// A fork without its own checkpoint shares the parent's checkout by path.
const worktreeThreads = `SELECT id FROM threads WHERE worktree_id=?1 OR
  (worktree_id IS NULL AND repo_path=(SELECT path FROM worktrees WHERE id=?1))`

/**
 * Validates commands and commits entity state + outbox rows in one
 * synchronous SQLite transaction. Event listeners and effect workers only
 * ever observe state strictly after the commit, never inside it.
 */
export class Orchestrator {
  private readonly db: DatabaseSync
  private readonly cache: StatementCache
  private readonly hub: EventHub
  private readonly pool?: EffectWorkerPool
  private readonly effectHandler?: EffectHandler
  private pending: ApplyOutcome[] | undefined
  private readonly streams = new Map<string, PendingTurnStream>()
  private readonly stagedStreams = new Set<PendingTurnStream>()

  registerTurnStream(turnId: string, stream: PendingTurnStream) {
    this.streams.set(turnId, stream)
    return () => this.streams.delete(turnId)
  }

  // Gates and plugin tool events can bypass the ACP event callback. Stage
  // preceding text in their transaction, consuming it only after commit.
  private stageStream(turnId: string) {
    const stream = this.streams.get(turnId)
    if (!stream || this.stagedStreams.has(stream)) return
    const event = stream.peek()
    if (!event) return
    this.stagedStreams.add(stream)
    const { kind, parentId, payload } = event
    this.dispatch({
      type: "turn_event.append",
      turnId,
      kind,
      parentId,
      payload,
    })
  }

  constructor(
    db: DatabaseSync,
    hub: EventHub,
    options: {
      workerPool?: EffectWorkerPool
      effectHandler?: EffectHandler
    } = {},
  ) {
    this.db = db
    // Holds are local to this daemon. A TEMP projection shares the event's
    // transaction and snapshot fence without surviving a process restart.
    db.exec(`CREATE TEMP TABLE IF NOT EXISTS runtime_holds (
      id TEXT PRIMARY KEY, thread_id TEXT NOT NULL, payload TEXT NOT NULL
    )`)
    this.cache = new StatementCache(db)
    this.hub = hub
    this.pool = options.workerPool
    this.effectHandler = options.effectHandler
  }

  get inTransaction(): boolean {
    return this.pending !== undefined
  }

  sql(text: string): StatementSync {
    return this.cache.sql(text)
  }

  listActiveHolds(workspaceId?: string): ThreadRuntimeHold[] {
    return this.sql(`SELECT h.payload FROM runtime_holds h
      JOIN threads t ON h.thread_id = t.id
      WHERE (?1 IS NULL OR t.workspace_id = ?1) ORDER BY h.rowid`)
      .all(workspaceId ?? null)
      .map((row) => JSON.parse(String(row.payload)) as ThreadRuntimeHold)
  }

  /** Pure SQLite reads, shared by removal preview and the committing command. */
  inspectWorktreeRemoval(worktreeId: string) {
    const bound = worktreeThreads
    const ids = (query: string) =>
      this.sql(query)
        .all(worktreeId)
        .map((row) => String(row.id))
    const activeTurnIds =
      ids(`SELECT id FROM turns WHERE thread_id IN (${bound})
      AND status IN ('queued','running','waiting_gate')`)
    const pendingGateIds = ids(`SELECT id FROM decision_gates
      WHERE thread_id IN (${bound}) AND status='pending'`)
    const queuedDeliveryIds = ids(`SELECT id FROM message_deliveries
      WHERE thread_id IN (${bound}) AND status IN ('queued','paused','claimed')`)
    const activeHoldIds = ids(`SELECT id FROM runtime_holds
      WHERE thread_id IN (${bound})`)
    const activeTaskIds = ids(`SELECT id FROM delegated_tasks
      WHERE status NOT IN ('completed','failed','cancelled') AND detached_at IS NULL
      AND (worktree_id=?1 OR parent_thread_id IN (${bound})
        OR child_thread_id IN (${bound}))`)
    const blockers = [
      ...(activeTurnIds.length ? ["turns"] : []),
      ...(activeTaskIds.length ? ["tasks"] : []),
      ...(pendingGateIds.length ? ["gates"] : []),
      ...(queuedDeliveryIds.length ? ["deliveries"] : []),
      ...(activeHoldIds.length ? ["holds"] : []),
    ]
    return {
      threadIds: ids(bound).sort(),
      activeTurnIds,
      pendingGateIds,
      queuedDeliveryIds,
      activeHoldIds,
      activeTaskIds,
      blockers,
    }
  }

  assertWorktreeRemovable(
    worktreeId: string,
    {
      force,
      orphanOnly,
      expectedThreadIds,
    }: {
      force?: boolean
      orphanOnly?: boolean
      expectedThreadIds?: string[]
    } = {},
  ) {
    const impact = this.inspectWorktreeRemoval(worktreeId)
    if (
      expectedThreadIds &&
      JSON.stringify(impact.threadIds) !==
        JSON.stringify(expectedThreadIds.toSorted())
    )
      throw new Error("Worktree bindings changed. Review again.")
    if (
      orphanOnly &&
      (impact.threadIds.length ||
        this.sql(
          "SELECT 1 FROM delegated_tasks WHERE worktree_id=? LIMIT 1",
        ).get(worktreeId))
    )
      throw new Error("Worktree no longer orphaned")
    if (!force && impact.blockers.length) {
      const reason: Record<string, string> = {
        turns: "active turn",
        tasks: "active delegated task",
        gates: "pending gate",
        deliveries: "pending delivery",
        holds: "active ACP hold",
      }
      throw new Error(
        `cannot remove worktree ${worktreeId}: ${impact.blockers.map((key) => reason[key]).join(", ")}`,
      )
    }
  }

  private readonly deletingThreads = new Set<string>()

  assertThreadAcceptingWork(threadId: string) {
    if (this.pool && this.pool.state !== "accepting")
      throw new Error("Store shutting down")
    if (this.deletingThreads.has(threadId))
      throw new Error("Thread deletion in progress")
  }

  hasLiveThreadWork(ids: string[]): boolean {
    return !!this.sql(`WITH selected AS (SELECT value FROM json_each(?))
      SELECT 1 FROM delegated_tasks
        WHERE status IN ('queued','starting','running','waiting_question')
          AND (child_thread_id IN selected OR parent_thread_id IN selected)
      UNION ALL SELECT 1 FROM turns WHERE thread_id IN selected
        AND status IN ('queued','running','waiting_gate')
      UNION ALL SELECT 1 FROM decision_gates
        WHERE thread_id IN selected AND status='pending'
      UNION ALL SELECT 1 FROM delegated_questions WHERE status='pending'
        AND (child_thread_id IN selected OR parent_thread_id IN selected)
      UNION ALL SELECT 1 FROM runtime_holds WHERE thread_id IN selected
      LIMIT 1`).get(JSON.stringify(ids))
  }

  threadDeletionPlan(threadId: string) {
    const thread = this.mustThread(threadId)
    if (
      !thread.parentThreadId &&
      this.mustChannel(thread.channelId).kind === "channel" &&
      this.sql(`SELECT id FROM threads WHERE channel_id = ?
            ORDER BY created_at, rowid LIMIT 1`).get(thread.channelId)?.id ===
        threadId
    )
      throw new Error("Cannot delete the main root thread")

    const rows = this.sql(`WITH RECURSIVE subtree(id) AS (
            SELECT ? UNION SELECT t.id FROM threads t JOIN subtree s
              ON t.parent_thread_id = s.id
          ) SELECT * FROM threads WHERE id IN subtree`)
      .all(threadId)
      .map(mapThread)
    const ids = rows.map((row) => row.id)
    const candidates = new Set(
      rows.flatMap((row) => (row.worktreeId ? [row.worktreeId] : [])),
    )
    for (const task of this.sql(`SELECT worktree_id FROM delegated_tasks
          WHERE child_thread_id IN (SELECT value FROM json_each(?))
            AND worktree_id IS NOT NULL`).all(JSON.stringify(ids))) {
      candidates.add(String(task.worktree_id))
    }
    return { rows, ids, candidates }
  }

  /** Fence new work while the daemon quiesces processes outside SQLite.
   * Remember blockers that Stop and the cascade would otherwise erase. */
  beginThreadDeletion(threadId: string) {
    const { ids, candidates } = this.threadDeletionPlan(threadId)
    for (const id of ids) this.assertThreadAcceptingWork(id)
    const eligible = new Set(
      [...candidates].filter(
        (id) => this.inspectWorktreeRemoval(id).blockers.length === 0,
      ),
    )
    for (const id of ids) this.deletingThreads.add(id)
    return {
      ids,
      eligible,
      release: () => {
        for (const id of ids) this.deletingThreads.delete(id)
      },
    }
  }

  private deleteThreads(ids: string[]) {
    settleDeletedThreadAttempts(this, ids, mapTurn)
    // Fork threads reference turns, which in turn reference threads.
    this.db.exec("PRAGMA defer_foreign_keys = ON")
    const selected = "(SELECT value FROM json_each(:ids))"
    const tasks = `parent_thread_id IN ${selected} OR child_thread_id IN ${selected}`
    const thread = `thread_id IN ${selected}`
    for (const statement of [
      `DELETE FROM delegated_questions WHERE task_id IN
       (SELECT id FROM delegated_tasks WHERE ${tasks})`,
      `DELETE FROM delegated_tasks WHERE ${tasks}`,
      `DELETE FROM context_handoffs WHERE ${thread}`,
      `DELETE FROM runtime_holds WHERE ${thread}`,
      `DELETE FROM artifacts WHERE ${thread}`,
      `DELETE FROM decision_gates WHERE ${thread}`,
      `DELETE FROM turn_events WHERE turn_id IN
       (SELECT id FROM turns WHERE ${thread})`,
      `DELETE FROM turns WHERE ${thread}`,
      `DELETE FROM messages WHERE ${thread}`,
      `DELETE FROM member_sessions WHERE ${thread}`,
      `DELETE FROM threads WHERE id IN ${selected}`,
    ])
      this.sql(statement).run({ ":ids": JSON.stringify(ids) })
  }

  /** Group synchronous dispatches and publish only after the outer commit. */
  transaction<T>(run: () => T extends PromiseLike<unknown> ? never : T): T {
    const pending: ApplyOutcome[] = []
    this.db.exec("BEGIN IMMEDIATE")
    this.pending = pending
    let result: T
    try {
      result = run()
      this.db.exec("COMMIT")
      for (const stream of this.stagedStreams) stream.clear()
    } catch (error) {
      if (this.db.isTransaction) this.db.exec("ROLLBACK")
      throw error
    } finally {
      this.pending = undefined
      this.stagedStreams.clear()
    }
    this.hub.emitBatch(pending.flatMap((outcome) => outcome.events))
    for (const outcome of pending) {
      for (const effect of outcome.effects) this.dispatchEffect(effect)
    }
    return result
  }

  dispatch<T>(cmd: StoreCommand): CommitResult<T> {
    if (!this.pending) return this.transaction(() => this.dispatch<T>(cmd))
    if (
      (cmd.type === "turn_event.append" ||
        cmd.type === "gate.raise" ||
        cmd.type === "turn.complete" ||
        cmd.type === "turn.fail" ||
        cmd.type === "turn.cancel") &&
      cmd.turnId
    )
      this.stageStream(cmd.turnId)
    const outcome = this.apply(StoreCommandSchema.parse(cmd))
    for (const effect of outcome.effects) {
      this.sql(
        `INSERT INTO outbox_effects
             (id, lane, kind, payload, status, attempts, created_at)
           VALUES (?, ?, ?, ?, 'pending', 0, ?)`,
      ).run(effect.id, effect.lane, effect.kind, jstr(effect.payload), now())
    }
    this.pending.push(outcome)
    return {
      value: outcome.value as T,
      events: outcome.events,
      effectIds: outcome.effects.map((effect) => effect.id),
    }
  }

  replayPending(effects: OutboxRecord[]): void {
    for (const effect of effects) this.dispatchEffect(effect)
  }

  private dispatchEffect(effect: OutboxRecord): void {
    const pool = this.pool
    const handler = this.effectHandler
    if (pool?.state !== "accepting" || !handler) return

    // Claim only when a lane slot opens. Queued work stays pending on timeout.
    const { id } = effect
    void pool
      .enqueue(effect.lane, async () => {
        if (!this.db.isOpen) return
        const { value: claimId } = this.dispatch<string | undefined>({
          type: "outbox.claim",
          id,
        })
        if (!claimId) return
        let error: string | undefined
        let unavailable = false
        try {
          await handler(effect)
        } catch (cause) {
          unavailable = cause instanceof EffectUnavailableError
          error = cause instanceof Error ? cause.message : String(cause)
        }
        if (pool.state !== "closed" && this.db.isOpen) {
          this.dispatch({
            type: "outbox.settle",
            id,
            claimId,
            error,
            unavailable,
          })
        }
      })
      .catch((error) => {
        if (pool.state !== "closed")
          console.error("Outbox worker failed", id, error)
      })
  }

  // -------------------------------------------------------------------------
  // Command application. Each branch validates against current SQLite state,
  // parses the resulting entity snapshot through @heph/protocol, writes rows,
  // and records post-commit events. No external I/O ever runs here.
  // -------------------------------------------------------------------------

  private apply(command: StoreCommand): ApplyOutcome {
    switch (command.type) {
      case "outbox.recover": {
        const next = transitionOutbox("dispatched", { type: "recover_stale" })
        if (next.kind !== "accepted") throw new Error(next.reason)
        const { changes } = this.sql(`UPDATE outbox_effects
          SET status = ?, dispatched_at = NULL, claim_id = NULL
          WHERE status = 'dispatched'`).run(next.state)
        return { value: Number(changes), events: [], effects: [] }
      }
      case "outbox.claim": {
        const next = transitionOutbox("pending", { type: "dispatch" })
        if (next.kind !== "accepted") throw new Error(next.reason)
        const claimId = randomUUID()
        const { changes } = this.sql(`UPDATE outbox_effects
          SET status = ?, dispatched_at = ?, claim_id = ?
          WHERE id = ? AND status = 'pending'`).run(
          next.state,
          now(),
          claimId,
          command.id,
        )
        return {
          value: changes === 1 ? claimId : undefined,
          events: [],
          effects: [],
        }
      }
      case "outbox.settle": {
        const { id, claimId, error } = command
        const row = this.sql(
          "SELECT status FROM outbox_effects WHERE id = ? AND claim_id = ?",
        ).get(id, claimId)
        if (!row) return { value: false, events: [], effects: [] }
        const failed = !command.unavailable && error !== undefined
        const next = transitionOutbox(row.status as OutboxStatus, {
          type: command.unavailable
            ? "unavailable"
            : failed
              ? "fail"
              : "succeed",
        })
        if (next.kind === "rejected") throw new Error(next.reason)
        if (next.kind === "ignored")
          return { value: false, events: [], effects: [] }
        const { changes } = this.sql(`UPDATE outbox_effects
          SET status = ?, attempts = attempts + ?, last_error = ?, settled_at = ?,
              claim_id = CASE WHEN ? THEN NULL ELSE claim_id END,
              dispatched_at = CASE WHEN ? THEN NULL ELSE dispatched_at END
          WHERE id = ? AND claim_id = ? AND status = 'dispatched'`).run(
          next.state,
          Number(failed),
          error ?? null,
          next.state === "pending" ? null : now(),
          Number(next.state === "pending"),
          Number(next.state === "pending"),
          id,
          claimId,
        )
        return { value: changes === 1, events: [], effects: [] }
      }
      case "workspace.delete": {
        const { workspaceId } = command
        this.mustWorkspace(workspaceId)
        // Scoped Bots may own a Home outside their original project.
        for (const home of this.sql(`SELECT w.id FROM workspaces w
          JOIN agent_profiles a ON a.id = w.bot_agent_id
          WHERE a.workspace_id = ?`).all(workspaceId))
          this.dispatch({
            type: "workspace.delete",
            workspaceId: String(home.id),
          })
        const rows = this.sql(
          "SELECT id FROM threads WHERE workspace_id = ?",
        ).all(workspaceId)
        this.deleteThreads(rows.map((row) => String(row.id)))
        this.sql(`DELETE FROM channel_members WHERE channel_id IN
          (SELECT id FROM channels WHERE workspace_id = ?)`).run(workspaceId)
        for (const table of [
          "automations",
          "channels",
          "worktrees",
          "agent_profiles",
        ]) {
          this.sql(`DELETE FROM ${table} WHERE workspace_id = ?`).run(
            workspaceId,
          )
        }
        this.sql("DELETE FROM workspaces WHERE id = ?").run(workspaceId)
        return {
          value: { deletedWorkspaceId: workspaceId },
          events: [
            this.event("workspace.deleted", workspaceId, { workspaceId }),
          ],
          effects: this.effectsOf(command),
        }
      }
      case "thread.delete": {
        const { threadId } = command
        const { rows, ids, candidates } = this.threadDeletionPlan(threadId)
        this.deleteThreads(ids)
        const worktreeIds = [...candidates].filter((id) =>
          this.sql(
            `SELECT id FROM worktrees WHERE id = ?1 AND status = 'active'
               AND NOT EXISTS (${worktreeThreads})
               AND NOT EXISTS (SELECT 1 FROM delegated_tasks WHERE worktree_id = worktrees.id)`,
          ).get(id),
        )
        return {
          value: {
            deletedThreadId: threadId,
            deletedChildThreadIds: ids.filter((id) => id !== threadId),
            worktreeIds,
          },
          events: rows.map((row) =>
            this.event("thread.deleted", row.workspaceId, {
              threadId: row.id,
              channelId: row.channelId,
            }),
          ),
          effects: this.effectsOf(command),
        }
      }
      case "workspace.create": {
        const { botAgentId } = command
        const workspace = WorkspaceSchema.parse({
          id: botAgentId ? botHomeWorkspaceId(botAgentId) : randomUUID(),
          kind: botAgentId ? "bot_home" : "project",
          botAgentId,
          name: command.name,
          rootPath: command.rootPath,
          createdAt: now(),
        })
        this.insert("workspaces", {
          id: workspace.id,
          name: workspace.name,
          root_path: workspace.rootPath,
          kind: workspace.kind,
          bot_agent_id: workspace.botAgentId ?? null,
          created_at: workspace.createdAt,
        })
        return {
          value: workspace,
          events: [
            this.event("workspace.created", workspace.id, { workspace }),
          ],
          effects: this.effectsOf(command),
        }
      }
      case "workspace.update": {
        const current = this.mustWorkspace(command.id)
        const workspace = WorkspaceSchema.parse({
          ...current,
          name: command.name,
        })
        this.sql("UPDATE workspaces SET name = ? WHERE id = ?").run(
          workspace.name,
          workspace.id,
        )
        return {
          value: workspace,
          events: [
            this.event("workspace.updated", workspace.id, { workspace }),
          ],
          effects: this.effectsOf(command),
        }
      }
      case "agent.ensureEngine": {
        const workspaceId = command.canonical
          ? null
          : (command.workspaceId ?? null)
        if (workspaceId) this.mustWorkspace(workspaceId)
        const { providerId, hostToolsPolicy } = command
        const policy =
          command.permissionPolicy ?? (workspaceId ? "readonly" : "ask")
        // A narrower assignment must never change a live sibling's policy.
        const provider = Buffer.from(providerId).toString("base64url")
        const id = workspaceId
          ? `engine-${workspaceId}-${provider}.${policy}`
          : `engine:${providerId}`
        const row = this.sql("SELECT * FROM agent_profiles WHERE id = ?").get(
          id,
        )
        const current = row && mapAgent(row)
        const name = engineLabel({ id: providerId, label: command.displayName })
        const model = command.defaultModel ?? undefined
        const options = nonemptyDefaults(command.defaultConfigOptions)
        if (
          current &&
          current.name === name &&
          current.permissionPolicy === policy &&
          current.hostToolsPolicy === hostToolsPolicy &&
          current.defaultModel === model &&
          isDeepStrictEqual(current.defaultConfigOptions, options)
        )
          return { value: current, events: [], effects: [] }

        const timestamp = now()
        if (current) {
          this.sql(`UPDATE agent_profiles SET name = ?, permission_policy = ?,
            host_tools_policy = ?, default_model = ?, default_config_options = ?, updated_at = ?
            WHERE id = ?`).run(
            name,
            policy,
            hostToolsPolicy ?? null,
            model ?? null,
            jstr(options),
            timestamp,
            id,
          )
          this.sql(
            "UPDATE member_sessions SET needs_session_reset = 1 WHERE agent_profile_id = ?",
          ).run(id)
        } else {
          this.insert("agent_profiles", {
            id,
            kind: "engine",
            workspace_id: workspaceId,
            name,
            provider_id: providerId,
            permission_policy: policy,
            host_tools_policy: hostToolsPolicy ?? null,
            default_model: model ?? null,
            default_config_options: jstr(options),
            created_at: timestamp,
            updated_at: timestamp,
          })
        }
        const agentProfile = this.mustAgent(id)
        return {
          value: agentProfile,
          events: [
            this.event(
              current ? "agent_profile.updated" : "agent_profile.added",
              workspaceId ?? "*",
              { agentProfile },
            ),
          ],
          effects: this.effectsOf(command),
        }
      }
      case "memory.save":
      case "memory.forget":
      case "memory.restore":
      case "memory.delete": {
        if (command.type === "memory.save") {
          const { scope, agentProfileId, workspaceId } = command
          if (scope === "bot") {
            if (!agentProfileId || workspaceId)
              throw new Error("Expected a Bot for Bot memory")
            this.mustBot(agentProfileId)
          } else {
            if (!workspaceId || agentProfileId)
              throw new Error("Expected a project for project memory")
            this.validateProject(workspaceId)
          }
        }
        const memoryEntry = applyMemoryChange(this, command)
        const { id, workspaceId, agentProfileId } = memoryEntry
        return {
          value: memoryEntry,
          events: [
            command.type === "memory.delete"
              ? this.event("memory_entry.deleted", workspaceId ?? "*", {
                  id,
                  workspaceId,
                  agentProfileId,
                })
              : this.event("memory_entry.upserted", workspaceId ?? "*", {
                  memoryEntry,
                }),
          ],
          effects: this.effectsOf(command),
        }
      }
      case "bot_suggestion.create":
      case "bot_suggestion.resolve": {
        if (command.type === "bot_suggestion.create") {
          const bot = this.mustBot(command.agentProfileId)
          const id = command.targetWorkspaceId
          this.validateProject(id)
          if (id && !isProjectAllowedForBot(bot, id))
            throw new Error(`Bot does not have access to project ${id}`)
        }
        const botSuggestion =
          command.type === "bot_suggestion.create"
            ? createSuggestion(this, command)
            : resolveSuggestion(this, command)
        return {
          value: botSuggestion,
          events: [
            this.event("bot_suggestion.upserted", "*", { botSuggestion }),
          ],
          effects: this.effectsOf(command),
        }
      }
      case "bot_suggestion.expire": {
        const expired = expireSuggestions(this)
        return {
          value: expired,
          events: expired.map((botSuggestion) =>
            this.event("bot_suggestion.upserted", "*", { botSuggestion }),
          ),
          effects: this.effectsOf(command),
        }
      }
      case "bot_check_in.record": {
        this.mustBot(command.agentProfileId)
        const botCheckIn = recordCheckIn(this, command)
        return {
          value: botCheckIn,
          events: [this.event("bot_check_in.updated", "*", { botCheckIn })],
          effects: this.effectsOf(command),
        }
      }
      case "agent.create": {
        this.validateBotConfig(command.botConfig)
        if (command.workspaceId) this.mustWorkspace(command.workspaceId)
        const timestamp = now()
        const agent = AgentProfileSchema.parse({
          ...command,
          id: randomUUID(),
          defaultModel: command.defaultModel ?? undefined,
          defaultConfigOptions: nonemptyDefaults(command.defaultConfigOptions),
          permissionPolicy: command.permissionPolicy ?? "ask",
          createdAt: timestamp,
          updatedAt: timestamp,
        })
        this.insert("agent_profiles", {
          id: agent.id,
          workspace_id: agent.workspaceId ?? null,
          default_model: agent.defaultModel ?? null,
          default_config_options: jstr(agent.defaultConfigOptions),
          name: agent.name,
          provider_id: agent.providerId,
          description: agent.description ?? null,
          system_prompt: agent.systemPrompt ?? null,
          avatar: jstr(agent.avatar),
          permission_policy: agent.permissionPolicy,
          host_tools_policy: agent.hostToolsPolicy ?? null,
          created_at: agent.createdAt,
          updated_at: agent.updatedAt ?? null,
          archived_at: agent.archivedAt ?? null,
          bot_config_json: jstr(agent.botConfig),
        })
        return {
          value: agent,
          events: [
            this.event("agent_profile.added", agent.workspaceId ?? "*", {
              agentProfile: agent,
            }),
          ],
          effects: this.effectsOf(command),
        }
      }
      case "agent.update": {
        this.validateBotConfig(command.botConfig)
        const current = this.mustAgent(command.id)
        if (isEngineAgent(current))
          throw new Error("Engine identities cannot be edited")
        const updatedAt = now()
        const agent = AgentProfileSchema.parse({
          ...current,
          botConfig: command.botConfig ?? current.botConfig,
          pinnedAt:
            command.pinned === undefined
              ? current.pinnedAt
              : command.pinned
                ? updatedAt
                : undefined,
          defaultModel:
            command.defaultModel === null
              ? undefined
              : (command.defaultModel ?? current.defaultModel),
          defaultConfigOptions:
            command.defaultConfigOptions === undefined
              ? current.defaultConfigOptions
              : nonemptyDefaults(command.defaultConfigOptions),
          ...(command.name !== undefined ? { name: command.name } : {}),
          ...(command.providerId !== undefined
            ? { providerId: command.providerId }
            : {}),
          ...(command.description !== undefined
            ? { description: command.description }
            : {}),
          ...(command.systemPrompt !== undefined
            ? { systemPrompt: command.systemPrompt }
            : {}),
          ...(command.avatar !== undefined ? { avatar: command.avatar } : {}),
          ...(command.permissionPolicy !== undefined
            ? { permissionPolicy: command.permissionPolicy }
            : {}),
          ...(command.hostToolsPolicy !== undefined
            ? { hostToolsPolicy: command.hostToolsPolicy }
            : {}),
          updatedAt,
        })
        this.sql(
          `UPDATE agent_profiles
             SET name = ?, provider_id = ?, description = ?, system_prompt = ?,
                 avatar = ?, permission_policy = ?, pinned_at = ?, bot_config_json = ?,
                 host_tools_policy = ?,default_model=?,default_config_options=?, updated_at = ?
           WHERE id = ?`,
        ).run(
          agent.name,
          agent.providerId,
          agent.description ?? null,
          agent.systemPrompt ?? null,
          jstr(agent.avatar),
          agent.permissionPolicy,
          agent.pinnedAt ?? null,
          jstr(agent.botConfig),
          agent.hostToolsPolicy ?? null,
          agent.defaultModel ?? null,
          jstr(agent.defaultConfigOptions),
          updatedAt,
          agent.id,
        )
        if (agent.name !== current.name) {
          const home = this.sql(
            "SELECT id FROM workspaces WHERE bot_agent_id = ?",
          ).get(agent.id)
          if (home) {
            this.dispatch({
              type: "workspace.update",
              id: String(home.id),
              name: agent.name,
            })
            const dm = this.sql(`SELECT id FROM channels WHERE workspace_id = ?
              AND kind = 'dm' AND lead_agent_id = ? ORDER BY created_at, rowid LIMIT 1`).get(
              home.id,
              agent.id,
            )
            if (dm)
              this.dispatch({
                type: "channel.rename",
                channelId: String(dm.id),
                name: agent.name,
              })
          }
        }
        if (personaConfigHash(agent) !== personaConfigHash(current)) {
          this.sql(
            `UPDATE member_sessions
                SET needs_session_reset = 1
              WHERE agent_profile_id = ?`,
          ).run(agent.id)
        }
        return {
          value: agent,
          events: [
            this.event("agent_profile.updated", agent.workspaceId ?? "*", {
              agentProfile: agent,
            }),
          ],
          effects: this.effectsOf(command),
        }
      }
      case "agent.unarchive": {
        const current = this.mustAgent(command.id)
        if (isEngineAgent(current))
          throw new Error("Engine identities cannot be unarchived")
        if (current.archivedAt === undefined)
          return { value: current, events: [], effects: [] }
        if (
          this.sql(
            `SELECT 1 FROM agent_profiles
             WHERE workspace_id IS ? AND name = ? AND archived_at IS NULL
               AND kind = 'role' LIMIT 1`,
          ).get(current.workspaceId ?? null, current.name)
        )
          throw new Error(`Agent name "${current.name}" is already in use`)
        this.sql(
          "UPDATE agent_profiles SET archived_at=NULL,updated_at=? WHERE id=?",
        ).run(now(), command.id)
        const agentProfile = this.mustAgent(command.id)
        return {
          value: agentProfile,
          events: [
            this.event(
              "agent_profile.updated",
              agentProfile.workspaceId ?? "*",
              { agentProfile },
            ),
          ],
          effects: this.effectsOf(command),
        }
      }
      case "agent.archive": {
        const current = this.mustAgent(command.id)
        if (isEngineAgent(current))
          throw new Error("Engine identities cannot be archived")
        if (current.archivedAt !== undefined) {
          throw new Error(`agent profile ${current.id} is already archived`)
        }
        const leadingChannel = this.sql(
          `SELECT id, name FROM channels
             WHERE lead_agent_id = ? AND kind = 'channel'
             LIMIT 1`,
        ).get(current.id) as Row | undefined
        if (leadingChannel) {
          throw new Error(
            `cannot archive agent ${current.name} while it leads channel "${String(leadingChannel.name)}" — reassign lead first`,
          )
        }
        const affectedChannelIds = this.sql(
          `SELECT DISTINCT cm.channel_id
             FROM channel_members cm
             JOIN channels c ON c.id = cm.channel_id
             WHERE cm.agent_id = ? AND c.kind = 'channel'
             ORDER BY cm.channel_id`,
        )
          .all(current.id)
          .map((row) => String((row as Row).channel_id))
        this.sql(
          `DELETE FROM channel_members
             WHERE agent_id = ?
               AND channel_id IN (SELECT id FROM channels WHERE kind = 'channel')`,
        ).run(current.id)
        const updatedChannels = affectedChannelIds.map((channelId) =>
          this.mustChannel(channelId),
        )
        const timestamp = now()
        const agent = AgentProfileSchema.parse({
          ...current,
          updatedAt: timestamp,
          archivedAt: timestamp,
        })
        this.sql(
          `UPDATE agent_profiles
             SET archived_at = ?, updated_at = ?
           WHERE id = ?`,
        ).run(timestamp, timestamp, current.id)
        const updatedThreads =
          this.sql(`UPDATE threads SET active_agent_profile_id = (
            SELECT a.id FROM channels c JOIN agent_profiles a ON a.id = c.lead_agent_id
            WHERE c.id = threads.channel_id AND a.archived_at IS NULL
          ) WHERE active_agent_profile_id = ?
            AND relationship_to_parent IS NOT 'subagent' RETURNING *`)
            .all(current.id)
            .map(mapThread)
        return {
          value: agent,
          events: [
            this.event("agent_profile.updated", agent.workspaceId ?? "*", {
              agentProfile: agent,
            }),
            ...updatedChannels.map((channel) =>
              this.event("channel.updated", channel.workspaceId, { channel }),
            ),
            ...updatedThreads.map((thread) =>
              this.event("thread.updated", thread.workspaceId, { thread }),
            ),
          ],
          effects: this.effectsOf(command),
        }
      }
      case "agent.remove": {
        const agent = this.mustAgent(command.id)
        if (isEngineAgent(agent))
          throw new Error("Engine identities cannot be edited")
        // Remove the managed conversation first. A project reference below
        // rolls this entire operation (including staged events) back.
        const home = this.sql(
          "SELECT id FROM workspaces WHERE bot_agent_id = ?",
        ).get(agent.id)
        if (home)
          this.dispatch({
            type: "workspace.delete",
            workspaceId: String(home.id),
          })
        const refs = [
          ["messages", "agent_profile_id"],
          ["turns", "agent_profile_id"],
          ["member_sessions", "agent_profile_id"],
          ["automations", "agent_profile_id"],
          ["channels", "lead_agent_id"],
          ["channel_members", "agent_id"],
          ["threads", "active_agent_profile_id"],
          ["delegated_tasks", "target_agent_profile_id"],
          ["context_handoffs", "target_agent_profile_id"],
        ]
          .filter(([table, column]) =>
            this.sql(`SELECT 1 FROM ${table} WHERE ${column} = ? LIMIT 1`).get(
              agent.id,
            ),
          )
          .map(([table]) => table)
        if (refs.length > 0) {
          throw new Error(
            `cannot remove agent ${agent.name} because it is referenced by ${refs.join(", ")} — use archive instead`,
          )
        }
        this.sql(
          "UPDATE work_todos SET assignee_kind = 'unassigned', updated_at = ? WHERE agent_profile_id = ?",
        ).run(new Date().toISOString(), agent.id)
        this.sql("DELETE FROM agent_profiles WHERE id = ?").run(agent.id)
        return {
          value: agent,
          events: [
            this.event("agent_profile.removed", agent.workspaceId ?? "*", {
              agentProfile: agent,
            }),
          ],
          effects: this.effectsOf(command),
        }
      }
      case "acp.commands_changed": {
        const { threadId, agentProfileId } = command
        const thread = this.mustThread(threadId)
        return {
          value: undefined,
          events: [
            this.event("acp.commands_changed", thread.workspaceId, {
              threadId,
              agentProfileId,
            }),
          ],
          effects: [],
        }
      }
      case "acp.hold_changed": {
        const thread = this.mustThread(command.hold.threadId)
        const { handleId, threadId, backgroundTaskCount } = command.hold
        if (backgroundTaskCount === 0) {
          this.sql("DELETE FROM runtime_holds WHERE id=?").run(handleId)
        } else {
          this.sql(`INSERT OR REPLACE INTO runtime_holds (id, thread_id, payload)
            VALUES (?, ?, ?)`).run(
            handleId,
            threadId,
            JSON.stringify(command.hold),
          )
        }
        return {
          value: command.hold,
          events: [
            this.event("acp.hold_changed", thread.workspaceId, {
              hold: command.hold,
            }),
          ],
          effects: this.effectsOf(command),
        }
      }
      case "conversation.organize": {
        const table = command.entity === "thread" ? "threads" : "channels"
        if (command.title !== undefined) {
          if (command.entity !== "thread") throw new Error("Expected thread")
          this.sql("UPDATE threads SET title=? WHERE id=?").run(
            command.title,
            command.id,
          )
        }
        for (const [column, value] of [
          ["pinned_at", command.pinned],
          ["archived_at", command.archived],
        ] as const) {
          if (value !== undefined)
            this.sql(`UPDATE ${table} SET ${column}=? WHERE id=?`).run(
              value ? now() : null,
              command.id,
            )
        }
        if (command.lastReadSeq !== undefined)
          this.sql(
            `UPDATE ${table} SET last_read_seq=max(coalesce(last_read_seq,0),?) WHERE id=?`,
          ).run(command.lastReadSeq, command.id)
        if (command.entity === "thread") {
          const thread = this.mustThread(command.id)
          return {
            value: thread,
            events: [
              this.event("thread.updated", thread.workspaceId, { thread }),
            ],
            effects: this.effectsOf(command),
          }
        }
        const channel = this.mustChannel(command.id)
        return {
          value: channel,
          events: [
            this.event("channel.updated", channel.workspaceId, { channel }),
          ],
          effects: this.effectsOf(command),
        }
      }
      case "channel.create": {
        this.mustWorkspace(command.workspaceId)
        // Dedupe so the snapshot matches `mustChannel` reads, whose members
        // come from the UNIQUE-constrained channel_members table.
        const memberAgentIds = [...new Set(command.memberAgentIds)]
        if (!memberAgentIds.includes(command.leadAgentId)) {
          throw new Error(
            "channel leadAgentId must be a member of memberAgentIds",
          )
        }
        for (const memberId of memberAgentIds)
          this.requireSelectableAgent(memberId, command.workspaceId)
        const channel = ChannelSchema.parse({
          origin: command.origin,
          id: randomUUID(),
          workspaceId: command.workspaceId,
          kind: command.kind,
          name: command.name,
          leadAgentId: command.leadAgentId,
          memberAgentIds,
          maxAutoHops: command.maxAutoHops,
        })
        this.insert("channels", {
          origin_json: jstr(channel.origin),
          id: channel.id,
          workspace_id: channel.workspaceId,
          kind: channel.kind,
          name: channel.name,
          lead_agent_id: channel.leadAgentId,
          max_auto_hops: channel.maxAutoHops,
          created_at: now(),
        })
        this.insertMembers(channel.id, channel.memberAgentIds)
        return {
          value: channel,
          events: [
            this.event("channel.created", channel.workspaceId, { channel }),
          ],
          effects: this.effectsOf(command),
        }
      }
      case "channel.rename": {
        const channel = {
          ...this.mustChannel(command.channelId),
          name: command.name,
        }
        this.sql("UPDATE channels SET name = ? WHERE id = ?").run(
          channel.name,
          channel.id,
        )
        return {
          value: channel,
          events: [
            this.event("channel.updated", channel.workspaceId, { channel }),
          ],
          effects: this.effectsOf(command),
        }
      }
      case "channel.delete": {
        const { channelId } = command
        const { workspaceId } = this.mustChannel(channelId)
        const rows = this.sql(
          "SELECT id FROM threads WHERE channel_id = ?",
        ).all(channelId)
        this.deleteThreads(rows.map((row) => String(row.id)))
        this.sql("DELETE FROM channel_members WHERE channel_id = ?").run(
          channelId,
        )
        this.sql("DELETE FROM channels WHERE id = ?").run(channelId)
        return {
          value: { deletedChannelId: channelId },
          events: [
            this.event("channel.deleted", workspaceId, {
              channelId,
              workspaceId,
            }),
          ],
          effects: this.effectsOf(command),
        }
      }
      case "channel.addMember": {
        const channel = this.mustChannel(command.channelId)
        this.requireSelectableAgent(channel.leadAgentId, channel.workspaceId)
        const agent = this.requireSelectableAgent(
          command.agentId,
          channel.workspaceId,
        )
        if (channel.memberAgentIds.includes(agent.id)) {
          throw new Error("agent is already a channel member")
        }
        const updated = ChannelSchema.parse({
          ...channel,
          kind: "channel",
          memberAgentIds: [...channel.memberAgentIds, agent.id],
        })
        if (channel.kind === "dm")
          this.sql("UPDATE channels SET kind = 'channel' WHERE id = ?").run(
            channel.id,
          )
        this.insertMembers(updated.id, [agent.id])
        return {
          value: updated,
          events: [
            this.event("channel.updated", channel.workspaceId, {
              channel: updated,
            }),
          ],
          effects: this.effectsOf(command),
        }
      }
      case "channel.removeMember": {
        const channel = this.mustChannel(command.channelId)
        if (channel.leadAgentId === command.agentId) {
          throw new Error(
            "cannot remove the channel lead — reassign the lead first",
          )
        }
        if (!channel.memberAgentIds.includes(command.agentId)) {
          throw new Error("agent is not a channel member")
        }
        const updated = ChannelSchema.parse({
          ...channel,
          memberAgentIds: channel.memberAgentIds.filter(
            (memberId) => memberId !== command.agentId,
          ),
        })
        this.sql(
          "DELETE FROM channel_members WHERE channel_id = ? AND agent_id = ?",
        ).run(channel.id, command.agentId)
        return {
          value: updated,
          events: [
            this.event("channel.updated", channel.workspaceId, {
              channel: updated,
            }),
          ],
          effects: this.effectsOf(command),
        }
      }
      case "channel.reassignLead": {
        const channel = this.mustChannel(command.channelId)
        this.requireSelectableAgent(command.leadAgentId, channel.workspaceId)
        if (!channel.memberAgentIds.includes(command.leadAgentId)) {
          throw new Error(
            "reassignLead target must be an existing channel member",
          )
        }
        const updated = ChannelSchema.parse({
          ...channel,
          leadAgentId: command.leadAgentId,
        })
        this.sql("UPDATE channels SET lead_agent_id = ? WHERE id = ?").run(
          command.leadAgentId,
          channel.id,
        )
        return {
          value: updated,
          events: [
            this.event("channel.updated", channel.workspaceId, {
              channel: updated,
            }),
          ],
          effects: this.effectsOf(command),
        }
      }
      case "thread.create": {
        const channel = this.mustChannel(command.channelId)
        if (channel.workspaceId !== command.workspaceId) {
          throw new Error("channel does not belong to the workspace")
        }
        if (command.parentThreadId)
          this.assertThreadAcceptingWork(command.parentThreadId)
        const parent = command.parentThreadId
          ? this.mustThread(command.parentThreadId)
          : undefined
        if (command.rootThreadId) {
          this.mustThread(command.rootThreadId)
        }
        if (command.forkFromTurnId) {
          this.mustTurn(command.forkFromTurnId)
        }
        if (command.activeAgentProfileId) {
          if (command.relationshipToParent === "subagent")
            this.requireAvailableAgent(
              command.activeAgentProfileId,
              command.workspaceId,
            )
          else
            this.requireSelectableAgent(
              command.activeAgentProfileId,
              command.workspaceId,
            )
        }
        if (command.worktreeId) {
          this.mustActiveWorktree(command.worktreeId)
        }
        const threadId = command.preallocatedThreadId ?? randomUUID()
        const rootThreadId =
          command.rootThreadId ??
          (parent ? (parent.rootThreadId ?? parent.id) : threadId)
        const relationshipToParent =
          command.relationshipToParent ??
          (command.forkFromTurnId ? "fork" : undefined)
        const thread = ThreadSchema.parse({
          origin: command.origin,
          id: threadId,
          channelId: channel.id,
          workspaceId: command.workspaceId,
          title: command.title,
          parentThreadId: command.parentThreadId,
          forkFromTurnId: command.forkFromTurnId,
          relationshipToParent,
          rootThreadId,
          permissionPolicyCeiling: command.permissionPolicyCeiling,
          activeAgentProfileId: command.activeAgentProfileId,
          repoPath: command.repoPath,
          worktreeId: command.worktreeId,
          originCwd: command.originCwd,
          createdAt: now(),
        })
        this.insert("threads", {
          origin_json: jstr(thread.origin),
          id: thread.id,
          channel_id: thread.channelId,
          workspace_id: thread.workspaceId,
          title: thread.title ?? null,
          parent_thread_id: thread.parentThreadId ?? null,
          fork_from_turn_id: thread.forkFromTurnId ?? null,
          relationship_to_parent: thread.relationshipToParent ?? null,
          root_thread_id: thread.rootThreadId ?? null,
          permission_policy_ceiling: thread.permissionPolicyCeiling ?? null,
          active_agent_profile_id: thread.activeAgentProfileId ?? null,
          repo_path: thread.repoPath ?? null,
          worktree_id: thread.worktreeId ?? null,
          origin_cwd: thread.originCwd ?? null,
          created_at: thread.createdAt,
        })
        return {
          value: thread,
          events: [
            this.event("thread.created", thread.workspaceId, { thread }),
          ],
          effects: this.effectsOf(command),
        }
      }
      case "thread.createFork": {
        this.assertThreadAcceptingWork(command.threadId)
        const source = this.mustThread(command.threadId)
        const forkTurn = this.mustTurn(command.forkFromTurnId)
        if (command.worktreeId) {
          this.mustActiveWorktree(command.worktreeId)
        }
        const thread = ThreadSchema.parse({
          id: randomUUID(),
          channelId: source.channelId,
          workspaceId: source.workspaceId,
          title: command.title,
          parentThreadId: source.id,
          forkFromTurnId: forkTurn.id,
          relationshipToParent: "fork",
          rootThreadId: source.rootThreadId ?? source.id,
          permissionPolicyCeiling: source.permissionPolicyCeiling,
          repoPath: command.repoPath ?? source.repoPath,
          worktreeId: command.worktreeId,
          createdAt: now(),
        })
        this.insert("threads", {
          id: thread.id,
          channel_id: thread.channelId,
          workspace_id: thread.workspaceId,
          title: thread.title ?? null,
          parent_thread_id: thread.parentThreadId ?? null,
          fork_from_turn_id: thread.forkFromTurnId ?? null,
          relationship_to_parent: thread.relationshipToParent ?? null,
          root_thread_id: thread.rootThreadId ?? null,
          permission_policy_ceiling: thread.permissionPolicyCeiling ?? null,
          active_agent_profile_id: thread.activeAgentProfileId ?? null,
          repo_path: thread.repoPath ?? null,
          worktree_id: thread.worktreeId ?? null,
          origin_cwd: thread.originCwd ?? null,
          created_at: thread.createdAt,
        })
        return {
          value: thread,
          events: [
            this.event("thread.created", thread.workspaceId, { thread }),
          ],
          effects: this.effectsOf(command),
        }
      }
      case "thread.detachSubagent": {
        this.assertThreadAcceptingWork(command.threadId)
        const current = this.mustThread(command.threadId)
        if (
          current.relationshipToParent !== "subagent" ||
          !current.parentThreadId
        )
          throw new Error("Only a linked subagent can be detached")
        const row = this.sql(
          "SELECT * FROM delegated_tasks WHERE child_thread_id = ? AND parent_thread_id = ? AND detached_at IS NULL ORDER BY rowid DESC LIMIT 1",
        ).get(current.id, current.parentThreadId)
        if (!row) throw new Error("Missing delegated task")
        const task = mapDelegatedTask(row as Row)
        if (task.status === "queued" || task.status === "starting")
          throw new Error("Wait for the subagent to start before detaching")
        const timestamp = now()
        // Retire the parent's assignment without cancelling the child's active turn.
        this.sql(`UPDATE delegated_tasks SET detached_at = ?, updated_at = ?, completion_wake = 'none',
          status = CASE WHEN status IN ('running','waiting_question') THEN 'cancelled' ELSE status END,
          completed_at = COALESCE(completed_at, ?) WHERE id = ?`).run(
          timestamp,
          timestamp,
          timestamp,
          task.id,
        )
        for (const question of this.sql(
          "SELECT id FROM delegated_questions WHERE task_id = ? AND status = 'pending'",
        ).all(task.id)) {
          this.dispatch({
            type: "delegated_question.cancel",
            questionId: String(question.id),
          })
        }
        const destination = this.detachDestination(current, task)
        const workspaceId = destination?.workspaceId ?? current.workspaceId
        this.sql(`UPDATE threads SET parent_thread_id = NULL,
          relationship_to_parent = NULL,
          active_agent_profile_id = COALESCE(?, active_agent_profile_id)
          WHERE id = ?`).run(destination?.leadAgentId ?? null, current.id)
        const changed = this.sql(`WITH RECURSIVE subtree(id) AS (
          SELECT ? UNION SELECT t.id FROM threads t JOIN subtree s ON t.parent_thread_id = s.id
        ) UPDATE threads SET root_thread_id = ?, workspace_id = ?,
          channel_id = COALESCE(?, channel_id)
          WHERE id IN (SELECT id FROM subtree) RETURNING *`).all(
          current.id,
          current.id,
          workspaceId,
          destination?.id ?? null,
        )
        const events = changed.map((row) =>
          this.event("thread.updated", workspaceId, { thread: mapThread(row) }),
        )
        if (destination) this.moveDetachedRecords(destination, events)
        // Keep the active handle for Stop, but never resume its subagent policy
        // as the independent thread's Lead, including after a daemon restart.
        const sessions = this.sql(
          `UPDATE member_sessions SET needs_session_reset = 1, updated_at = ?
             WHERE thread_id = ? RETURNING *`,
        ).all(timestamp, current.id)
        for (const row of sessions) {
          events.push(
            this.event("member_session.upserted", workspaceId, {
              memberSession: mapMemberSession(row as Row),
            }),
          )
        }
        events.push(
          this.event("delegated_task.updated", current.workspaceId, {
            delegatedTask: this.mustDelegatedTask(task.id),
          }),
        )
        return {
          value: this.mustThread(current.id),
          events,
          effects: this.effectsOf(command),
        }
      }
      case "thread.setActiveAgent": {
        const thread = this.mustThread(command.threadId)
        const agent = this.requireSelectableAgent(
          command.agentProfileId,
          thread.workspaceId,
        )
        this.sql(
          "UPDATE threads SET active_agent_profile_id = ? WHERE id = ?",
        ).run(agent.id, thread.id)
        const updated = this.mustThread(thread.id)
        return {
          value: updated,
          events: [
            this.event("thread.updated", updated.workspaceId, {
              thread: updated,
            }),
          ],
          effects: this.effectsOf(command),
        }
      }
      case "thread.reparentFromWorktree": {
        const worktree = this.mustWorktree(command.worktreeId)
        if (worktree.workspaceId !== command.workspaceId) {
          throw new Error("worktree does not belong to the workspace")
        }
        this.assertWorktreeRemovable(worktree.id)
        const events = this.reparentThreads(worktree.id, command.workspaceId)
        return {
          value: events.length,
          events,
          effects: this.effectsOf(command),
        }
      }
      case "thread.bindWorktree": {
        const thread = this.mustThread(command.threadId)
        const worktree = this.mustActiveWorktree(command.worktreeId)
        if (worktree.workspaceId !== thread.workspaceId) {
          throw new Error("worktree does not belong to the thread's workspace")
        }
        const value = this.bindThreadWorktree(thread.id, worktree)
        return {
          value,
          events: [
            this.event("thread.updated", value.workspaceId, { thread: value }),
          ],
          effects: this.effectsOf(command),
        }
      }
      case "member_session.upsert": {
        const thread = this.mustThread(command.threadId)
        this.mustAgent(command.agentProfileId)
        const existingRow = this.sql(
          "SELECT * FROM member_sessions WHERE thread_id = ? AND agent_profile_id = ?",
        ).get(thread.id, command.agentProfileId)
        let session: MemberSession
        if (existingRow) {
          const current = mapMemberSession(existingRow as Row)
          session = MemberSessionSchema.parse({
            ...current,
            contextUsage:
              command.acpSessionId !== undefined &&
              command.acpSessionId !== current.acpSessionId
                ? undefined
                : current.contextUsage,
            ...(command.acpSessionId !== undefined
              ? { acpSessionId: command.acpSessionId }
              : {}),
            // ACP may finish its own request while a plugin gate is still open.
            status:
              command.status === "running" &&
              current.status === "waiting_gate" &&
              this.sql(
                "SELECT 1 FROM turns WHERE member_session_id = ? AND status = 'waiting_gate' LIMIT 1",
              ).get(current.id)
                ? "waiting_gate"
                : (command.status ?? current.status),
            lastSeenSequence: Math.max(
              current.lastSeenSequence,
              command.lastSeenSequence ?? current.lastSeenSequence,
            ),
            stoppedThroughSequence: Math.max(
              current.stoppedThroughSequence,
              command.stoppedThroughSequence ?? current.stoppedThroughSequence,
            ),
            ...(command.pendingForkPrefix !== undefined
              ? { pendingForkPrefix: command.pendingForkPrefix }
              : {}),
            needsSessionReset: current.needsSessionReset ?? false,
            updatedAt: now(),
          })
          // In-place update: an INSERT OR REPLACE would implicitly delete the
          // parent row that turns.member_session_id references.
          this.sql(
            `UPDATE member_sessions
               SET acp_session_id = ?, status = ?, last_seen_sequence = ?,
                   stopped_through_sequence = ?, pending_fork_prefix = ?, context_usage = ?,
                   updated_at = ?
             WHERE id = ?`,
          ).run(
            session.acpSessionId ?? null,
            session.status,
            session.lastSeenSequence,
            session.stoppedThroughSequence,
            session.pendingForkPrefix ?? null,
            jstr(session.contextUsage),
            session.updatedAt,
            session.id,
          )
        } else {
          session = MemberSessionSchema.parse({
            id: randomUUID(),
            threadId: thread.id,
            agentProfileId: command.agentProfileId,
            acpSessionId: command.acpSessionId,
            status: command.status ?? "idle",
            lastSeenSequence: command.lastSeenSequence ?? 0,
            stoppedThroughSequence: command.stoppedThroughSequence ?? 0,
            pendingForkPrefix: command.pendingForkPrefix,
            needsSessionReset: false,
            createdAt: now(),
            updatedAt: now(),
          })
          this.insert("member_sessions", {
            id: session.id,
            thread_id: session.threadId,
            agent_profile_id: session.agentProfileId,
            acp_session_id: session.acpSessionId ?? null,
            status: session.status,
            last_seen_sequence: session.lastSeenSequence,
            stopped_through_sequence: session.stoppedThroughSequence,
            pending_fork_prefix: session.pendingForkPrefix ?? null,
            needs_session_reset: 0,
            created_at: session.createdAt,
            updated_at: session.updatedAt,
          })
        }
        return {
          value: session,
          events: [
            this.event("member_session.upserted", thread.workspaceId, {
              memberSession: session,
            }),
          ],
          effects: this.effectsOf(command),
        }
      }
      case "member_session.update_context_usage": {
        const current = this.mustMemberSession(command.memberSessionId)
        const { used, size } = command.contextUsage
        if (
          current.contextUsage?.used === used &&
          current.contextUsage.size === size
        )
          return {
            value: current,
            events: [],
            effects: this.effectsOf(command),
          }
        const thread = this.mustThread(current.threadId)
        const updatedAt = now()
        const contextUsage = { ...command.contextUsage, updatedAt }
        this.sql(
          "UPDATE member_sessions SET context_usage = ?, updated_at = ? WHERE id = ?",
        ).run(jstr(contextUsage), updatedAt, current.id)
        const memberSession = { ...current, contextUsage, updatedAt }
        return {
          value: memberSession,
          events: [
            this.event("member_session.upserted", thread.workspaceId, {
              memberSession,
            }),
          ],
          effects: this.effectsOf(command),
        }
      }
      case "member_session.remove": {
        const session = this.mustMemberSession(command.id)
        this.sql("DELETE FROM member_sessions WHERE id = ?").run(session.id)
        return {
          value: session.id,
          events: [
            this.event("member_session.removed", session.threadId, {
              memberSessionId: session.id,
            }),
          ],
          effects: this.effectsOf(command),
        }
      }
      case "member_session.markPendingForkPrefix": {
        const rows = this.sql(
          "SELECT * FROM member_sessions WHERE thread_id = ? AND agent_profile_id = ?",
        ).all(command.threadId, command.agentProfileId)
        if (rows.length === 0) {
          throw new Error("member session not found")
        }
        const current = mapMemberSession(rows[0] as Row)
        this.sql(
          "UPDATE member_sessions SET pending_fork_prefix = ?, updated_at = ? WHERE id = ?",
        ).run(command.prefix, now(), current.id)
        const session = this.mustMemberSession(current.id)
        return {
          value: session,
          events: [
            this.event("member_session.upserted", session.threadId, {
              memberSession: session,
            }),
          ],
          effects: this.effectsOf(command),
        }
      }
      case "member_session.advanceStoppedThrough": {
        const thread = this.mustThread(command.threadId)
        const targets = this.sql(
          "SELECT id FROM member_sessions WHERE thread_id = ? AND stopped_through_sequence < ?",
        ).all(thread.id, command.sequence)
        for (const row of targets) {
          this.sql(
            "UPDATE member_sessions SET stopped_through_sequence = ?, updated_at = ? WHERE id = ?",
          ).run(command.sequence, now(), String((row as Row).id))
        }
        const events = targets.map((row) =>
          this.event("member_session.upserted", thread.workspaceId, {
            memberSession: this.mustMemberSession(String((row as Row).id)),
          }),
        )
        return {
          value: targets.length,
          events,
          effects: this.effectsOf(command),
        }
      }
      case "member_session.clearAppliedPersona": {
        const current = this.mustMemberSession(command.id)
        const thread = this.mustThread(current.threadId)
        // Preserve any independent reset requested while the prompt was running.
        this.sql(
          `UPDATE member_sessions SET applied_persona_hash = NULL,
             context_usage = CASE WHEN ? AND needs_session_reset THEN NULL ELSE context_usage END,
             needs_session_reset = CASE WHEN ? THEN 0 ELSE needs_session_reset END,
             updated_at = ? WHERE id = ?`,
        ).run(
          Number(command.resetFulfilled),
          Number(command.resetFulfilled),
          now(),
          current.id,
        )
        const session = this.mustMemberSession(current.id)
        return {
          value: session,
          events: [
            this.event("member_session.upserted", thread.workspaceId, {
              memberSession: session,
            }),
          ],
          effects: this.effectsOf(command),
        }
      }
      case "member_session.markPersonaApplied": {
        const thread = this.mustThread(command.threadId)
        const row = this.sql(
          "SELECT * FROM member_sessions WHERE thread_id = ? AND agent_profile_id = ?",
        ).get(command.threadId, command.agentProfileId)
        if (!row) {
          throw new Error("member session not found")
        }
        const current = mapMemberSession(row as Row)
        this.sql(
          `UPDATE member_sessions
             SET needs_session_reset = 0,
                 context_usage = CASE WHEN needs_session_reset THEN NULL ELSE context_usage END,
                 applied_persona_hash = ?,
                 updated_at = ?
           WHERE id = ?`,
        ).run(command.personaHash, now(), current.id)
        const session = this.mustMemberSession(current.id)
        return {
          value: session,
          events: [
            this.event("member_session.upserted", thread.workspaceId, {
              memberSession: session,
            }),
          ],
          effects: this.effectsOf(command),
        }
      }
      case "delivery.apply": {
        if (["enqueue", "resume", "promote"].includes(command.action.op))
          this.assertThreadAcceptingWork(command.threadId)
        const thread = this.mustThread(command.threadId)
        const { value, changed } = applyDelivery(
          this.db,
          thread,
          command.action,
        )
        return {
          value,
          events: changed.map((delivery) =>
            this.event("delivery.updated", thread.workspaceId, { delivery }),
          ),
          effects: changed.length ? this.effectsOf(command) : [],
        }
      }
      case "message.append": {
        if (command.delegationTargets?.length && command.authorType !== "human")
          throw new Error("Only human messages can request delegation")
        const thread = this.mustThread(command.threadId)
        if (command.agentProfileId) {
          this.mustAgent(command.agentProfileId)
        }
        const sequence = Number(
          (
            this.sql(
              "SELECT COALESCE(MAX(sequence), 0) + 1 AS next FROM messages WHERE thread_id = ?",
            ).get(thread.id) as Row
          ).next,
        )
        if (command.authorType === "human" && this.streams.size) {
          for (const { id } of this.sql(
            "SELECT id FROM turns WHERE thread_id=? AND status IN ('running','waiting_gate')",
          ).all(thread.id))
            this.stageStream(String(id))
        }
        const message = MessageSchema.parse({
          executionConfig: command.executionConfig,
          id: command.executionAttemptId ?? randomUUID(),
          threadId: thread.id,
          sequence,
          authorType: command.authorType,
          authorLabel: command.authorLabel,
          agentProfileId: command.agentProfileId,
          body: command.body,
          rootRequestId: command.rootRequestId,
          hopCount: command.hopCount ?? 0,
          notice: command.notice,
          delegationTargets: command.delegationTargets,
          attachments: command.attachments,
          artifactIds: command.artifactIds,
          createdAt: now(),
        })
        this.insert("messages", {
          id: message.id,
          thread_id: message.threadId,
          sequence: message.sequence,
          author_type: message.authorType,
          author_label: message.authorLabel,
          agent_profile_id: message.agentProfileId ?? null,
          body: message.body,
          root_request_id: message.rootRequestId ?? null,
          hop_count: message.hopCount,
          execution_config_json: jstr(message.executionConfig),
          notice_json: jstr(message.notice),
          delegation_targets_json: jstr(message.delegationTargets),
          attachments: jstr(message.attachments),
          artifact_ids: jstr(message.artifactIds),
          created_at: message.createdAt,
        })
        return {
          value: message,
          events: [
            this.event("message.appended", thread.workspaceId, { message }),
          ],
          effects: this.effectsOf(command),
        }
      }
      case "turn.start": {
        this.assertThreadAcceptingWork(command.threadId)
        const thread = this.mustThread(command.threadId)
        const session = this.mustMemberSession(command.memberSessionId)
        if (session.threadId !== thread.id) {
          throw new Error("member session does not belong to the thread")
        }
        this.requireAvailableAgent(
          command.agentProfileId ?? session.agentProfileId,
          thread.workspaceId,
        )
        const turn = TurnSchema.parse({
          id: randomUUID(),
          threadId: thread.id,
          memberSessionId: session.id,
          agentProfileId: command.agentProfileId ?? session.agentProfileId,
          triggerMessageId: command.triggerMessageId,
          triggerSequence: command.triggerSequence ?? 0,
          status: "running",
          handedOff: false,
          createdAt: now(),
        })
        this.insert("turns", {
          id: turn.id,
          thread_id: turn.threadId,
          member_session_id: turn.memberSessionId,
          agent_profile_id: turn.agentProfileId,
          trigger_message_id: turn.triggerMessageId ?? null,
          trigger_sequence: turn.triggerSequence,
          status: turn.status,
          completed_reply: turn.completedReply ?? null,
          handed_off: turn.handedOff ? 1 : 0,
          token_usage: jstr(turn.tokenUsage),
          duration_ms: turn.durationMs ?? null,
          artifact_ids: jstr(turn.artifactIds),
          created_at: turn.createdAt,
          completed_at: turn.completedAt ?? null,
        })
        return {
          value: turn,
          events: [this.event("turn.started", thread.workspaceId, { turn })],
          effects: this.effectsOf(command),
        }
      }
      case "turn.complete":
      case "turn.fail":
      case "turn.cancel": {
        const turn = this.mustTurn(command.turnId)
        this.mustNotFinished(turn)
        const thread = this.mustThread(turn.threadId)
        const events: StoreDomainEvent[] = []
        const timestamp = now()
        this.dispatch({
          type: "delivery.apply",
          threadId: thread.id,
          action: { op: "expired", turnId: turn.id },
        })
        if (command.type !== "turn.complete") {
          this.dispatch({
            type: "delivery.apply",
            threadId: thread.id,
            action: { op: "pause" },
          })
        }
        const completion =
          command.type === "turn.complete" ? command : undefined
        const status = completion
          ? "completed"
          : command.type === "turn.fail"
            ? "failed"
            : "cancelled"
        if (completion) {
          this.sql(
            `UPDATE turns SET completed_reply = ?, token_usage = ?,
                 duration_ms = ?, artifact_ids = ? WHERE id = ?`,
          ).run(
            completion.completedReply ?? null,
            jstr(completion.tokenUsage),
            completion.durationMs ?? null,
            jstr(completion.artifactIds),
            turn.id,
          )
        }
        if (command.type === "turn.fail" && command.message !== undefined) {
          const failed = this.appendTurnEvent(turn.id, {
            kind: "error",
            payload: { message: command.message },
          })
          events.push(
            this.event("turn_event.appended", thread.workspaceId, {
              turnEvent: failed,
            }),
          )
        }
        this.sql(
          `UPDATE turns SET status = ?, completed_at = ?, compaction_cursor = ''
           WHERE id = ?`,
        ).run(status, timestamp, turn.id)
        compactSettledEvents(this, turn.id)
        // Settle every owner at once. Individual gate resolutions would
        // transiently resume the member while cancelling the last gate.
        const gates = this.sql(
          `UPDATE decision_gates SET status = 'cancelled', resolved_at = ?
           WHERE turn_id = ? AND status = 'pending' RETURNING id`,
        ).all(timestamp, turn.id)
        for (const gate of gates) {
          events.push(
            this.event("gate.cancelled", thread.workspaceId, {
              gateId: gate.id,
            }),
          )
        }
        this.sql(
          `UPDATE member_sessions SET
             status = COALESCE((
               SELECT status FROM turns WHERE member_session_id = ?
               AND status IN ('running', 'waiting_gate')
               ORDER BY status DESC LIMIT 1
             ), ?),
             last_seen_sequence = MAX(last_seen_sequence, ?),
             pending_fork_prefix = CASE WHEN pending_fork_prefix = ?
               THEN '' ELSE pending_fork_prefix END,
             updated_at = ? WHERE id = ?`,
        ).run(
          turn.memberSessionId,
          status === "failed" ? "error" : "idle",
          completion?.lastSeenSequence ?? 0,
          completion?.clearPendingForkPrefix ?? null,
          timestamp,
          turn.memberSessionId,
        )
        const finished = this.mustTurn(turn.id)
        events.push(
          this.event("member_session.upserted", thread.workspaceId, {
            memberSession: this.mustMemberSession(turn.memberSessionId),
          }),
          this.event("turn.completed", thread.workspaceId, {
            turn: finished,
            ...(command.type === "turn.fail" ? { error: command.message } : {}),
          }),
        )
        return { value: finished, events, effects: this.effectsOf(command) }
      }
      case "turn.claimHandoff": {
        const turn = this.mustTurn(command.turnId)
        const result = this.sql(
          "UPDATE turns SET handed_off = 1 WHERE id = ? AND handed_off = 0",
        ).run(turn.id)
        return {
          value: Number(result.changes) === 1,
          events: [],
          effects: this.effectsOf(command),
        }
      }
      case "turn_event.append": {
        const turn = this.mustTurn(command.turnId)
        const event = this.appendTurnEvent(turn.id, command)
        const thread = this.mustThread(turn.threadId)
        return {
          value: event,
          events: [
            this.event("turn_event.appended", thread.workspaceId, {
              turnEvent: event,
            }),
          ],
          effects: this.effectsOf(command),
        }
      }
      case "gate.raise": {
        this.mustWorkspace(command.workspaceId)
        const thread = this.mustThread(command.threadId)
        if (thread.workspaceId !== command.workspaceId) {
          throw new Error("thread does not belong to the workspace")
        }
        if (command.turnId) {
          const owner = this.mustTurn(command.turnId)
          if (owner.threadId !== thread.id)
            throw new Error("gate turn belongs to a different thread")
          this.mustNotFinished(owner)
        }
        const gate = DecisionGateSchema.parse({
          id: randomUUID(),
          workspaceId: command.workspaceId,
          threadId: thread.id,
          turnId: command.turnId,
          kind: command.kind,
          status: "pending",
          title: command.title,
          payload: command.payload,
          createdAt: now(),
        })
        this.insert("decision_gates", {
          id: gate.id,
          workspace_id: gate.workspaceId,
          thread_id: gate.threadId,
          turn_id: gate.turnId ?? null,
          kind: gate.kind,
          status: gate.status,
          title: gate.title,
          payload: jstr(gate.payload) ?? "null",
          resolution: null,
          resolved_by: null,
          created_at: gate.createdAt,
          resolved_at: gate.resolvedAt ?? null,
        })
        return {
          value: gate,
          events: [
            ...this.syncPermissionWait(gate),
            this.event("gate.raised", gate.workspaceId, { gate }),
          ],
          effects: this.effectsOf(command),
        }
      }
      case "gate.resolve": {
        const gate = this.mustGate(command.gateId)
        if (command.actor !== "human") {
          throw new Error("only a human actor may resolve a decision gate")
        }
        if (gate.status !== "pending") {
          throw new Error(`gate is not pending (status: ${gate.status})`)
        }
        const resolution = resolveAcpPermission(gate, command.resolution)
        this.sql(
          `UPDATE decision_gates
             SET status = 'resolved', resolution = ?, resolved_by = 'human',
                 resolved_at = ?
           WHERE id = ?`,
        ).run(jstr(resolution) ?? "null", now(), gate.id)
        const resolved = this.mustGate(gate.id)
        return {
          value: resolved,
          events: [
            ...this.syncPermissionWait(gate),
            this.event("gate.resolved", gate.workspaceId, { gate: resolved }),
          ],
          effects: this.effectsOf(command),
        }
      }
      case "gate.cancel": {
        const gate = this.mustGate(command.gateId)
        if (gate.status !== "pending") {
          throw new Error(`gate is not pending (status: ${gate.status})`)
        }
        this.sql(
          "UPDATE decision_gates SET status = 'cancelled' WHERE id = ?",
        ).run(gate.id)
        return {
          value: true,
          events: [
            ...this.syncPermissionWait(gate),
            this.event("gate.cancelled", gate.workspaceId, { gateId: gate.id }),
          ],
          effects: this.effectsOf(command),
        }
      }
      case "worktree.create": {
        this.mustWorkspace(command.workspaceId)
        const worktree = WorktreeSchema.parse({
          id: randomUUID(),
          workspaceId: command.workspaceId,
          repoPath: command.repoPath,
          path: command.path,
          branch: command.branch,
          baseRef: command.baseRef,
          checkoutIdentity: command.checkoutIdentity,
          status: "active",
          createdAt: now(),
        })
        this.insert("worktrees", {
          id: worktree.id,
          workspace_id: worktree.workspaceId,
          repo_path: worktree.repoPath,
          path: worktree.path,
          branch: worktree.branch,
          base_ref: worktree.baseRef ?? null,
          checkout_identity: worktree.checkoutIdentity ?? null,
          status: worktree.status,
          created_at: worktree.createdAt,
        })
        return {
          value: worktree,
          events: [
            this.event("worktree.created", worktree.workspaceId, {
              worktree,
            }),
          ],
          effects: this.effectsOf(command),
        }
      }
      case "worktree.remove": {
        const worktree = this.mustWorktree(command.worktreeId)
        if (worktree.status === "removed") {
          throw new Error("worktree already removed")
        }
        this.assertWorktreeRemovable(worktree.id, command)
        const updates = this.reparentThreads(worktree.id, worktree.workspaceId)
        this.sql("UPDATE worktrees SET status = 'removed' WHERE id = ?").run(
          worktree.id,
        )
        const removed = this.mustWorktree(worktree.id)
        return {
          value: removed,
          events: [
            ...updates,
            this.event("worktree.removed", worktree.workspaceId, {
              worktree: removed,
            }),
          ],
          effects: this.effectsOf(command),
        }
      }
      case "worktree.retain": {
        // The DB must release bindings before disk cleanup. If a settle hook
        // left new work, make that orphan visible again without rebinding it.
        const row = this.mustWorktree(command.worktreeId)
        if (
          row.status !== "removed" ||
          this.sql(
            "SELECT 1 FROM worktrees WHERE path=? AND status='active'",
          ).get(row.path)
        )
          throw new Error("Cannot retain a reused worktree")
        this.sql("UPDATE worktrees SET status='active' WHERE id=?").run(row.id)
        const worktree = this.mustWorktree(row.id)
        return {
          value: worktree,
          events: [
            this.event("worktree.created", row.workspaceId, { worktree }),
          ],
          effects: this.effectsOf(command),
        }
      }
      case "artifact.attach": {
        this.mustWorkspace(command.workspaceId)
        const thread = this.mustThread(command.threadId)
        if (thread.workspaceId !== command.workspaceId) {
          throw new Error("thread does not belong to the workspace")
        }
        if (command.turnId) {
          this.mustTurn(command.turnId)
        }
        const artifact = ArtifactRefSchema.parse({
          id: randomUUID(),
          workspaceId: command.workspaceId,
          threadId: thread.id,
          turnId: command.turnId,
          kind: command.kind,
          label: command.label,
          uri: command.uri,
          metadata: command.metadata,
          createdAt: now(),
        })
        this.insert("artifacts", {
          id: artifact.id,
          workspace_id: artifact.workspaceId,
          thread_id: artifact.threadId,
          turn_id: artifact.turnId ?? null,
          kind: artifact.kind,
          label: artifact.label,
          uri: artifact.uri,
          metadata: jstr(artifact.metadata),
          created_at: artifact.createdAt,
        })
        return {
          value: artifact,
          events: [
            this.event("artifact.attached", artifact.workspaceId, {
              artifactRef: artifact,
            }),
          ],
          effects: this.effectsOf(command),
        }
      }
      case "delegated_task.reserve":
      case "delegated_task.create": {
        const hashes =
          command.clientRequestId === undefined
            ? undefined
            : fingerprint(
                command.type === "delegated_task.reserve" &&
                  command.originalRequest
                  ? command.originalRequest
                  : {
                      ...command,
                      status: command.status ?? "queued",
                      handoffVersion: command.handoffVersion ?? 1,
                    },
              )
        if (command.clientRequestId !== undefined && hashes) {
          const existing = this.sql(
            `SELECT * FROM delegated_tasks
               WHERE parent_thread_id = ? AND client_request_id = ?`,
          ).get(command.parentThreadId, command.clientRequestId)
          if (existing) {
            assertReplay(existing, hashes)
            const task = mapDelegatedTask(existing as Row)
            return {
              value:
                command.type === "delegated_task.reserve"
                  ? { task, created: false }
                  : task,
              events: [],
              effects: [],
            }
          }
        }
        this.validateProject(command.targetWorkspaceId)
        this.assertThreadAcceptingWork(command.parentThreadId)
        this.mustWorkspace(command.workspaceId)
        const parentThread = this.mustThread(command.parentThreadId)
        if (parentThread.workspaceId !== command.workspaceId) {
          throw new Error("parent thread does not belong to the workspace")
        }
        const targetAgent = this.requireAvailableAgent(
          command.targetAgentProfileId,
          command.workspaceId,
        )
        if (command.parentTurnId) {
          const parentTurn = this.mustTurn(command.parentTurnId)
          if (parentTurn.threadId !== parentThread.id) {
            throw new Error("parent turn does not belong to parent thread")
          }
        }
        const worktreeId =
          command.type === "delegated_task.create"
            ? command.worktreeId
            : undefined
        if (worktreeId) {
          const worktree = this.mustActiveWorktree(worktreeId)
          if (worktree.workspaceId !== command.workspaceId) {
            throw new Error("worktree does not belong to the workspace")
          }
        }
        // BEGIN IMMEDIATE holds the key through both inserts. Losing callers
        // return above, before either a child or a provisioning event exists.
        const childThread =
          command.type === "delegated_task.reserve"
            ? this.dispatch<Thread>({
                type: "thread.create",
                channelId: parentThread.channelId,
                workspaceId: parentThread.workspaceId,
                parentThreadId: parentThread.id,
                relationshipToParent: "subagent",
                permissionPolicyCeiling: command.permissionPolicy,
                activeAgentProfileId: targetAgent.id,
                title: command.title,
                repoPath: command.repoPath,
              }).value
            : this.mustThread(command.childThreadId)
        if (childThread.workspaceId !== command.workspaceId) {
          throw new Error("child thread does not belong to the workspace")
        }
        const timestamp = now()
        const status = command.status ?? "queued"
        const terminal =
          status === "completed" ||
          status === "failed" ||
          status === "cancelled"
        const task = DelegatedTaskSchema.parse({
          origin: "heph",
          id: randomUUID(),
          workspaceId: command.workspaceId,
          parentThreadId: parentThread.id,
          parentTurnId: command.parentTurnId,
          childThreadId: childThread.id,
          targetWorkspaceId: command.targetWorkspaceId,
          targetAgentProfileId: targetAgent.id,
          title: command.title,
          prompt: command.prompt,
          isolation: command.isolation,
          mode: command.mode,
          status,
          completionWake: command.completionWake,
          permissionPolicy: command.permissionPolicy,
          worktreeId,
          clientRequestId: command.clientRequestId,
          handoffVersion: command.handoffVersion ?? 1,
          createdAt: timestamp,
          updatedAt: timestamp,
          completedAt: terminal ? timestamp : undefined,
        })
        this.insert("delegated_tasks", {
          id: task.id,
          workspace_id: task.workspaceId,
          parent_thread_id: task.parentThreadId,
          parent_turn_id: task.parentTurnId ?? null,
          child_thread_id: task.childThreadId,
          target_workspace_id: task.targetWorkspaceId ?? null,
          target_agent_profile_id: task.targetAgentProfileId,
          title: task.title,
          prompt: task.prompt,
          isolation: task.isolation,
          mode: task.mode,
          status: task.status,
          completion_wake: task.completionWake,
          permission_policy: task.permissionPolicy,
          worktree_id: task.worktreeId ?? null,
          result_summary: task.resultSummary ?? null,
          error_message: task.errorMessage ?? null,
          client_request_id: task.clientRequestId ?? null,
          ...hashes,
          handoff_version: task.handoffVersion,
          created_at: task.createdAt,
          updated_at: task.updatedAt,
          completed_at: task.completedAt ?? null,
        })
        return {
          value:
            command.type === "delegated_task.reserve"
              ? { task, created: true }
              : task,
          events: [
            this.event("delegated_task.created", task.workspaceId, {
              delegatedTask: task,
            }),
          ],
          effects: this.effectsOf(command),
        }
      }
      case "delegated_task.update": {
        const current = this.mustDelegatedTask(command.taskId)
        if (current.detachedAt)
          throw new Error("Cannot update a detached delegated task")
        if (typeof command.worktreeId === "string") {
          const worktree = this.mustActiveWorktree(command.worktreeId)
          if (worktree.workspaceId !== current.workspaceId) {
            throw new Error("worktree does not belong to the task workspace")
          }
        }
        const timestamp = now()
        const state = taskLifecycle(current, command, timestamp)
        const followUp = state.handoffVersion !== current.handoffVersion
        const task = DelegatedTaskSchema.parse({
          ...current,
          status: state.status,
          handoffVersion: state.handoffVersion,
          completionWake: command.completionWake ?? current.completionWake,
          worktreeId:
            command.worktreeId === null
              ? undefined
              : (command.worktreeId ?? current.worktreeId),
          resultSummary:
            command.resultSummary ??
            (followUp ? undefined : current.resultSummary),
          errorMessage:
            command.errorMessage ??
            (followUp ? undefined : current.errorMessage),
          updatedAt: timestamp,
          completedAt: isTerminalDelegatedTaskStatus(state.status)
            ? (command.completedAt ?? (state.completedAt || timestamp))
            : undefined,
        })
        this.sql(
          `UPDATE delegated_tasks
             SET status = ?, completion_wake = ?, worktree_id = ?,
                 result_summary = ?, error_message = ?, handoff_version = ?,
                 updated_at = ?, completed_at = ?
           WHERE id = ?`,
        ).run(
          task.status,
          task.completionWake,
          task.worktreeId ?? null,
          task.resultSummary ?? null,
          task.errorMessage ?? null,
          task.handoffVersion,
          task.updatedAt,
          task.completedAt ?? null,
          task.id,
        )
        return {
          value: task,
          events: [
            this.event("delegated_task.updated", task.workspaceId, {
              delegatedTask: task,
            }),
          ],
          effects: this.effectsOf(command),
        }
      }
      case "delegated_question.raise": {
        this.mustWorkspace(command.workspaceId)
        const task = this.mustDelegatedTask(command.taskId)
        if (task.detachedAt)
          throw new Error("Cannot ask a detached task's former parent")
        if (task.workspaceId !== command.workspaceId) {
          throw new Error("delegated task does not belong to the workspace")
        }
        const parentThread = this.mustThread(command.parentThreadId)
        if (parentThread.workspaceId !== command.workspaceId) {
          throw new Error("parent thread does not belong to the workspace")
        }
        const childThread = this.mustThread(command.childThreadId)
        if (childThread.workspaceId !== command.workspaceId) {
          throw new Error("child thread does not belong to the workspace")
        }
        if (
          task.parentThreadId !== parentThread.id ||
          task.childThreadId !== childThread.id
        ) {
          throw new Error(
            "delegated question threads do not match the delegated task",
          )
        }
        if (command.childTurnId) {
          const childTurn = this.mustTurn(command.childTurnId)
          if (childTurn.threadId !== childThread.id) {
            throw new Error("child turn does not belong to child thread")
          }
        }
        const delegatedQuestion = DelegatedQuestionSchema.parse({
          id: randomUUID(),
          workspaceId: command.workspaceId,
          taskId: task.id,
          parentThreadId: parentThread.id,
          childThreadId: childThread.id,
          childTurnId: command.childTurnId,
          question: command.question,
          options: command.options,
          context: command.context,
          status: "pending",
          createdAt: now(),
        })
        this.insert("delegated_questions", {
          id: delegatedQuestion.id,
          workspace_id: delegatedQuestion.workspaceId,
          task_id: delegatedQuestion.taskId,
          parent_thread_id: delegatedQuestion.parentThreadId,
          child_thread_id: delegatedQuestion.childThreadId,
          child_turn_id: delegatedQuestion.childTurnId ?? null,
          question: delegatedQuestion.question,
          options: jstr(delegatedQuestion.options),
          context: jstr(delegatedQuestion.context),
          status: delegatedQuestion.status,
          answer: null,
          answered_by: null,
          created_at: delegatedQuestion.createdAt,
          answered_at: null,
        })
        return {
          value: delegatedQuestion,
          events: [
            this.event(
              "delegated_question.raised",
              delegatedQuestion.workspaceId,
              { delegatedQuestion },
            ),
          ],
          effects: this.effectsOf(command),
        }
      }
      case "delegated_question.answer": {
        const current = this.mustDelegatedQuestion(command.questionId)
        if (current.status !== "pending") {
          throw new Error(
            `delegated question is not pending (status: ${current.status})`,
          )
        }
        const answeredAt = now()
        this.sql(
          `UPDATE delegated_questions
             SET status = 'answered', answer = ?, answered_by = ?,
                 answered_at = ?
           WHERE id = ?`,
        ).run(command.answer, command.answeredBy, answeredAt, current.id)
        const delegatedQuestion = this.mustDelegatedQuestion(current.id)
        return {
          value: delegatedQuestion,
          events: [
            this.event(
              "delegated_question.answered",
              delegatedQuestion.workspaceId,
              { delegatedQuestion },
            ),
          ],
          effects: this.effectsOf(command),
        }
      }
      case "delegated_question.cancel": {
        const current = this.mustDelegatedQuestion(command.questionId)
        if (current.status !== "pending") {
          return { value: false, events: [], effects: [] }
        }
        this.sql(
          "UPDATE delegated_questions SET status = 'cancelled' WHERE id = ?",
        ).run(current.id)
        return {
          value: true,
          events: [
            this.event("delegated_question.cancelled", current.workspaceId, {
              delegatedQuestionId: current.id,
              parentThreadId: current.parentThreadId,
              childThreadId: current.childThreadId,
            }),
          ],
          effects: this.effectsOf(command),
        }
      }
      case "context_handoff.record": {
        this.mustWorkspace(command.workspaceId)
        const thread = this.mustThread(command.threadId)
        if (thread.workspaceId !== command.workspaceId) {
          throw new Error("thread does not belong to the workspace")
        }
        const targetAgent = this.mustAgent(command.targetAgentProfileId)
        if (
          targetAgent.workspaceId &&
          targetAgent.workspaceId !== command.workspaceId
        ) {
          throw new Error("target agent does not belong to the workspace")
        }
        const version =
          command.version ??
          Number(
            (
              this.sql(
                `SELECT COALESCE(MAX(version), 0) + 1 AS next
                   FROM context_handoffs
                  WHERE thread_id = ? AND target_agent_profile_id = ?`,
              ).get(thread.id, targetAgent.id) as Row
            ).next,
          )
        const contextHandoff = ContextHandoffSchema.parse({
          id: randomUUID(),
          workspaceId: command.workspaceId,
          threadId: thread.id,
          targetAgentProfileId: targetAgent.id,
          targetAcpSessionId: command.targetAcpSessionId,
          baseAcpSessionId: command.baseAcpSessionId,
          strategy: command.strategy,
          version,
          coveredFromSeq: command.coveredFromSeq,
          coveredToSeq: command.coveredToSeq,
          omittedMessageIds: command.omittedMessageIds ?? [],
          renderedText: command.renderedText,
          deliveryStatus: command.deliveryStatus ?? "pending",
          createdAt: now(),
        })
        this.insert("context_handoffs", {
          id: contextHandoff.id,
          workspace_id: contextHandoff.workspaceId,
          thread_id: contextHandoff.threadId,
          target_agent_profile_id: contextHandoff.targetAgentProfileId,
          target_acp_session_id: contextHandoff.targetAcpSessionId ?? null,
          base_acp_session_id: contextHandoff.baseAcpSessionId ?? null,
          strategy: contextHandoff.strategy,
          version: contextHandoff.version,
          covered_from_seq: contextHandoff.coveredFromSeq,
          covered_to_seq: contextHandoff.coveredToSeq,
          omitted_message_ids: jstr(contextHandoff.omittedMessageIds) ?? "[]",
          rendered_text: contextHandoff.renderedText,
          delivery_status: contextHandoff.deliveryStatus,
          created_at: contextHandoff.createdAt,
        })
        const events = [
          this.event("context_handoff.recorded", contextHandoff.workspaceId, {
            contextHandoff,
          }),
        ]
        if (
          contextHandoff.deliveryStatus === "pending" &&
          (contextHandoff.strategy === "provider_switch_delta" ||
            contextHandoff.strategy === "full_summary")
        ) {
          const superseded = this.sql(
            `UPDATE context_handoffs
                SET delivery_status = 'superseded', superseded_by_id = ?
              WHERE thread_id = ? AND target_agent_profile_id = ? AND id <> ?
                AND delivery_status = 'pending'
                AND strategy IN ('provider_switch_delta', 'full_summary')
              RETURNING *`,
          ).all(contextHandoff.id, thread.id, targetAgent.id, contextHandoff.id)
          for (const row of superseded) {
            events.push(
              this.event("context_handoff.updated", thread.workspaceId, {
                contextHandoff: mapContextHandoff(row),
              }),
            )
          }
        }
        return {
          value: contextHandoff,
          events,
          effects: this.effectsOf(command),
        }
      }
      case "context_handoff.markDelivered": {
        const row = this.sql(
          `UPDATE context_handoffs
              SET delivery_status = 'delivered',
                  target_acp_session_id = COALESCE(?, target_acp_session_id),
                  delivered_turn_id = ?
            WHERE id = ? AND delivery_status = 'pending'
            RETURNING *`,
        ).get(
          command.targetAcpSessionId ?? null,
          command.deliveredTurnId ?? null,
          command.id,
        )
        if (!row) {
          return {
            value: this.mustContextHandoff(command.id),
            events: [],
            effects: [],
          }
        }
        const contextHandoff = mapContextHandoff(row)
        return {
          value: contextHandoff,
          events: [
            this.event("context_handoff.updated", contextHandoff.workspaceId, {
              contextHandoff,
            }),
          ],
          effects: this.effectsOf(command),
        }
      }
    }
  }

  // -------------------------------------------------------------------------
  // Shared helpers
  // -------------------------------------------------------------------------

  // A turn may have several parallel permission requests. Commit the
  // projection with the gate so observers never resume on a partial approval.
  private syncPermissionWait(gate: DecisionGate): StoreDomainEvent[] {
    if (gate.kind !== "permission" || !gate.turnId) return []
    const turn = this.mustTurn(gate.turnId)
    if (turn.threadId !== gate.threadId)
      throw new Error("gate turn belongs to a different thread")
    if (turn.status !== "running" && turn.status !== "waiting_gate") return []
    const pending = this.sql(
      "SELECT 1 FROM decision_gates WHERE turn_id = ? AND kind = 'permission' AND status = 'pending' LIMIT 1",
    ).get(turn.id)
    const status = pending ? "waiting_gate" : "running"
    if (turn.status === status) return []
    this.sql("UPDATE turns SET status = ? WHERE id = ?").run(status, turn.id)
    this.sql(
      "UPDATE member_sessions SET status = ?, updated_at = ? WHERE id = ?",
    ).run(status, now(), turn.memberSessionId)
    return [
      this.event("turn.updated", gate.workspaceId, {
        turn: { ...turn, status },
      }),
      this.event("member_session.upserted", gate.workspaceId, {
        memberSession: this.mustMemberSession(turn.memberSessionId),
      }),
    ]
  }

  private effectsOf(command: StoreCommand): OutboxRecord[] {
    return (command.effects ?? []).map((effect) => ({
      id: randomUUID(),
      lane: effect.lane,
      kind: effect.kind,
      payload: effect.payload,
    }))
  }

  private event(
    type: StoreDomainEvent["type"],
    workspaceId: string,
    payload: Record<string, unknown>,
  ): StoreDomainEvent {
    const id = randomUUID()
    const createdAt = now()
    const { lastInsertRowid } = this.sql(
      "INSERT INTO domain_events (id, type, workspace_id, created_at) VALUES (?, ?, ?, ?)",
    ).run(id, type, workspaceId, createdAt)
    return StoreDomainEventSchema.parse({
      id,
      seq: Number(lastInsertRowid),
      workspaceId,
      createdAt,
      type,
      payload,
    })
  }

  private insert(
    table: string,
    row: Record<string, string | number | null>,
  ): void {
    const keys = Object.keys(row)
    const columns = keys.join(", ")
    const placeholders = keys.map(() => "?").join(", ")
    this.sql(`INSERT INTO ${table} (${columns}) VALUES (${placeholders})`).run(
      ...keys.map((key) => row[key]),
    )
  }

  private insertMembers(channelId: string, agentIds: string[]): void {
    for (const agentId of agentIds) {
      this.sql(
        "INSERT OR IGNORE INTO channel_members (channel_id, agent_id) VALUES (?, ?)",
      ).run(channelId, agentId)
    }
  }

  private detachDestination(thread: Thread, task: DelegatedTask) {
    const workspaceId = task.targetWorkspaceId
    // ON DELETE SET NULL turns a deleted target into an in-place detach.
    if (!workspaceId || workspaceId === thread.workspaceId) return
    if (!isProjectWorkspace(this.mustWorkspace(workspaceId))) return

    const agent = this.mustAgent(
      thread.activeAgentProfileId ?? task.targetAgentProfileId,
    )
    const { providerId } = agent
    let leadAgentId = agent.id
    if (
      !isAgentAvailable(agent, workspaceId) ||
      (isEngineAgent(agent) && agent.workspaceId)
    ) {
      // An assignment's restricted policy must never overwrite existing
      // global engine settings when promoting a scoped worker.
      leadAgentId = `engine:${providerId}`
      if (
        !this.sql("SELECT 1 FROM agent_profiles WHERE id = ?").get(leadAgentId)
      )
        leadAgentId = this.dispatch<AgentProfile>({
          type: "agent.ensureEngine",
          providerId,
          canonical: true,
        }).value.id
    }
    return this.dispatch<Channel>({
      type: "channel.create",
      workspaceId,
      kind: "dm",
      name: thread.title?.trim() || "Detached",
      leadAgentId,
      memberAgentIds: [leadAgentId],
    }).value
  }

  private moveDetachedRecords(channel: Channel, events: StoreDomainEvent[]) {
    // The new DM contains exactly the moved subtree. Reuse that membership
    // rather than binding a variable number of descendant IDs per statement.
    const { workspaceId, id } = channel
    const subtree = "(SELECT id FROM threads WHERE channel_id = ?)"
    const move = (table: string, owner = "thread_id") =>
      this.sql(`UPDATE ${table} SET workspace_id = ?
        WHERE ${owner} IN ${subtree} RETURNING *`).all(workspaceId, id)

    for (const row of this.sql(`UPDATE worktrees SET workspace_id = ?
      WHERE id IN (SELECT worktree_id FROM threads WHERE channel_id = ?)
      RETURNING *`).all(workspaceId, id))
      events.push(
        this.event("worktree.updated", workspaceId, {
          worktree: mapWorktree(row),
        }),
      )
    for (const row of move("decision_gates"))
      events.push(
        this.event("decision_gate.updated", workspaceId, {
          gate: mapGate(row),
        }),
      )
    for (const row of move("artifacts"))
      events.push(
        this.event("artifact.updated", workspaceId, {
          artifactRef: mapArtifact(row),
        }),
      )
    for (const row of move("context_handoffs"))
      events.push(
        this.event("context_handoff.updated", workspaceId, {
          contextHandoff: mapContextHandoff(row),
        }),
      )
    for (const row of move("delegated_tasks", "parent_thread_id"))
      events.push(
        this.event("delegated_task.updated", workspaceId, {
          delegatedTask: mapDelegatedTask(row),
        }),
      )
    for (const row of move("delegated_questions", "parent_thread_id"))
      events.push(
        this.event("delegated_question.updated", workspaceId, {
          delegatedQuestion: mapDelegatedQuestion(row),
        }),
      )
  }

  private reparentThreads(worktreeId: string, workspaceId: string) {
    return this.sql(
      `UPDATE threads
         SET origin_cwd = COALESCE(
               origin_cwd,
               (SELECT path FROM worktrees WHERE id = ?1)
             ),
             repo_path = (SELECT root_path FROM workspaces WHERE id = ?2),
             worktree_id = NULL
       WHERE id IN (${worktreeThreads}) AND workspace_id = ?2 RETURNING *`,
    )
      .all(worktreeId, workspaceId)
      .map((row) =>
        this.event("thread.updated", workspaceId, { thread: mapThread(row) }),
      )
  }

  /**
   * Mirror of `reparentThreads`: binding points the thread at the worktree
   * (`worktreeId` set, `repoPath` follows the worktree path), so the bind →
   * remove round-trip is symmetric — removal later fills `originCwd` from
   * the worktree path via COALESCE and returns `repoPath` to the workspace
   * root.
   */
  private bindThreadWorktree(threadId: string, worktree: Worktree): Thread {
    this.sql(
      `UPDATE threads
         SET repo_path = ?2,
             worktree_id = ?3
       WHERE id = ?1`,
    ).run(threadId, worktree.path, worktree.id)
    return this.mustThread(threadId)
  }

  private appendTurnEvent(
    turnId: string,
    input: { parentId?: string; kind: TurnEvent["kind"]; payload?: unknown },
  ): TurnEvent {
    const sequence = Number(
      (
        this.sql(
          "SELECT COALESCE(MAX(sequence), -1) + 1 AS next FROM turn_events WHERE turn_id = ?",
        ).get(turnId) as Row
      ).next,
    )
    const event = TurnEventSchema.parse({
      id: randomUUID(),
      turnId,
      parentId: input.parentId,
      sequence,
      kind: input.kind,
      payload: input.payload,
      createdAt: now(),
    })
    this.insert("turn_events", {
      id: event.id,
      turn_id: event.turnId,
      parent_id: event.parentId ?? null,
      sequence: event.sequence,
      kind: event.kind,
      payload: jstr(event.payload) ?? "null",
      created_at: event.createdAt,
    })
    return event
  }

  private mustNotFinished(turn: Turn): void {
    if (["completed", "failed", "cancelled"].includes(turn.status)) {
      throw new Error(`turn already finished (${turn.status})`)
    }
  }

  private validateBotConfig(botConfig: AgentProfile["botConfig"]) {
    if (!botConfig) return
    for (const id of botConfig.allowedWorkspaceIds ?? [])
      this.validateProject(id)
    const id = botConfig.defaultWorkspaceId
    this.validateProject(id)
    if (id && !isProjectAllowedForBot({ kind: "role", botConfig }, id))
      throw new Error(`Bot does not have access to default project ${id}`)
  }

  private mustBot(id: string) {
    const agent = this.mustAgent(id)
    if (!isBotProfile(agent) || agent.archivedAt)
      throw new Error("Expected an active Bot")
    return agent
  }

  private validateProject(id?: string): void {
    if (id && !isProjectWorkspace(this.mustWorkspace(id))) {
      throw new Error(`workspace ${id} must be a project`)
    }
  }

  private mustWorkspace(id: string): Workspace {
    const row = this.sql("SELECT * FROM workspaces WHERE id = ?").get(id)
    if (!row) {
      throw new Error(`workspace ${id} not found`)
    }
    return mapWorkspace(row as Row)
  }

  private mustAgent(id: string): AgentProfile {
    const row = this.sql("SELECT * FROM agent_profiles WHERE id = ?").get(id)
    if (!row) {
      throw new Error(`agent profile ${id} not found`)
    }
    return mapAgent(row as Row)
  }

  requireAvailableAgent(id: string, workspaceId: string): AgentProfile {
    const agent = this.mustAgent(id)
    if (!isAgentAvailable(agent, workspaceId))
      throw new Error(
        `Agent ${id} is archived or unavailable in this workspace`,
      )
    return agent
  }

  private requireSelectableAgent(id: string, workspaceId: string) {
    const agent = this.requireAvailableAgent(id, workspaceId)
    if (isEngineAgent(agent) && agent.workspaceId)
      throw new Error(
        "Delegation engine identities cannot be selected as agents",
      )
    return agent
  }

  private mustChannel(id: string): Channel {
    const row = this.sql("SELECT * FROM channels WHERE id = ?").get(id)
    if (!row) {
      throw new Error(`channel ${id} not found`)
    }
    const members = this.sql(
      "SELECT agent_id FROM channel_members WHERE channel_id = ? ORDER BY agent_id",
    )
      .all(id)
      .map((member) => String((member as Row).agent_id))
    return mapChannel(row as Row, members)
  }

  private mustThread(id: string): Thread {
    const row = this.sql("SELECT * FROM threads WHERE id = ?").get(id)
    if (!row) {
      throw new Error(`thread ${id} not found`)
    }
    return mapThread(row as Row)
  }

  private mustMemberSession(id: string): MemberSession {
    const row = this.sql("SELECT * FROM member_sessions WHERE id = ?").get(id)
    if (!row) {
      throw new Error(`member session ${id} not found`)
    }
    return mapMemberSession(row as Row)
  }

  private mustTurn(id: string): Turn {
    const row = this.sql("SELECT * FROM turns WHERE id = ?").get(id)
    if (!row) {
      throw new Error(`turn ${id} not found`)
    }
    return mapTurn(row as Row)
  }

  private mustGate(id: string): DecisionGate {
    const row = this.sql("SELECT * FROM decision_gates WHERE id = ?").get(id)
    if (!row) {
      throw new Error(`gate ${id} not found`)
    }
    return mapGate(row as Row)
  }

  private mustWorktree(id: string): Worktree {
    const row = this.sql("SELECT * FROM worktrees WHERE id = ?").get(id)
    if (!row) {
      throw new Error(`worktree ${id} not found`)
    }
    return mapWorktree(row as Row)
  }

  private mustActiveWorktree(id: string): Worktree {
    const worktree = this.mustWorktree(id)
    if (worktree.status !== "active") {
      throw new Error(`worktree ${id} is not active`)
    }
    return worktree
  }

  private mustDelegatedTask(id: string): DelegatedTask {
    const row = this.sql("SELECT * FROM delegated_tasks WHERE id = ?").get(id)
    if (!row) {
      throw new Error(`delegated task ${id} not found`)
    }
    return mapDelegatedTask(row as Row)
  }

  private mustDelegatedQuestion(id: string): DelegatedQuestion {
    const row = this.sql("SELECT * FROM delegated_questions WHERE id = ?").get(
      id,
    )
    if (!row) {
      throw new Error(`delegated question ${id} not found`)
    }
    return mapDelegatedQuestion(row as Row)
  }

  private mustContextHandoff(id: string): ContextHandoff {
    const row = this.sql("SELECT * FROM context_handoffs WHERE id = ?").get(id)
    if (!row) {
      throw new Error(`context handoff ${id} not found`)
    }
    return mapContextHandoff(row as Row)
  }
}
