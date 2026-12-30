import { z } from "zod"
import { ExecutionConfigSchema } from "./automation.js"
import { ExplicitDelegationTargetsSchema } from "./delivery.js"
import { PromptBlockSchema } from "./rpc.js"

export const PermissionPolicySchema = z.enum([
  "readonly",
  "ask",
  "accept_edits",
  "full_access",
])
export type PermissionPolicy = z.infer<typeof PermissionPolicySchema>

export const HostToolsPolicySchema = z.enum(["host", "agent"])
export type HostToolsPolicy = z.infer<typeof HostToolsPolicySchema>

export const WorkspaceKindSchema = z.enum(["project", "bot_home"])
export const WorkspaceSchema = z.object({
  kind: WorkspaceKindSchema.default("project"),
  botAgentId: z.string().min(1).optional(),
  id: z.string().min(1),
  name: z.string().min(1),
  rootPath: z.string().min(1),
  createdAt: z.string(),
})
export type Workspace = z.infer<typeof WorkspaceSchema>

export function isProjectWorkspace(ws?: Pick<Workspace, "kind">): boolean {
  return ws?.kind !== "bot_home"
}

// Stable identity also lets workspace-scoped Bots access their own Home
// without granting them access to any other workspace.
export function botHomeWorkspaceId(agentId: string) {
  return `bot-home-${agentId}`
}

export const MorandiAvatarToneSchema = z.enum([
  "violet",
  "blush",
  "almond",
  "parchment",
  "teal",
  "moss",
  "steel",
  "greige",
])
export type MorandiAvatarTone = z.infer<typeof MorandiAvatarToneSchema>

export const AgentAvatarSchema = z.discriminatedUnion("kind", [
  z.object({
    kind: z.literal("notionists"),
    seed: z.string().min(1).max(120),
    bgTone: MorandiAvatarToneSchema,
  }),
  z.object({
    kind: z.literal("uploaded"),
    avatarId: z.string().regex(/^[a-f0-9]{32}$/),
    mimeType: z.enum([
      "image/png",
      "image/jpeg",
      "image/webp",
      "image/svg+xml",
    ]),
    bgTone: MorandiAvatarToneSchema.optional(),
  }),
])
export type AgentAvatar = z.infer<typeof AgentAvatarSchema>

export const BotWorkerConfigSchema = z.object({
  providerId: z.string().trim().min(1),
  model: ExecutionConfigSchema.shape.model,
  configOptions: ExecutionConfigSchema.shape.configOptions,
  permissionPolicy: PermissionPolicySchema.optional(),
})
export type BotWorkerConfig = z.infer<typeof BotWorkerConfigSchema>

export const BotProjectAccessSchema = z.enum(["all", "selected", "none"])
export type BotProjectAccess = z.infer<typeof BotProjectAccessSchema>

export const BotQuietHoursSchema = z.object({
  start: z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/),
  end: z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/),
  timezone: z.string().trim().min(1).max(128).optional(),
})
export type BotQuietHours = z.infer<typeof BotQuietHoursSchema>

export const BotCheckInConfigSchema = z.object({
  enabled: z.boolean().default(false),
  intervalMinutes: z.number().int().min(15).max(1440).default(60),
  quietHours: BotQuietHoursSchema.optional(),
})
export type BotCheckInConfig = z.infer<typeof BotCheckInConfigSchema>

export const BotConfigSchema = z.object({
  codeWork: z.enum(["self", "workers"]).default("self"),
  worker: BotWorkerConfigSchema.optional(),
  defaultWorkspaceId: z.string().min(1).optional(),
  skillNames: z
    .array(z.string().trim().min(1))
    .max(32)
    .transform((names) => (names.length ? [...new Set(names)] : undefined))
    .optional(),
  projectAccess: BotProjectAccessSchema.default("all"),
  allowedWorkspaceIds: z
    .array(z.string().min(1))
    .max(64)
    .transform((ids) => (ids.length ? [...new Set(ids)] : undefined))
    .optional(),
  memoryEnabled: z.boolean().default(false),
  checkIns: BotCheckInConfigSchema.optional(),
})
export type BotConfig = z.infer<typeof BotConfigSchema>

