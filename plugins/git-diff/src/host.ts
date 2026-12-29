import { realpath } from "node:fs/promises"
import { resolveGitToplevel } from "@heph/node-kit/git"
import {
  defineHostPlugin,
  type HephHostContext,
  WorkspaceRootSchema,
} from "@heph/plugin-sdk/host"
import { z } from "zod"
import { registerAnnotations } from "./annotations-host.js"
import { getReviewSnapshot } from "./diff.js"
import * as actions from "./git-actions.js"

export default defineHostPlugin((ctx: HephHostContext) => {
  registerAnnotations(ctx)
  const target = z.object({ worktreePath: z.string().min(1) })
  const diffInput = target.extend({
    workspaceId: z.string().min(1).optional(),
    threadId: z.string().min(1).optional(),
    baseRef: z
      .string()
      .min(1)
      .refine((ref) => !ref.startsWith("-"))
      .optional(),
  })
  ctx.rpc.register({
    method: "worktree.diff",
    handler: async (raw) => {
      const { worktreePath, workspaceId, threadId, baseRef } =
        diffInput.parse(raw)
      if (threadId && !workspaceId) throw new Error("Missing workspaceId")
      const top = await resolveGitToplevel(worktreePath)
      if (baseRef && !workspaceId) return getReviewSnapshot(top, baseRef)
      const root = WorkspaceRootSchema.nullable().parse(
        await ctx.rpc.dispatch(
          "workspace.resolveRoot",
          workspaceId ? { workspaceId, threadId } : { worktreePath: top },
        ),
      )
      if (workspaceId && (!root || (await realpath(root.rootPath)) !== top))
        throw new Error("Git root does not match workspace scope")
      return getReviewSnapshot(top, baseRef ?? root?.baseRef ?? "HEAD")
    },
  })
  const paths = z.array(z.string().min(1))
  const selection = target.extend({ paths: paths.optional() })
  const register = <T extends { worktreePath: string }>(
    method: string,
    inputSchema: z.ZodType<T>,
    action: (params: T, lockedRoot: string) => Promise<unknown>,
  ) => {
    ctx.rpc.register({
      method,
      handler: async (raw: unknown) => {
        const params = inputSchema.parse(raw)
        const dir = await actions
          .requireRoot(params.worktreePath)
          .catch((error) => {
            if (method === "worktree.discard") return null
            throw error
          })
        if (!dir) return actions.staleDiscard
        return ctx.locks.withWriteLock(dir, method, () => action(params, dir))
      },
    })
  }
  register("worktree.stage", selection, actions.stage)
  register("worktree.unstage", selection, actions.unstage)
  register(
    "worktree.discard",
    target.extend({
      files: z
        .array(
          z.object({ path: z.string().min(1), reviewToken: z.string().min(1) }),
        )
        .min(1),
    }),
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
