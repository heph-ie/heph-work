import { GitError } from "@heph/node-kit/git"
import type { HephHostContext } from "@heph/plugin-sdk/host"
import type { Automation, WorkTodo } from "@heph/protocol"
import { z } from "zod"

const entity = z.object({ id: z.string().min(1) })
const root = z.object({ rootPath: z.string().min(1) })

export async function workspaceRoot(ctx: HephHostContext, workspaceId: string) {
  return root.parse(
    await ctx.rpc.dispatch("workspace.resolveRoot", { workspaceId }),
  ).rootPath
}

interface LaunchIds {
  channelId: string
  threadId: string
  worktreeId?: string
  note?: string
}

export async function launch(
  ctx: HephHostContext,
  item: Automation | WorkTodo,
  record: (ids: LaunchIds) => Promise<void>,
  signal: AbortSignal,
) {
  const { workspaceId, agentProfileId } = item
  if (!agentProfileId) throw new Error("Select an agent before starting a task")
  const title = "name" in item ? `[Auto] ${item.name}` : `[Task] ${item.title}`
  async function create(method: string, params: object) {
    signal.throwIfAborted()
    return entity.parse(await ctx.rpc.dispatch(method, params)).id
  }
  const channelId = await create("channel.create", {
    workspaceId,
    kind: "dm",
    name: title,
    leadAgentId: agentProfileId,
    memberAgentIds: [agentProfileId],
  })
  const threadId = await create("thread.create", {
    workspaceId,
    channelId,
    title,
    activeAgentProfileId: agentProfileId,
  })
  const ids: LaunchIds = { channelId, threadId }
  if (item.isolation === "worktree") {
    const repoPath = await workspaceRoot(ctx, workspaceId)
    try {
      // The worktree RPC binds the thread before returning.
      ids.worktreeId = await create("worktree.create", {
        workspaceId,
        repoPath,
        threadId,
      })
    } catch (error) {
      // Never downgrade isolation for a failed checkout or setup script.
      if (
        !(error instanceof GitError) ||
        error.args[0] !== "rev-parse" ||
        error.args[1] !== "--show-toplevel" ||
        !error.stderr.includes("not a git repository")
      )
        throw error
      ids.note = "Non-Git workspace. Running in the shared workspace root."
    }
  }
  await record(ids)
  signal.throwIfAborted()
  // The channel bus holds this RPC open until the ACP turn settles.
  const posted = ctx.rpc
    .dispatch("channels.postHumanMessage", {
      threadId,
      body: item.prompt,
    })
    .then((result) => {
      const reply = result as { dispatchedTurns?: unknown[] } | undefined
      if (reply?.dispatchedTurns?.length === 0)
        throw new Error("No agent turn was dispatched")
      return result
    })
  return { posted }
}
