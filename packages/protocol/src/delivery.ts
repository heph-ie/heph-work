import { z } from "zod"
import { ExecutionConfigSchema } from "./automation.js"

const id = z.string().min(1)
export const MessageDeliverySchema = z.object({
  id,
  threadId: id,
  channelId: id,
  messageId: id.optional(),
  agentProfileId: id.optional(),
  turnId: id.optional(),
  kind: z.enum(["queue", "note", "steer"]),
  status: z.enum([
    "queued",
    "paused",
    "claimed",
    "dispatched",
    "fetched",
    "expired",
    "cancelled",
    "failed",
  ]),
  revision: z.int().positive(),
  position: z.int().nonnegative(),
  body: id,
  attachments: z.array(id).optional(),
  executionConfig: ExecutionConfigSchema.optional(),
  authorName: z.string().optional(),
  origin: z
    .discriminatedUnion("kind", [
      z.object({ kind: z.literal("human") }),
      z.object({
        kind: z.enum(["automation", "todo"]),
        sourceId: id,
        createdByAgentId: id.optional(),
      }),
    ])
    .optional(),
  /** Explicit API recipients survive edits. Body mentions are recalculated. */
  pinnedAgentIds: z.array(id).optional(),
  mentionedAgentIds: z.array(id).optional(),
  requireApproval: z.boolean().optional(),
  requestId: id,
  errorMessage: z.string().optional(),
  createdAt: z.string(),
  updatedAt: z.string(),
})
export type MessageDelivery = z.infer<typeof MessageDeliverySchema>
