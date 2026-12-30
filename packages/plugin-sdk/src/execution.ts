import type {
  AutomationIsolation,
  ExecutionConfig,
  PermissionPolicy,
  PostHumanMessageResult,
} from "@heph/protocol"
import { z } from "zod"
import type { HephHostContext } from "./host.js"

const entity = z.object({ id: z.string().min(1) })
export const WorkspaceRootSchema = z.object({
  rootPath: z.string().min(1),
  workspaceId: z.string().min(1).optional(),
  threadId: z.string().min(1).optional(),
  worktreeId: z.string().min(1).optional(),
  baseRef: z.string().min(1).optional(),
  activeWriter: z.boolean().optional(),
})

export async function workspaceRoot(ctx: HephHostContext, workspaceId: string) {
  return WorkspaceRootSchema.parse(
    await ctx.rpc.dispatch("workspace.resolveRoot", { workspaceId }),
  ).rootPath
}

interface ExecutionRequest {
  executionConfig?: ExecutionConfig
  attemptId: string
  agentProfileId: string
  body: string
  signal: AbortSignal
}

export type ExecutionPost = Pick<
  PostHumanMessageResult,
  "messageId" | "turnId" | "outcome"
>

export async function postExecutionMessage(
  ctx: HephHostContext,
  input: ExecutionRequest & { threadId: string },
): Promise<ExecutionPost> {
  input.signal.throwIfAborted()
  const result = (await ctx.rpc.dispatch("channels.postHumanMessage", {
    threadId: input.threadId,
    body: input.body,
    expectedAgentId: input.agentProfileId,
    executionAttemptId: input.attemptId,
    executionConfig: input.executionConfig,
  })) as PostHumanMessageResult
  const { outcome, messageId } = result
  const turnId = result.turnId ?? result.dispatchedTurns?.[0]?.id
  if (
    messageId !== input.attemptId ||
    !(
      outcome === "queued" ||
      ((outcome === "steered" || outcome === "dispatched") && turnId)
    )
  )
    throw new Error("No agent turn was dispatched for this attempt")
  return { outcome, messageId, turnId }
}

interface LaunchIds {
  channelId: string
  threadId: string
  worktreeId?: string
  note?: string
}

const launchOrigin = z.object({
  kind: z.enum(["todo", "automation"]),
  sourceId: z.string().min(1),
  attemptId: z.uuid(),
})

interface LaunchRequest extends ExecutionRequest {
  origin: Omit<z.infer<typeof launchOrigin>, "attemptId">
  workspaceId: string
  title: string
  isolation: AutomationIsolation
  permissionPolicyCeiling?: PermissionPolicy
  record(ids: LaunchIds): Promise<void>
  isNonGitError(error: unknown): boolean
}

/** Resources belong to this invocation until dispatch. Never tear down a live turn. */
export async function launchIsolatedExecution(
  ctx: HephHostContext,
  input: LaunchRequest,
) {
  const { workspaceId, title, agentProfileId, signal, attemptId } = input
  const origin = launchOrigin.parse({ ...input.origin, attemptId })
  const owned: [string, Record<string, string>][] = []
  async function create(kind: string, params: object) {
    signal.throwIfAborted()
    const { id } = entity.parse(
      await ctx.rpc.dispatch(`${kind}.create`, params),
    )
    owned.unshift([
      kind === "worktree" ? "worktree.remove" : `${kind}.delete`,
      { [`${kind}Id`]: id },
    ])
    return id
  }
  try {
    const channelId = await create("channel", {
      origin,
      workspaceId,
      kind: "dm",
      name: title,
      leadAgentId: agentProfileId,
      memberAgentIds: [agentProfileId],
    })
    const threadId = await create("thread", {
      origin,
      workspaceId,
      channelId,
      title,
      activeAgentProfileId: agentProfileId,
      permissionPolicyCeiling: input.permissionPolicyCeiling,
    })
    const ids: LaunchIds = { channelId, threadId }
    signal.throwIfAborted()
    if (input.isolation === "worktree") {
      const repoPath = await workspaceRoot(ctx, workspaceId)
      try {
        ids.worktreeId = await create("worktree", {
          workspaceId,
          repoPath,
          threadId,
        })
      } catch (error) {
        if (!input.isNonGitError(error)) throw error
        ids.note = "Non-Git workspace. Running in the shared workspace root."
      }
    }
    signal.throwIfAborted()
    await input.record(ids)
    signal.throwIfAborted()
    // The RPC may stay open for the lifetime of the ACP turn.
    return {
      posted: postExecutionMessage(ctx, { ...input, threadId, attemptId }),
    }
  } catch (error) {
    const failures: unknown[] = []
    for (const [method, params] of owned) {
      try {
        await ctx.rpc.dispatch(method, params)
      } catch (failure) {
        failures.push(failure)
      }
    }
    if (failures.length)
      throw new AggregateError(
        [error, ...failures],
        `${String(error)} (launch cleanup failed)`,
      )
    throw error
  }
}
