import { z } from "zod"
import type { Message, Thread, Turn } from "./entities.js"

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
