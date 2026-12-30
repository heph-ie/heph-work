import { z } from "zod"
import { ExecutionConfigSchema } from "./automation.js"

const id = z.string().min(1)
export const ExplicitDelegationTargetSchema = z.discriminatedUnion("kind", [
  z.object({
    kind: z.literal("agent"),
    agentProfileId: id,
    label: id.optional(),
  }),
  z.object({ kind: z.literal("engine"), providerId: id, label: id.optional() }),
])
export type ExplicitDelegationTarget = z.infer<
  typeof ExplicitDelegationTargetSchema
>

export const ExplicitDelegationTargetsSchema = z
  .array(ExplicitDelegationTargetSchema)
  .max(16)
  .transform((targets) => {
    const seen = new Set<string>()
    return targets.filter((target) => {
      const key =
        target.kind === "agent"
          ? `agent:${target.agentProfileId}`
          : `engine:${target.providerId}`
      if (seen.has(key)) return false
      seen.add(key)
      return true
    })
  })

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
  targetWorkspaceId: id.optional(),
  delegationTargets: ExplicitDelegationTargetsSchema.optional(),
  mentionedAgentIds: z.array(id).optional(),
  requireApproval: z.boolean().optional(),
  requestId: id,
  errorMessage: z.string().optional(),
  createdAt: z.string(),
  updatedAt: z.string(),
})
export type MessageDelivery = z.infer<typeof MessageDeliverySchema>
