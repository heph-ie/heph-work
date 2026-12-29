import type { HephStore } from "@heph/store"
import { z } from "zod"

export const historyParams = z.strictObject({
  threadId: z.string().regex(/\S/),
  limit: z.int().min(1).max(100).default(20),
  cursor: z
    .strictObject({
      beforeSequence: z.int().positive().nullable(),
      beforeTurnId: z.string().min(1).nullable(),
    })
    .optional(),
})

export function historyPage(
  store: HephStore,
  { threadId, limit, cursor }: z.output<typeof historyParams>,
) {
  // Missing cursor starts at the newest row. Null marks an exhausted stream.
  const messages =
    cursor?.beforeSequence === null
      ? []
      : store.messages.recentByThread(
          threadId,
          limit + 1,
          cursor?.beforeSequence,
        )
  const turns =
    cursor?.beforeTurnId === null
      ? []
      : store.turns.recentByThread(threadId, limit + 1, cursor?.beforeTurnId)
  const nextCursor =
    messages.length > limit || turns.length > limit
      ? {
          beforeSequence:
            messages.length > limit ? messages[limit - 1].sequence : null,
          beforeTurnId: turns.length > limit ? turns[limit - 1].id : null,
        }
      : undefined
  return {
    threadId,
    nextCursor,
    messages: messages
      .slice(0, limit)
      .reverse()
      .map(({ id, sequence, authorType, authorLabel, body, createdAt }) => ({
        id,
        sequence,
        authorType,
        authorLabel,
        body,
        createdAt,
      })),
    turns: turns
      .slice(0, limit)
      .reverse()
      .map(
        ({ id, status, agentProfileId, triggerMessageId, completedReply }) => ({
          id,
          status,
          agentProfileId,
          triggerMessageId,
          completedReply,
        }),
      ),
  }
}
