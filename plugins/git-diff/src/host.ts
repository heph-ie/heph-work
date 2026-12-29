import { realpath } from "node:fs/promises"
import { sep } from "node:path"
import { resolveGitToplevel } from "@heph/node-kit/git"
import { defineHostPlugin, type HephHostContext } from "@heph/plugin-sdk/host"
import { z } from "zod"
import { registerAnnotations } from "./annotations-host.js"
import { getReviewSnapshot } from "./diff.js"
import * as actions from "./git-actions.js"

// Managed worktrees retain the original branch point even after local commits.
async function defaultBase(ctx: HephHostContext, top: string) {
  if (!top.includes(`${sep}.heph${sep}worktrees${sep}`)) return "HEAD"
  const workspaces = (await ctx.rpc.dispatch("workspace.list", {})) as {
    id: string
  }[]
  for (const { id } of workspaces) {
    const rows = (await ctx.rpc.dispatch("worktree.listByWorkspace", {
      workspaceId: id,
    })) as { status: string; path: string; baseRef: string }[]
    for (const row of rows) {
      if (
        row.status === "active" &&
        (await realpath(row.path).catch(() => row.path)) === top
      )
        return row.baseRef
    }
  }
  return "HEAD"
}

export default defineHostPlugin((ctx: HephHostContext) => {
  registerAnnotations(ctx)
  const target = z.object({ worktreePath: z.string().min(1) })
  const diffInput = target.extend({
    baseRef: z
      .string()
      .min(1)
      .refine((ref) => !ref.startsWith("-"))
      .optional(),
  })
  ctx.rpc.register({
    method: "worktree.diff",
    handler: async (raw) => {
      const { worktreePath, baseRef } = diffInput.parse(raw)
      const top = await resolveGitToplevel(worktreePath)
      return getReviewSnapshot(top, baseRef ?? (await defaultBase(ctx, top)))
    },
  })
  const paths = z.array(z.string().min(1))
  const selection = target.extend({ paths: paths.optional() })
  const register = <T extends { worktreePath: string }>(
    method: string,
    inputSchema: z.ZodType<T>,
    action: (params: T) => Promise<unknown>,
  ) => {
    ctx.rpc.register({
      method,
      handler: async (raw: unknown) => {
        const params = inputSchema.parse(raw)
        const dir = await actions.requireRoot(params.worktreePath)
        return ctx.locks.withWriteLock(dir, method, () => action(params))
      },
    })
  }
  register("worktree.stage", selection, actions.stage)
  register("worktree.unstage", selection, actions.unstage)
  register(
    "worktree.discard",
    target.extend({ paths: paths.min(1) }),
    actions.discard,
  )
  register(
    "worktree.commit",
    target.extend({
      message: z.string().trim().min(1),
      stageAll: z.boolean().optional(),
    }),
    actions.commit,
  )
  register(
    "worktree.push",
    target.extend({ setUpstream: z.boolean().optional() }),
    actions.push,
  )
  const mergeInput = target.extend({
    targetBranch: z.string().min(1).optional(),
    squash: z.boolean().optional(),
    expectedSourceSha: z.string().min(1).optional(),
    expectedTargetSha: z.string().min(1).optional(),
  })
  const method = "worktree.merge"
  ctx.rpc.register({
    method,
    handler: async (raw) => {
      const params = mergeInput.parse(raw)
      const child = await realpath(params.worktreePath)
      const main = await realpath(await actions.mainWorktree(child))
      const expectedSourceSha =
        params.expectedSourceSha ?? (await actions.head(child))
      const [first, second] = [child, main].sort()
      return ctx.locks.withWriteLock(first, method, () =>
        ctx.locks.withWriteLock(second, method, () =>
          actions.merge(
            { ...params, worktreePath: child, expectedSourceSha },
            main,
          ),
        ),
      )
    },
  })
})
