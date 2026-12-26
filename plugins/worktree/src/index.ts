// Type-only: loads the kernel's `declare module "cordis"` augmentation so
// `ctx.store` / `ctx.artifacts` are known on the host context.
import type { HostContext } from "@heph/kernel"
import type { EffectHandler } from "@heph/store"
import type { Context } from "cordis"
import { Service } from "cordis"
import { z } from "zod"
import type { CheckpointOutcome } from "./checkpoint.js"
import { WorktreeManager } from "./worktree-manager.js"

export * from "./checkpoint.js"
export * from "./diff.js"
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
 * .gitignore-safe checkpoints, unified diffs and DB-first removal
 * convergence, backed by `ctx.store`.
 */
export class WorktreeService extends Service {
  readonly manager: WorktreeManager

  constructor(ctx: Context) {
    super(ctx, "worktree")
    this.manager = new WorktreeManager((ctx as HostContext).store)
    // Read-only diff RPC for the workbench DiffDrawer (BF-1). The
    // registration is reversible via the registry's own ctx.effect.
    this.ctx.rpc.register({
      method: "worktree.diff",
      inputSchema: z.object({
        worktreePath: z.string().min(1),
        baseRef: z.string().min(1).optional(),
      }),
      handler: (params: unknown) => {
        const { worktreePath, baseRef } = params as {
          worktreePath: string
          baseRef?: string
        }
        return this.manager.getUnifiedDiff(worktreePath, baseRef)
      },
    })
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
    this.ctx.rpc.register({
      method: "worktree.status",
      inputSchema: z.object({
        worktreeId: z.string().min(1),
      }),
      handler: (params: unknown) => {
        const { worktreeId } = params as { worktreeId: string }
        return this.manager.getWorktreeStatus(worktreeId)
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

  getUnifiedDiff(worktreePath: string, baseRef?: string) {
    return this.manager.getUnifiedDiff(worktreePath, baseRef)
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

/**
 * Cordis component: registers `ctx.worktree`. Config is accepted for
 * assembly parity with the other core plugins (patch entries may carry
 * future worktree settings) and is currently reserved.
 */
export interface WorktreePluginConfig {
  /** Default checkpoint file-size cap; `WorktreeManager` owns its own. */
  maxFileBytes?: number
}

export const WorktreePlugin = (
  ctx: Context,
  _config: WorktreePluginConfig = {},
): void => {
  new WorktreeService(ctx)
}

export default WorktreePlugin

declare module "cordis" {
  interface Context {
    worktree: WorktreeService
  }
}
