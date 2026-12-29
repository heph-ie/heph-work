import { z } from "zod"

const count = z.int().nonnegative()
const id = z.string().min(1)
export const UsageAggregateInputSchema = z.strictObject({
  workspaceId: id.optional(),
  sinceIso: z.iso.datetime({ offset: true }).optional(),
})
export type UsageAggregateInput = z.infer<typeof UsageAggregateInputSchema>

export const UsageAggregateRowSchema = z.object({
  inputTokens: count,
  outputTokens: count,
  cacheReadTokens: count,
  cacheWriteTokens: count,
  turnCount: count,
})
export type UsageAggregateRow = z.infer<typeof UsageAggregateRowSchema>

const workspace = { workspaceId: id, workspaceName: z.string() }
export const UsageAggregateResultSchema = z.object({
  totals: UsageAggregateRowSchema.extend({
    totalTokens: count,
    durationMs: count,
  }),
  byDay: z.array(UsageAggregateRowSchema.extend({ date: z.iso.date() })),
  byWorkspace: z.array(UsageAggregateRowSchema.extend(workspace)),
  byAgent: z.array(
    UsageAggregateRowSchema.extend({
      agentProfileId: id,
      agentName: z.string(),
      providerId: id,
      modelId: id.optional(),
    }),
  ),
  topThreads: z
    .array(
      UsageAggregateRowSchema.omit({
        cacheReadTokens: true,
        cacheWriteTokens: true,
      }).extend({
        ...workspace,
        threadId: id,
        channelId: id,
        title: z.string(),
        totalTokens: count,
        lastActivityAt: z.string(),
      }),
    )
    .max(20),
})
export type UsageAggregateResult = z.infer<typeof UsageAggregateResultSchema>