export const AgentProfileSchema = z.object({
  pinnedAt: z.string().optional(),
  botConfig: BotConfigSchema.optional(),
  id: z.string().min(1),
  kind: z.enum(["engine", "role"]).default("role"),
  workspaceId: z.string().min(1).nullish(),
  defaultModel: ExecutionConfigSchema.shape.model,
  defaultConfigOptions: ExecutionConfigSchema.shape.configOptions,
  name: z.string().min(1),
  providerId: z.string().min(1),
  description: z.string().optional(),
  systemPrompt: z.string().optional(),
  avatar: AgentAvatarSchema.optional(),
  permissionPolicy: PermissionPolicySchema,
  hostToolsPolicy: HostToolsPolicySchema.optional(),
  createdAt: z.string(),
  updatedAt: z.string().optional(),
  archivedAt: z.string().optional(),
})
export type AgentProfile = z.infer<typeof AgentProfileSchema>

export function isBotProfile(agent?: Pick<AgentProfile, "kind">): boolean {
  return agent?.kind !== "engine"
}

export function isProjectAllowedForBot(
  agent: Pick<AgentProfile, "kind" | "botConfig"> | undefined,
  workspaceId: string,
): boolean {
  if (!isBotProfile(agent)) return true
  const config = agent?.botConfig
  if (config?.projectAccess === "selected") {
    return config.allowedWorkspaceIds?.includes(workspaceId) ?? false
  }
  return config?.projectAccess !== "none"
}

export function isEngineAgent(agent?: Pick<AgentProfile, "kind">): boolean {
  return agent?.kind === "engine"
}

export function isAgentAvailable(
  agent: AgentProfile | undefined,
  workspaceId: string,
): agent is AgentProfile {
  return (
    agent !== undefined &&
    agent.archivedAt === undefined &&
    (agent.workspaceId == null ||
      agent.workspaceId === workspaceId ||
      (isBotProfile(agent) && workspaceId === botHomeWorkspaceId(agent.id)))
  )
}

export const AgentCreateSchema = AgentProfileSchema.omit({
  kind: true,
  pinnedAt: true,
  id: true,
  createdAt: true,
  updatedAt: true,
  archivedAt: true,
}).extend({
  workspaceId: z.string().min(1).optional(),
  name: z.string().trim().min(1),
  providerId: z.string().trim().min(1),
  permissionPolicy: PermissionPolicySchema.optional(),
  defaultModel: ExecutionConfigSchema.shape.model.nullable(),
})
export const AgentPatchSchema = AgentCreateSchema.omit({
  workspaceId: true,
}).partial()

const engineNames = new Map([
  ["claude-code", "Claude Code"],
  ["codex", "Codex"],
  ["opencode", "OpenCode"],
  ["pi", "Pi"],
  ["antigravity", "Antigravity"],
])

export function engineLabel({ id, label }: { id: string; label?: string }) {
  return engineNames.get(id) ?? (label?.trim() || id)
}

export const EngineDefaultsSchema = AgentCreateSchema.pick({
  defaultModel: true,
  defaultConfigOptions: true,
  permissionPolicy: true,
  hostToolsPolicy: true,
})

// Project only selection and execution metadata from a runtime probe.
export const EngineProbeSchema = EngineDefaultsSchema.extend({
  id: z.string().trim().min(1).max(256),
  label: z.string().trim().min(1),
  available: z.boolean(),
  enabled: z.boolean().optional(),
})

export const ThreadOriginSchema = z.object({
  kind: z.enum(["human", "automation", "todo", "import"]),
  sourceId: z.string().min(1).optional(),
  attemptId: z.string().min(1).optional(),
})
export type ThreadOrigin = z.infer<typeof ThreadOriginSchema>
const organization = {
  origin: ThreadOriginSchema.optional(),
  pinnedAt: z.string().optional(),
  archivedAt: z.string().optional(),
  lastReadSeq: z.number().int().nonnegative().optional(),
}
export const ThreadRuntimeHoldSchema = z.object({
  threadId: z.string().min(1),
  agentProfileId: z.string().min(1),
  handleId: z.string().min(1),
  heldSince: z.string(),
  backgroundTaskCount: z.number().int().nonnegative(),
  reason: z.string().optional(),
})
export type ThreadRuntimeHold = z.infer<typeof ThreadRuntimeHoldSchema>
export const ProviderSubagentSchema = z.object({
  origin: z.literal("provider").optional(),
  id: z.string().min(1),
  parentThreadId: z.string().min(1),
  parentTurnId: z.string().min(1),
  toolCallId: z.string().optional(),
  title: z.string(),
  description: z.string().optional(),
  status: z.enum(["running", "completed", "failed", "cancelled"]),
  startedAt: z.string(),
  updatedAt: z.string(),
  summary: z.string().optional(),
})
export type ProviderSubagent = z.infer<typeof ProviderSubagentSchema>
export const ChannelSchema = z
  .object({
    id: z.string().min(1),
    workspaceId: z.string().min(1),
    ...organization,
    kind: z.enum(["dm", "channel"]),
    name: z.string().min(1),
    leadAgentId: z.string().min(1),
    memberAgentIds: z.array(z.string().min(1)).min(1),
    maxAutoHops: z.number().int().min(0).default(5),
  })
  .refine((channel) => channel.memberAgentIds.includes(channel.leadAgentId), {
    message: "leadAgentId must be a member of memberAgentIds",
  })
