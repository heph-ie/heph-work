import { realpathSync } from "node:fs"
import { join } from "node:path"
// Type-only: loads the kernel's `declare module "cordis"` augmentation so
// `ctx.store` / `ctx.artifacts` are known on the host context.
import type { HostContext } from "@heph/kernel"
import { gitObjectId } from "@heph/node-kit"
import { getGitStatus } from "@heph/node-kit/git"
import type { ProjectConfigSummary } from "@heph/protocol"
import type { EffectHandler } from "@heph/store"
import type { Context } from "cordis"
import { Service } from "cordis"
import { z } from "zod"
import {
  gitRoot,
  mutateCheckout,
  registerBranches,
  workspaceScope,
} from "./branches.js"
import { type CheckpointOutcome, revertCheckpoint } from "./checkpoint.js"
import { registerClone } from "./clone.js"
import { registerInspection } from "./inspect.js"
import { parseProjectConfig } from "./project-config.js"
import { readWorktreeInclude } from "./worktree-include.js"
import { WORKTREE_EFFECT, WorktreeManager } from "./worktree-manager.js"

export {
  GitError,
  type GitOptions,
  type GitResult,
  runGit,
} from "@heph/node-kit/git"
export * from "./checkpoint.js"
export * from "./git-actions.js"
export { parseProjectConfig, runWorktreeHook } from "./project-config.js"
export {
  applySharedDirectories,
  applyWorktreeInclude,
} from "./worktree-include.js"
export * from "./worktree-manager.js"
export * from "./write-lock.js"

export function inspectProjectConfig(repoPath: string): ProjectConfigSummary {
  const project = parseProjectConfig(repoPath)
  const include = readWorktreeInclude(repoPath)
  return {
    hasHephJson: project.present,
    hasWorktreeInclude: include.present,
    config: project.config,
    includeCount: include.patterns.length,
    warnings: [...project.warnings, ...include.warnings],
  }
}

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
    const worktreesRoot =
      config.worktreesRoot ??
      (host.homeDir && join(realpathSync(host.homeDir), "worktrees"))
    if (!worktreesRoot) throw new Error("Missing worktree storage root")
    this.manager = new WorktreeManager(host.store, {
      worktreesRoot,
      locks: host.locks,
      maxFileBytes: config.maxFileBytes,
      getTerminals: async () => {
        if (!host.rpc.has("pty.list")) return []
        return z
          .array(z.object({ ptyId: z.string(), cwd: z.string() }))
          .parse(await host.rpc.dispatch("pty.list", {}))
      },
      getSettings: async () => {
        if (!host.rpc.has("settings.get")) return {}
        const settings = await host.rpc.dispatch("settings.get", {})
        return z
          .object({
            worktreeBranchPrefix: z.string().optional(),
            worktreeSetupPolicy: z.enum(["auto", "skip"]).default("auto"),
          })
          .parse(settings)
      },
    })
    this.ctx.effect(() => () => this.manager.dispose(), "worktree.dispose")
    registerInspection(host, this.manager)
    registerBranches(host)
    registerClone(host)
    const projectInput = z.object({ workspaceId: z.string().min(1) })
    host.rpc.register({
      method: "workspace.projectConfig",
      inputSchema: projectInput,
      handler: (raw) => {
        const { workspaceId } = projectInput.parse(raw)
        const workspace = host.store.workspaces.get(workspaceId)
        if (!workspace) throw new Error("Workspace not found")
        return inspectProjectConfig(workspace.rootPath)
      },
    })
    this.ctx.effects?.register(WORKTREE_EFFECT, (effect) =>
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
      handler: async (params: unknown) => {
        const { workspaceId, repoPath, threadId, baseRef } = params as {
          workspaceId: string
          repoPath: string
          threadId: string
          baseRef?: string
        }
        return this.manager.createForThread(
          { workspaceId, repoPath, threadId, baseRef: baseRef ?? "HEAD" },
          async () => (await gitRoot(host, { workspaceId, threadId })).path,
        )
      },
    })
    const isolate = z.object({
      sourceThreadId: z.string().min(1),
      title: z.string().min(1),
      baseRef: z.string().regex(gitObjectId),
    })
    host.rpc.register({
      method: "worktree.isolate",
      inputSchema: isolate,
      handler: (raw) => this.manager.isolate(isolate.parse(raw)),
    })
    const target = z.object({ worktreePath: z.string().min(1) })
    const revertInput = target.extend({ checkpointId: z.string().min(1) })
    this.ctx.rpc.register({
      method: "worktree.revertCheckpoint",
      inputSchema: revertInput,
      handler: async (raw) => {
        const params = revertInput.parse(raw)
        return mutateCheckout(
          host,
          params,
          "worktree.revertCheckpoint",
          false,
          (dir) =>
            revertCheckpoint({
              worktreePath: dir,
              checkpointId: params.checkpointId,
              maxFileBytes: config.maxFileBytes,
            }),
        )
      },
    })
    const statusInput = z.union([
      z.object({ worktreeId: z.string().min(1) }),
      workspaceScope,
      target.strict(),
    ])
    this.ctx.rpc.register({
      method: "worktree.status",
      inputSchema: statusInput,
      handler: async (raw: unknown) => {
        const params = statusInput.parse(raw)
        if ("worktreeId" in params)
          return this.manager.getWorktreeStatus(params.worktreeId)
        const root = await gitRoot(host, params)
        return {
          ...(await getGitStatus(root.path)),
          activeWriter:
            root.activeWriter === true || host.locks.isLocked(root.path),
        }
      },
    })
    this.ctx.rpc.register({
      method: "worktree.remove",
      inputSchema: z.object({
        worktreeId: z.string().min(1),
        force: z.boolean().optional(),
        expectedThreadIds: z.array(z.string().min(1)).optional(),
      }),
      handler: async (params: unknown) => {
        const { worktreeId, force, expectedThreadIds } = params as {
          worktreeId: string
          force?: boolean
          expectedThreadIds?: string[]
        }
        await this.manager.removeWorktree(worktreeId, {
          force,
          expectedThreadIds,
        })
        return { ok: true }
      },
    })
  }

  createForThread(input: Parameters<WorktreeManager["createForThread"]>[0]) {
    return this.manager.createForThread(input)
  }

  waitForProvisioning(threadIds: string[]) {
    return this.manager.waitForProvisioning(threadIds)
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

  removeWorktree(
    worktreeId: string,
    options?: Parameters<WorktreeManager["removeWorktree"]>[1],
  ) {
    return this.manager.removeWorktree(worktreeId, options)
  }

  /** Outbox adapter for daemons wiring `openStore` effect handlers. */
  effectHandler(): EffectHandler {
    return (effect) => this.manager.handleEffect(effect)
  }
}

export interface WorktreePluginConfig {
  worktreesRoot?: string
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
