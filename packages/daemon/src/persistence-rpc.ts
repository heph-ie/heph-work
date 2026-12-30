import type { HostContext } from "@heph/kernel"
import { registerTypedRpc } from "@heph/plugin-sdk/host"
import {
  AutomationCreateSchema,
  AutomationPatchSchema,
  AutomationRunCreateSchema,
  AutomationRunPatchSchema,
  type BotHomeResult,
  BotOpenHomeInputSchema,
  BotSuggestionActionInputSchema,
  type BotSuggestionStartResult,
  BotSuggestionsListInputSchema,
  isProjectAllowedForBot,
  MemoryListInputSchema,
  MemorySaveInputSchema,
  UsageAggregateInputSchema,
  WorkTodoAssigneeKindSchema,
  WorkTodoCreateSchema,
  WorkTodoNoteCreateSchema,
  WorkTodoPatchSchema,
  WorkTodoStatusSchema,
} from "@heph/protocol"
import type { HephStore } from "@heph/store"
import { z } from "zod"
import type { BotCheckIns } from "./bot-check-ins.js"

export function registerPersistenceRpc(
  ctx: HostContext,
  store: HephStore,
  openBotHome: (agentId: string) => BotHomeResult,
  botCheckIns: BotCheckIns,
) {
  const id = z.string().trim().min(1)
  const byId = z.strictObject({ id })
  const byThread = z.strictObject({ threadId: id })
  const byWorkspace = z.strictObject({ workspaceId: id.optional() })

  registerTypedRpc(ctx, "memory.list", MemoryListInputSchema, (input) =>
    store.memories.list(input),
  )
  registerTypedRpc(ctx, "memory.save", MemorySaveInputSchema, (input) =>
    store.memories.save({ ...input, createdBy: "human" }),
  )
  registerTypedRpc(ctx, "memory.forget", byId, ({ id }) =>
    store.memories.forget(id),
  )
  registerTypedRpc(ctx, "memory.restore", byId, ({ id }) =>
    store.memories.restore(id),
  )
  registerTypedRpc(ctx, "memory.delete", byId, ({ id }) =>
    store.memories.delete(id),
  )

  registerTypedRpc(
    ctx,
    "bot.suggestions.list",
    BotSuggestionsListInputSchema.default({}),
    (input) => {
      store.botSuggestions.expire()
      return store.botSuggestions.list(input)
    },
  )
  registerTypedRpc(
    ctx,
    "bot.suggestions.dismiss",
    BotSuggestionActionInputSchema,
    ({ suggestionId }) =>
      store.botSuggestions.resolve(suggestionId, "dismissed"),
  )
  registerTypedRpc(
    ctx,
    "bot.suggestions.start",
    BotSuggestionActionInputSchema,
    async ({ suggestionId }): Promise<BotSuggestionStartResult> => {
      const item = store.botSuggestions.get(suggestionId)
      if (item?.status !== "open") throw new Error("Suggestion is not open")
      const { agentProfileId, targetWorkspaceId } = item
      if (
        targetWorkspaceId &&
        !isProjectAllowedForBot(
          store.agents.get(agentProfileId),
          targetWorkspaceId,
        )
      ) {
        throw new Error("Bot does not have access to project")
      }
      const { channel, thread } = openBotHome(agentProfileId)
      // Channel admission resolves the suggestion in the same transaction
      // as delivery enqueue, so a failed admission leaves it open.
      await ctx.rpc.dispatch("channels.postHumanMessage", {
        threadId: thread.id,
        expectedAgentId: agentProfileId,
        body: item.ask,
        requestId: `bot-suggestion:${suggestionId}`,
        suggestionId,
        targetWorkspaceId,
      })
      const suggestion = store.botSuggestions.get(suggestionId)
      if (suggestion?.status !== "started") {
        throw new Error("Suggestion was not started")
      }
      return { suggestion, channelId: channel.id, threadId: thread.id }
    },
  )
  registerTypedRpc(
    ctx,
    "bot.checkIn.status",
    BotOpenHomeInputSchema,
    ({ agentId }) => {
      const agent = store.agents.get(agentId)
      if (agent?.kind !== "role" || agent.archivedAt) {
        throw new Error("Check-in requires an active Bot")
      }
      return (
        store.botCheckIns.get(agentId) ?? {
          agentProfileId: agentId,
          lastStatus: "idle",
          updatedAt: agent.createdAt,
        }
      )
    },
  )
  registerTypedRpc(
    ctx,
    "bot.checkIn.runNow",
    BotOpenHomeInputSchema,
    ({ agentId }) => botCheckIns.runNow(agentId),
  )

  registerTypedRpc(
    ctx,
    "usage.aggregate",
    UsageAggregateInputSchema.default({}),
    (input) => store.usage.aggregate(input),
  )
  registerTypedRpc(
    ctx,
    "automations.store.list",
    byWorkspace.default({}),
    ({ workspaceId }) => store.automations.list(workspaceId),
  )
  registerTypedRpc(
    ctx,
    "automations.store.get",
    byId,
    ({ id }) => store.automations.get(id) ?? null,
  )
  registerTypedRpc(
    ctx,
    "automations.store.create",
    AutomationCreateSchema,
    (input) => store.automations.create(input),
  )
  registerTypedRpc(
    ctx,
    "automations.store.update",
    byId.extend({ patch: AutomationPatchSchema }),
    ({ id, patch }) => store.automations.update(id, patch),
  )
  registerTypedRpc(ctx, "automations.store.delete", byId, ({ id }) =>
    store.automations.delete(id),
  )
  registerTypedRpc(
    ctx,
    "automations.store.listRuns",
    z.union([
      z.strictObject({
        automationId: id,
        limit: z.int().positive().optional(),
      }),
      z.strictObject({ active: z.literal(true) }),
    ]),
    (input) =>
      "active" in input
        ? store.automationRuns.listActive()
        : store.automationRuns.listByAutomation(
            input.automationId,
            input.limit,
          ),
  )
  registerTypedRpc(
    ctx,
    "automations.store.claimScheduledRun",
    z.strictObject({
      automationId: id,
      scheduledFor: z.iso.datetime({ offset: true }),
      nextRunAt: z.iso.datetime({ offset: true }),
    }),
    ({ automationId, scheduledFor, nextRunAt }) =>
      store.automationRuns.claimScheduledRun(
        automationId,
        scheduledFor,
        nextRunAt,
      ),
  )
  registerTypedRpc(
    ctx,
    "automations.store.createRun",
    AutomationRunCreateSchema,
    (input) => store.automationRuns.create(input),
  )
  registerTypedRpc(
    ctx,
    "automations.store.updateRun",
    byId.extend({ patch: AutomationRunPatchSchema }),
    ({ id, patch }) => store.automationRuns.update(id, patch),
  )
  registerTypedRpc(
    ctx,
    "automations.store.findRunningByThread",
    byThread,
    ({ threadId }) =>
      store.automationRuns.findRunningByThread(threadId) ?? null,
  )

  registerTypedRpc(
    ctx,
    "todos.store.list",
    byWorkspace
      .extend({
        status: WorkTodoStatusSchema.optional(),
        assigneeKind: WorkTodoAssigneeKindSchema.optional(),
      })
      .default({}),
    (input) => store.todos.list(input),
  )
  registerTypedRpc(
    ctx,
    "todos.store.get",
    byId,
    ({ id }) => store.todos.get(id) ?? null,
  )
  registerTypedRpc(
    ctx,
    "todos.store.create",
    WorkTodoCreateSchema.extend({
      assigneeKind: WorkTodoAssigneeKindSchema.optional(),
    }),
    (input) => store.todos.create(input),
  )
  registerTypedRpc(
    ctx,
    "todos.store.update",
    byId.extend({ patch: WorkTodoPatchSchema }),
    ({ id, patch }) => store.todos.update(id, patch),
  )
  registerTypedRpc(
    ctx,
    "todos.store.listNotes",
    z.strictObject({ todoId: id }),
    ({ todoId }) => store.todos.listNotes(todoId),
  )
  registerTypedRpc(
    ctx,
    "todos.store.addNote",
    WorkTodoNoteCreateSchema,
    (input) => store.todos.addNote(input),
  )
  registerTypedRpc(ctx, "todos.store.delete", byId, ({ id }) =>
    store.todos.delete(id),
  )
  registerTypedRpc(
    ctx,
    "todos.store.findRunningByThread",
    byThread,
    ({ threadId }) => store.todos.findRunningByThread(threadId) ?? null,
  )
}