export type Channel = z.infer<typeof ChannelSchema>

export const ThreadSchema = z.object({
  ...organization,
  id: z.string().min(1),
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
  createdAt: z.string(),
})
export type Thread = z.infer<typeof ThreadSchema>

export const ContextUsageSchema = z.object({
  used: z.number().int().nonnegative(),
  size: z.number().int().positive().optional(),
})
export type ContextUsage = z.infer<typeof ContextUsageSchema>

export const MemberSessionSchema = z.object({
  id: z.string().min(1),
  threadId: z.string().min(1),
  agentProfileId: z.string().min(1),
  acpSessionId: z.string().min(1).optional(),
  status: z.enum(["idle", "running", "waiting_gate", "stopped", "error"]),
  lastSeenSequence: z.number().int().min(0).default(0),
  stoppedThroughSequence: z.number().int().min(0).default(0),
  pendingForkPrefix: z.string().optional(),
  needsSessionReset: z.boolean().optional(),
  contextUsage: ContextUsageSchema.extend({ updatedAt: z.string() }).optional(),
  appliedPersonaHash: z.string().optional(),
  createdAt: z.string(),
  updatedAt: z.string(),
})
export type MemberSession = z.infer<typeof MemberSessionSchema>

export const DelegatedTaskIsolationSchema = z.enum(["shared", "worktree"])
export type DelegatedTaskIsolation = z.infer<
  typeof DelegatedTaskIsolationSchema
>

export const ContextHandoffStrategySchema = z.enum([
  "delegation_bundle",
  "provider_switch_delta",
  "full_summary",
  "fork_delta",
])
export type ContextHandoffStrategy = z.infer<
  typeof ContextHandoffStrategySchema
>

const noticeId = z.string().min(1)
const delegationNoticeFields = {
  taskId: noticeId,
  childThreadId: noticeId,
  title: z.string(),
}
export const MessageNoticeSchema = z.discriminatedUnion("kind", [
  z.object({
    kind: z.literal("fork_created"),
    childThreadId: noticeId,
    childTitle: z.string().optional(),
    sourceTurnId: noticeId,
    inheritedEventCount: z.number().int().nonnegative(),
  }),
  z.object({
    kind: z.literal("fork_merged"),
    sourceThreadId: noticeId,
    sourceTitle: z.string().optional(),
    targetThreadId: noticeId,
    handoffId: noticeId.optional(),
    summary: z.string().optional(),
    hasDelta: z.boolean(),
  }),
  z.object({
    kind: z.literal("gate_resolved"),
    gateId: noticeId,
    gateKind: z.enum(["permission", "question"]),
    outcome: z.enum(["approved", "rejected", "answered", "cancelled"]),
    summaryLabel: z.string().optional(),
  }),
  z.object({
    kind: z.literal("delegation_started"),
    ...delegationNoticeFields,
    targetAgentProfileId: noticeId,
    targetAgentName: z.string(),
    isolation: DelegatedTaskIsolationSchema,
    worktreeId: noticeId.optional(),
  }),
  z.object({
    kind: z.literal("delegation_settled"),
    ...delegationNoticeFields,
    status: z.enum(["completed", "failed", "cancelled"]),
    summary: z.string().optional(),
  }),
  z.object({
    kind: z.literal("delegation_question"),
    ...delegationNoticeFields,
    questionId: noticeId,
  }),
  z.object({
    kind: z.literal("context_compacted"),
    trigger: z.enum(["manual", "auto"]),
    command: z.string().min(1).optional(),
    summary: z.string().optional(),
    beforeTokens: z.number().int().nonnegative().optional(),
    afterTokens: z.number().int().nonnegative().optional(),
  }),
  z.object({
    kind: z.literal("context_handoff"),
    handoffId: noticeId.optional(),
    fromVersion: z.number().int().nonnegative().optional(),
    toVersion: z.number().int().positive(),
    strategy: ContextHandoffStrategySchema.optional(),
    preview: z.string().optional(),
  }),
])
export type MessageNotice = z.infer<typeof MessageNoticeSchema>

