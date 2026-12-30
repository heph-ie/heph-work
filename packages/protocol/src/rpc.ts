import { z } from "zod"
import type {
  Channel,
  Message,
  Thread,
  Turn,
  TurnEvent,
  Workspace,
} from "./entities.js"
import { type BotSuggestion, MemoryEntrySchema } from "./memory.js"

export const BotOpenHomeInputSchema = z.object({
  agentId: z.string().min(1),
})
export const BotNewChatInputSchema = BotOpenHomeInputSchema.extend({
  title: z.string().trim().min(1).optional(),
})
export const AgentSetPinnedInputSchema = BotOpenHomeInputSchema.extend({
  pinned: z.boolean(),
})
export interface BotHomeResult {
  workspace: Workspace
  channel: Channel
  thread: Thread
  threads: Thread[]
}

const memoryTarget = MemoryEntrySchema.pick({
  scope: true,
  agentProfileId: true,
  workspaceId: true,
})
  .strict()
  .refine(
    ({ scope, agentProfileId, workspaceId }) =>
      scope === "bot"
        ? !!agentProfileId && !workspaceId
        : !!workspaceId && !agentProfileId,
    "Provide exactly one matching Bot or project ID",
  )

export const MemoryListInputSchema = memoryTarget.safeExtend({
  includeForgotten: z.boolean().optional(),
})
export const MemorySaveInputSchema = memoryTarget.safeExtend({
  id: MemoryEntrySchema.shape.id.optional(),
  category: MemoryEntrySchema.shape.category.optional(),
  title: MemoryEntrySchema.shape.title,
  body: MemoryEntrySchema.shape.body,
})
export const BotSuggestionsListInputSchema = z.strictObject({
  agentProfileId: z.string().min(1).optional(),
  includeResolved: z.boolean().optional(),
})
export const BotSuggestionActionInputSchema = z.strictObject({
  suggestionId: z.string().min(1),
})
export interface BotSuggestionStartResult {
  suggestion: BotSuggestion
  channelId: string
  threadId: string
}

/**
 * Content blocks accepted in prompts and message attachments over RPC.
 * Image blocks only ever carry `file://` URIs pointing at daemon-side
 * uploads; converting them into ACP wire blocks (base64 hydration) is
 * owned by the ACP runtime, never by the RPC layer.
 */
export const PromptBlockSchema = z.discriminatedUnion("type", [
  z
    .object({
      type: z.literal("text"),
      text: z.string(),
    })
    .strict(),
  z
    .object({
      type: z.literal("image"),
      uri: z.string().refine((uri) => uri.startsWith("file://"), {
        message:
          "image blocks must reference file:// URIs; inline base64 is forbidden over RPC",
      }),
      mimeType: z.string().optional(),
    })
    .strict(),
  z
    .object({
      type: z.literal("resource_link"),
      uri: z.string().min(1),
      name: z.string().optional(),
    })
    .strict(),
])
export type PromptBlock = z.infer<typeof PromptBlockSchema>

export const RpcRequestSchema = z.object({
  id: z.union([z.string(), z.number()]),
  method: z.string().min(1),
  params: z.unknown().optional(),
})
export type RpcRequest = z.infer<typeof RpcRequestSchema>

export interface TurnEventSummary {
  turnId: string
  eventCount: number
  kinds: TurnEvent["kind"][]
  toolCount: number
}

export const TurnEventsInputSchema = z.object({
  threadId: z.string().min(1),
  turnIds: z.array(z.string().min(1)).max(1000).optional(),
  afterSequence: z.number().int().nonnegative().default(0),
  limit: z.number().int().min(1).max(4096).default(1024),
  maxBytes: z
    .number()
    .int()
    .min(1)
    .max(1024 * 1024)
    .default(256 * 1024),
})
export type TurnEventsInput = z.infer<typeof TurnEventsInputSchema>

export interface TurnEventsPage {
  daemonInstanceId: string
  snapshotSeq: number
  /** One indivisible event larger than maxBytes travels alone. */
  events: TurnEvent[]
  hasMore: boolean
  /** Opaque cursor. Resume with the same threadId and turnIds. */
  nextAfterSequence: number
}

export const RpcResponseSchema = z
  .object({
    id: z.union([z.string(), z.number()]),
    result: z.unknown().optional(),
    error: z
      .object({
        code: z.number().int(),
        message: z.string(),
        data: z.unknown().optional(),
      })
      .optional(),
  })
  .refine((res) => (res.result === undefined) !== (res.error === undefined), {
    message: "exactly one of result or error must be present",
  })
export type RpcResponse = z.infer<typeof RpcResponseSchema>

/**
 * Broadcast envelope for the daemon event stream (`GET /api/events`).
 * `seq` is per-daemon monotonic so clients can detect gaps and resume.
 * Shell PTY frames are NOT carried here; they use the dedicated PTY
 * channel.
 */
export const DaemonEventEnvelopeSchema = z.object({
  id: z.string().min(1),
  seq: z.number().int().min(1),
  type: z.string().min(1),
  workspaceId: z.string().min(1),
  threadId: z.string().min(1).optional(),
  turnId: z.string().min(1).optional(),
  createdAt: z.string(),
  payload: z.unknown(),
})
export type DaemonEventEnvelope = z.infer<typeof DaemonEventEnvelopeSchema>

export type PostHumanMessageResult = {
  messageId: string
  message?: Message
  delivery?: import("./delivery.js").MessageDelivery
  dispatchedTurns: Turn[]
  spawnedChildThreads: Thread[]
  failedDelegationTargetIds?: string[]
} & (
  | { outcome: "dispatched"; queued: false; turnId: string }
  | { outcome: "queued"; queued: true; turnId?: never }
  | { outcome: "noted"; queued: false; turnId?: string }
  | { outcome: "steered"; queued: false; turnId?: string }
)

export const GitTransportCodeSchema = z.enum([
  "ACCOUNT_AMBIGUOUS",
  "ACCOUNT_MISSING",
  "AUTH_INVALID",
  "SECRET_UNAVAILABLE",
  "NON_FAST_FORWARD",
  "INVALID_REMOTE",
  "REMOTE_REWRITTEN",
  "TIMEOUT",
  "CANCELLED",
  "GIT_FAILED",
])

export type GitTransportCode = z.infer<typeof GitTransportCodeSchema>
export type GitSyncCode = GitTransportCode | "STALE_REVIEW" | "UNKNOWN_REMOTE"
