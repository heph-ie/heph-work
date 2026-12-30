import { realpath } from "node:fs/promises"
import { defineHostPlugin, type HephHostContext } from "@heph/plugin-sdk/host"
import { z } from "zod"
import { registerAnnotations } from "./annotations-host.js"
import { diffOptions, getReviewSnapshot } from "./diff.js"
import { registerGeneration } from "./generation.js"
import * as actions from "./git-actions.js"
import { getCommitFiles, getGitHistory } from "./git-history.js"
import { mutateGit, resolveGitScope } from "./git-scope.js"
import { runSync, syncMethods } from "./git-sync.js"
import { registerGitWatch } from "./git-watch.js"
import { registerImageDiff } from "./image-diff.js"

const text = z.string().min(1)
const relativePath = text.refine(
  actions.validRelativePath,
  "Invalid worktree path",
)
const selection = z.object({ paths: z.array(relativePath).optional() })
const discard = z.object({
  files: z.array(z.object({ path: relativePath, reviewToken: text })).min(1),
})
const commit = z.object({
  message: z.string().trim().min(1),
  mode: z.enum(["staged", "tracked"]),
  expectedSnapshot: text,
})
const merge = z.object({
  targetBranch: text.optional(),
  squash: z.boolean().optional(),
  expectedSourceSha: text.optional(),
  expectedTargetSha: text.optional(),
})

export default defineHostPlugin((ctx: HephHostContext) => {
  registerAnnotations(ctx)
  const images = registerImageDiff(ctx)
  const disposeGeneration = registerGeneration(ctx)
  const disposeWatch = registerGitWatch(ctx)
  const diffInput = diffOptions.extend({
    summaryOnly: z.boolean().optional(),
    baseRef: text
      .refine((ref) => !ref.startsWith("-") && !ref.includes("\0"))
      .optional(),
  })
  for (const method of ["diff", "commitDiff"]) {
    ctx.rpc.register({
      method: `worktree.${method}`,
      handler: async (raw) => {
        const params = diffInput.parse(raw)
        const root = await resolveGitScope(ctx, raw)
        if (method === "commitDiff") {
          if (params.summaryOnly)
            return getCommitFiles(root.rootPath, params.sha)
          params.kind = "commit"
        }
        return getReviewSnapshot(
          root.rootPath,
          params.baseRef ?? root.baseRef ?? "HEAD",
          params,
          images,
        )
      },
    })
  }
  ctx.rpc.register({
    method: "worktree.log",
    handler: async (raw) =>
      getGitHistory((await resolveGitScope(ctx, raw)).rootPath, raw),
  })

  function register<T extends object>(
    name: string,
    schema: z.ZodType<T>,
    action: (
      params: T & { worktreePath: string },
      dir: string,
    ) => Promise<unknown>,
  ) {
    const method = `worktree.${name}`
    ctx.rpc.register({
      method,
      handler: async (raw) => {
        const params = schema.parse(raw)
        const root = await resolveGitScope(ctx, raw).catch((error) => {
          if (name === "discard") return null
          throw error
        })
        if (!root) return actions.staleDiscard
        const dir = root.rootPath
        return mutateGit(ctx, method, raw, root, () =>
          action({ ...params, worktreePath: dir }, dir),
        )
      },
    })
  }
  register("stage", selection, actions.stage)
  register("unstage", selection, actions.unstage)
  register("discard", discard, actions.discard)
  register("commit", commit, actions.commit)
  for (const name of syncMethods) {
    const method = `worktree.${name}`
    ctx.rpc.register({
      method,
      handler: async (raw) => {
        const root = await resolveGitScope(ctx, raw)
        const run = () =>
          runSync(ctx, name, root.rootPath, root.workspaceId, raw)
        return name === "stashList"
          ? run()
          : mutateGit(ctx, method, raw, root, run)
      },
    })
  }
  const method = "worktree.merge"
  ctx.rpc.register({
    method,
    handler: async (raw) => {
      const params = merge.parse(raw)
      const root = await resolveGitScope(ctx, raw)
      const child = root.rootPath
      const main = await realpath(await actions.mainWorktree(child))
      const expectedSourceSha =
        params.expectedSourceSha ?? (await actions.head(child))
      return mutateGit(
        ctx,
        method,
        raw,
        root,
        () =>
          actions.merge(
            { ...params, worktreePath: child, expectedSourceSha },
            main,
          ),
        main,
      )
    },
  })
  return () => {
    disposeGeneration()
    disposeWatch()
  }
})