export const MessageSchema = z.object({
  delegationTargets: ExplicitDelegationTargetsSchema.optional(),
  executionConfig: ExecutionConfigSchema.extend({
    agentProfileId: z.string().min(1),
  }).optional(),
  id: z.string().min(1),
  threadId: z.string().min(1),
  sequence: z.number().int().min(1),
  authorType: z.enum(["human", "agent", "system", "gate_resolution"]),
  authorLabel: z.string().min(1),
  agentProfileId: z.string().min(1).optional(),
  body: z.string(),
  rootRequestId: z.string().min(1).optional(),
  hopCount: z.number().int().min(0).default(0),
  notice: MessageNoticeSchema.optional(),
  attachments: z.array(PromptBlockSchema).optional(),
  artifactIds: z.array(z.string().min(1)).optional(),
  createdAt: z.string(),
})
export type Message = z.infer<typeof MessageSchema>

export const TurnSchema = z.object({
  id: z.string().min(1),
  threadId: z.string().min(1),
  memberSessionId: z.string().min(1),
  agentProfileId: z.string().min(1),
  triggerMessageId: z.string().min(1).optional(),
  triggerSequence: z.number().int().min(0),
  status: z.enum([
    "queued",
    "running",
    "waiting_gate",
    "completed",
    "failed",
    "cancelled",
  ]),
  completedReply: z.string().optional(),
  handedOff: z.boolean().default(false),
  tokenUsage: z
    .object({
      inputTokens: z.number().int().min(0),
      outputTokens: z.number().int().min(0),
      totalTokens: z.int().nonnegative().optional(),
      cacheReadTokens: z.int().nonnegative().optional(),
      cacheWriteTokens: z.int().nonnegative().optional(),
      modelId: z.string().min(1).optional(),
    })
    .optional(),
  durationMs: z.number().int().min(0).optional(),
  artifactIds: z.array(z.string().min(1)).optional(),
  createdAt: z.string(),
  completedAt: z.string().optional(),
})
export type Turn = z.infer<typeof TurnSchema>

export const TurnEventSchema = z.object({
  id: z.string().min(1),
  turnId: z.string().min(1),
  parentId: z.string().min(1).optional(),
  sequence: z.number().int().min(0),
  kind: z.enum([
    "text_delta",
    "tool_call",
    "tool_result",
    "diff",
    "plan_step",
    "thinking",
    "error",
  ]),
  payload: z.unknown(),
  createdAt: z.string(),
})
export type TurnEvent = z.infer<typeof TurnEventSchema>

export const GateOptionSchema = z.union([
  z.string().min(1),
  z.object({
    label: z.string().min(1),
    value: z.string().min(1).optional(),
    description: z.string().optional(),
  }),
])
export type GateOption = z.infer<typeof GateOptionSchema>

export interface NormalizedGateOption {
  label: string
  value: string
  description?: string
}

/** Human-only resolution is a schema-level invariant (`resolvedBy`). */
export const DecisionGateSchema = z.object({
  id: z.string().min(1),
  workspaceId: z.string().min(1),
  threadId: z.string().min(1),
  turnId: z.string().min(1).optional(),
  kind: z.enum(["permission", "question"]),
  status: z.enum(["pending", "resolved", "cancelled"]),
  title: z.string().min(1),
  payload: z.unknown(),
  resolution: z.unknown().optional(),
  resolvedBy: z.literal("human").optional(),
  createdAt: z.string(),
  resolvedAt: z.string().optional(),
})
export type DecisionGate = z.infer<typeof DecisionGateSchema>

export const WorktreeSchema = z.object({
  id: z.string().min(1),
  workspaceId: z.string().min(1),
  repoPath: z.string().min(1),
  path: z.string().min(1),
  branch: z.string().min(1),
  baseRef: z.string().min(1).optional(),
  checkoutIdentity: z.string().min(1).optional(),
  status: z.enum(["active", "removed"]),
  createdAt: z.string(),
})
export type Worktree = z.infer<typeof WorktreeSchema>

export const ArtifactRefSchema = z.object({
  id: z.string().min(1),
  workspaceId: z.string().min(1),
  threadId: z.string().min(1),
  turnId: z.string().min(1).optional(),
  kind: z.string().min(1),
  label: z.string().min(1),
  uri: z.string().min(1),
  metadata: z.unknown().optional(),
  createdAt: z.string(),
})
export type ArtifactRef = z.infer<typeof ArtifactRefSchema>

