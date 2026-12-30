import { realpath } from "node:fs/promises"
import { requireGitRoot, resolveGitCommonDir } from "@heph/node-kit/git"
import {
  type HephHostContext,
  WorkspaceRootSchema,
} from "@heph/plugin-sdk/host"
import { z } from "zod"

import { staleDiscard } from "./git-actions.js"

const id = z.string().min(1)
const target = z.object({
  workspaceId: id.optional(),
  threadId: id.optional(),
  worktreePath: id.optional(),
})
const registered = WorkspaceRootSchema.extend({ workspaceId: id })

export async function resolveGitScope(
  ctx: Pick<HephHostContext, "rpc">,
  raw: unknown,
) {
  const { workspaceId, threadId, worktreePath } = target.parse(raw)
  if (!workspaceId && (threadId || !worktreePath))
    throw new Error("Missing workspaceId")
  const path = worktreePath && (await realpath(worktreePath))
  const resolved = registered
    .nullable()
    .parse(
      await ctx.rpc.dispatch(
        "workspace.resolveRoot",
        workspaceId ? { workspaceId, threadId } : { worktreePath: path },
      ),
    )
  if (
    !resolved ||
    (workspaceId && resolved.workspaceId !== workspaceId) ||
    (path && path !== (await realpath(resolved.rootPath)))
  )
    throw new Error("Git root does not match workspace scope")
  return { ...resolved, rootPath: await requireGitRoot(resolved.rootPath) }
}

type Scope = Awaited<ReturnType<typeof resolveGitScope>>

export async function mutateGit(
  ctx: HephHostContext,
  method: string,
  raw: unknown,
  scope: Scope,
  action: () => Promise<unknown>,
  main?: string,
) {
  const dir = scope.rootPath
  if (
    method === "worktree.commit" &&
    (scope.activeWriter || ctx.locks.isLocked(dir))
  )
    throw new Error("Cannot commit during an active writer turn")
  const common = await resolveGitCommonDir(dir)
  const locks = main ? [dir, common, main] : [dir, common]
  return ctx.locks.withWriteLocks(locks, method, async () => {
    const current = await resolveGitScope(ctx, raw).catch((error) => {
      if (method === "worktree.discard") return null
      throw error
    })
    if (!current) return staleDiscard
    if (
      current.workspaceId !== scope.workspaceId ||
      current.worktreeId !== scope.worktreeId ||
      current.rootPath !== dir ||
      (await resolveGitCommonDir(dir)) !== common
    ) {
      if (method === "worktree.discard") return staleDiscard
      throw new Error("Git workspace changed while waiting for lock")
    }
    if (current.activeWriter)
      throw new Error("Cannot modify Git during an active writer turn")
    if (main) {
      const destination = await resolveGitScope(ctx, { worktreePath: main })
      if (
        destination.rootPath !== main ||
        destination.workspaceId !== scope.workspaceId ||
        (await resolveGitCommonDir(main)) !== common
      )
        throw new Error("Invalid merge destination")
      if (destination.activeWriter)
        throw new Error("Active writer on merge destination")
    }
    return action()
  })
}
