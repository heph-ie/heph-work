// Type-only: loads the kernel's `declare module "cordis"` augmentation so
// `ctx.store` / `ctx.artifacts` are known on the host context.
import type { HostContext } from "@heph/kernel"
import type { EffectHandler } from "@heph/store"
import type { Context } from "cordis"
import { Service } from "cordis"
import { z } from "zod"
import { type CheckpointOutcome, revertCheckpoint } from "./checkpoint.js"
import * as actions from "./git-actions.js"
import { WORKTREE_EFFECT, WorktreeManager } from "./worktree-manager.js"

export * from "./checkpoint.js"
export * from "./git-actions.js"
export * from "./git-exec.js"
export * from "./worktree-manager.js"
export * from "./write-lock.js"

export interface CreateCheckpointRequest {
  worktreePath: string
  maxFileBytes?: number
  checkpointId?: string
  /** When both are present, the checkpoint is attached as an artifact. */
  workspaceId?: string
  threadId?: string
}

/**
 * `ctx.worktree` — Git worktree lifecycle, per-worktree write lock, 5MB/
 * .gitignore-safe checkpoints and DB-first removal
 * convergence, backed by `ctx.store`.
 */
export class WorktreeService extends Service {
  readonly manager: WorktreeManager

  constructor(ctx: Context, config: WorktreePluginConfig = {}) {
    super(ctx, "worktree")
    const host = ctx as HostContext
    this.manager = new WorktreeManager(
      host.store,
      host.locks,
      config.maxFileBytes,
    )
    // Cordis throws on direct access to an unprovided service.
    const effects = ctx.get("effects") as
      | undefined
      | {
          register(
            kind: string,
            handler: (effect: {
              id: string
              kind: string
              payload: unknown
            }) => Promise<void>,
          ): void
        }
    effects?.register(WORKTREE_EFFECT, (effect) =>
      this.manager.handleEffect(effect),
    )
    this.ctx.rpc.register({
      method: "worktree.create",
      inputSchema: z.object({
        workspaceId: z.string().min(1),
        repoPath: z.string().min(1),
        threadId: z.string().min(1),
        baseRef: z.string().min(1).optional(),
      }),
      handler: (params: unknown) => {
        const { workspaceId, repoPath, threadId, baseRef } = params as {
          workspaceId: string
          repoPath: string
          threadId: string
          baseRef?: string
        }
        return this.manager.createForThread({
          workspaceId,
          repoPath,
          threadId,
          baseRef: baseRef ?? "HEAD",
        })
      },
    })
    const target = z.object({ worktreePath: z.string().min(1) })
    const revertInput = target.extend({ checkpointId: z.string().min(1) })
    this.ctx.rpc.register({
      method: "worktree.revertCheckpoint",
      inputSchema: revertInput,
      handler: async (raw) => {
        const params = revertInput.parse(raw)
        const dir = await actions.requireRoot(params.worktreePath)
        const release = await this.acquireWriteLock(
          dir,
          "worktree.revertCheckpoint",
        )
        try {
          return await revertCheckpoint({
            ...params,
            maxFileBytes: config.maxFileBytes,
          })
        } finally {
          release()
        }
      },
    })
    const statusInput = z.union([
      z.object({ worktreeId: z.string().min(1) }),
      target,
    ])
    this.ctx.rpc.register({
      method: "worktree.status",
      inputSchema: statusInput,
      handler: (raw: unknown) => {
        const params = statusInput.parse(raw)
        return "worktreeId" in params
          ? this.manager.getWorktreeStatus(params.worktreeId)
          : actions.status(params)
      },
    })
    this.ctx.rpc.register({
      method: "worktree.remove",
      inputSchema: z.object({
        worktreeId: z.string().min(1),
      }),
      handler: async (params: unknown) => {
        const { worktreeId } = params as { worktreeId: string }
        await this.manager.removeWorktree(worktreeId)
        return { ok: true }
      },
    })
  }

  createForThread(input: Parameters<WorktreeManager["createForThread"]>[0]) {
    return this.manager.createForThread(input)
  }

  acquireWriteLock(targetPath: string, ownerId: string) {
    return this.manager.acquireWriteLock(targetPath, ownerId)
  }

  async createCheckpoint(
    request: CreateCheckpointRequest,
  ): Promise<CheckpointOutcome> {
    const outcome = await this.manager.createCheckpoint(request.worktreePath, {
      maxFileBytes: request.maxFileBytes,
      checkpointId: request.checkpointId,
    })
    if (request.workspaceId && request.threadId && outcome.worktreeId) {
      this.ctx.artifacts.attach({
        workspaceId: request.workspaceId,
        threadId: request.threadId,
        kind: "git-checkpoint",
        label: outcome.checkpointId,
        uri: `git:commit:${outcome.commitSha}`,
        metadata: {
          worktreeId: outcome.worktreeId,
          skippedFiles: outcome.skippedFiles,
        },
      })
    }
    return outcome
  }

  getWorktreeStatus(worktreeId: string) {
    return this.manager.getWorktreeStatus(worktreeId)
  }

  removeWorktree(worktreeId: string) {
    return this.manager.removeWorktree(worktreeId)
  }

  /** Outbox adapter for daemons wiring `openStore` effect handlers. */
  effectHandler(): EffectHandler {
    return (effect) => this.manager.handleEffect(effect)
  }
}

export interface WorktreePluginConfig {
  /** Checkpoint limit in bytes, capped at 5 MiB. */
  maxFileBytes?: number
}

export const WorktreePlugin = (
  ctx: Context,
  config: WorktreePluginConfig = {},
): void => {
  new WorktreeService(ctx, config)
}

export default WorktreePlugin

declare module "cordis" {
  interface Context {
    worktree: WorktreeService
  }
}