export const DelegatedTaskStatusSchema = z.enum([
  "queued",
  "starting",
  "running",
  "waiting_question",
  "completed",
  "failed",
  "cancelled",
])
export type DelegatedTaskStatus = z.infer<typeof DelegatedTaskStatusSchema>

export const DelegatedTaskModeSchema = z.enum(["async", "wait"])
export type DelegatedTaskMode = z.infer<typeof DelegatedTaskModeSchema>

export const DelegatedTaskCompletionWakeSchema = z.enum([
  "always",
  "settled_only",
  "none",
])
export type DelegatedTaskCompletionWake = z.infer<
  typeof DelegatedTaskCompletionWakeSchema
>

export const DelegatedTaskSchema = z.object({
  targetWorkspaceId: z.string().min(1).optional(),
  origin: z.literal("heph").optional(),
  detachedAt: z.string().optional(),
  id: z.string().min(1),
  workspaceId: z.string().min(1),
  parentThreadId: z.string().min(1),
  parentTurnId: z.string().min(1).optional(),
  childThreadId: z.string().min(1),
  targetAgentProfileId: z.string().min(1),
  title: z.string().min(1),
  prompt: z.string(),
  isolation: DelegatedTaskIsolationSchema,
  mode: DelegatedTaskModeSchema,
  status: DelegatedTaskStatusSchema,
  completionWake: DelegatedTaskCompletionWakeSchema,
  permissionPolicy: PermissionPolicySchema,
  worktreeId: z.string().min(1).optional(),
  resultSummary: z.string().optional(),
  errorMessage: z.string().optional(),
  clientRequestId: z.string().min(1).optional(),
  handoffVersion: z.number().int().min(1).default(1),
  createdAt: z.string(),
  updatedAt: z.string(),
  completedAt: z.string().optional(),
})
export type DelegatedTask = z.infer<typeof DelegatedTaskSchema>

export const DelegatedQuestionStatusSchema = z.enum([
  "pending",
  "answered",
  "cancelled",
])
export type DelegatedQuestionStatus = z.infer<
  typeof DelegatedQuestionStatusSchema
>

export const DelegatedQuestionAnsweredBySchema = z.enum(["lead_agent", "human"])
export type DelegatedQuestionAnsweredBy = z.infer<
  typeof DelegatedQuestionAnsweredBySchema
>

export const DelegatedQuestionSchema = z.object({
  id: z.string().min(1),
  workspaceId: z.string().min(1),
  taskId: z.string().min(1),
  parentThreadId: z.string().min(1),
  childThreadId: z.string().min(1),
  childTurnId: z.string().min(1).optional(),
  question: z.string().min(1),
  options: z.array(GateOptionSchema).optional(),
  context: z.unknown().optional(),
  status: DelegatedQuestionStatusSchema,
  answer: z.string().optional(),
  answeredBy: DelegatedQuestionAnsweredBySchema.optional(),
  createdAt: z.string(),
  answeredAt: z.string().optional(),
})
export type DelegatedQuestion = z.infer<typeof DelegatedQuestionSchema>

export const ContextHandoffDeliveryStatusSchema = z.enum([
  "pending",
  "inline",
  "delivered",
  "superseded",
])
export type ContextHandoffDeliveryStatus = z.infer<
  typeof ContextHandoffDeliveryStatusSchema
>

export const ContextHandoffSchema = z.object({
  id: z.string().min(1),
  workspaceId: z.string().min(1),
  threadId: z.string().min(1),
  targetAgentProfileId: z.string().min(1),
  targetAcpSessionId: z.string().min(1).optional(),
  baseAcpSessionId: z.string().min(1).optional(),
  deliveredTurnId: z.string().min(1).optional(),
  supersededById: z.string().min(1).optional(),
  strategy: ContextHandoffStrategySchema,
  version: z.number().int().min(1),
  coveredFromSeq: z.number().int().min(0),
  coveredToSeq: z.number().int().min(0),
  omittedMessageIds: z.array(z.string().min(1)),
  renderedText: z.string(),
  deliveryStatus: ContextHandoffDeliveryStatusSchema,
  createdAt: z.string(),
})
export type ContextHandoff = z.infer<typeof ContextHandoffSchema>

export function isTurnExecuting(status: Turn["status"] | undefined) {
  return status === "running" || status === "waiting_gate"
}

export function isTurnUnsettled(status: Turn["status"]) {
  return status === "queued" || isTurnExecuting(status)
}

export function isTurnTerminal(status: Turn["status"]) {
  return status === "completed" || status === "failed" || status === "cancelled"
}
