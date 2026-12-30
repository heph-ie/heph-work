import { isDeepStrictEqual } from "node:util"
import type { HostContext } from "@heph/kernel"
import {
  type AgentToolCallerContext,
  defineAgentTool,
} from "@heph/plugin-sdk/host"
import { z } from "zod"

const input = z.strictObject({
  threadIds: z.array(z.string().min(1)).min(1).max(20),
})

function review(
  { store }: HostContext,
  threadIds: string[],
  caller: AgentToolCallerContext,
) {
  const covered = new Set<string>()
  const plans = [...new Set(threadIds)].map((threadId) => {
    const thread = store.threads.get(threadId)
    if (!thread || thread.workspaceId !== caller.workspaceId)
      throw new Error("Thread not found in caller workspace")
    if (threadId === caller.threadId)
      throw new Error("Cannot delete caller thread")
    if (thread.parentThreadId === undefined)
      throw new Error("Cannot delete a root thread")

    const { rows } = store.orchestrator.threadDeletionPlan(threadId)
    const threads = rows.map(({ id, title, workspaceId }) => {
      if (workspaceId !== caller.workspaceId)
        throw new Error("Thread subtree crosses workspace boundary")
      if (id === caller.threadId)
        throw new Error("Cannot delete an ancestor of the caller")
      if (id !== threadId) covered.add(id)
      return { id, title }
    })
    return { threadId, threads }
  })
  const roots = plans.filter(({ threadId }) => !covered.has(threadId))
  const ids = roots.flatMap(({ threads }) => threads.map((t) => t.id))
  if (store.orchestrator.hasLiveThreadWork(ids))
    throw new Error("Thread has active work or pending decisions")
  return roots
}

export function registerThreadDelete(ctx: HostContext) {
  function prepare(
    { threadIds }: z.infer<typeof input>,
    caller: AgentToolCallerContext,
  ) {
    const plans = review(ctx, threadIds, caller)
    const threads = plans.flatMap((plan) => plan.threads)
    return {
      confirm: {
        title: `Permanently delete ${threads.length} finished thread${threads.length === 1 ? "" : "s"}?`,
        detail: threads
          .map(
            ({ id, title }) =>
              `- ${title?.trim().replace(/\s+/g, " ") || "Untitled"} (${id})`,
          )
          .join("\n"),
      },
      async execute() {
        // Recheck the whole batch after approval and each remaining tree
        // after asynchronous disposal. Never expand the reviewed cascade.
        const deletedThreadIds: string[] = []
        const retained = new Set<string>()
        const current = review(ctx, threadIds, caller)
        if (!isDeepStrictEqual(current, plans))
          throw new Error("Thread selection changed. Review again.")
        for (const plan of plans) {
          caller.signal.throwIfAborted()
          const { threadId } = plan
          if (
            deletedThreadIds.length &&
            !isDeepStrictEqual(review(ctx, [threadId], caller)[0], plan)
          )
            throw new Error("Thread selection changed. Review again.")
          const result = (await ctx.rpc.dispatch("thread.delete", {
            threadId,
          })) as {
            deletedChildThreadIds: string[]
            retainedWorktreeIds: string[]
          }
          deletedThreadIds.push(threadId, ...result.deletedChildThreadIds)
          for (const id of result.retainedWorktreeIds) retained.add(id)
        }
        return { deletedThreadIds, retainedWorktreeIds: [...retained] }
      },
    }
  }

  ctx.agentTools.register(
    defineAgentTool({
      name: "thread_delete",
      description:
        "Permanently clean up finished or cancelled subagent threads and unused forks, including descendants. Pass up to 20 thread IDs in this workspace. Active threads, roots, your thread and its ancestors are protected.",
      risk: "confirm",
      roleScope: "lead",
      inputJsonSchema: z.toJSONSchema(input, { io: "input" }),
      parseInput: (raw) => input.parse(raw),
      prepare,
      confirmSummary: (args, caller) => prepare(args, caller).confirm,
      handler: (args, caller) => prepare(args, caller).execute(),
    }),
    "@core/channel-bus",
  )
}
