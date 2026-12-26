import { existsSync, realpathSync } from "node:fs"
import { mkdir, readFile, rm, writeFile } from "node:fs/promises"
import { dirname, resolve, sep } from "node:path"
import type { Worktree } from "@heph/protocol"
import type { EffectRequest, HephStore } from "@heph/store"
import { type CheckpointOutcome, writeCheckpoint } from "./checkpoint.js"
import { getUnifiedDiffForTop } from "./diff.js"
import { GitError, runGit } from "./git-exec.js"
import { PathWriteLock } from "./write-lock.js"

export const WORKTREE_EFFECT = "git.worktree.remove"

export interface WorktreeManagerOptions {
  store: HephStore
  lock?: PathWriteLock
}

export interface CreateForThreadInput {
  workspaceId: string
  repoPath: string
  threadId: string
  baseRef?: string
}

export interface WorktreeStatus {
  worktreeId: string
  path: string
  branch: string
  dirty: boolean
  changedFiles: number
  activeTurns: number
  isGit: boolean
}

/** macOS `/tmp` and similar symlinks must not split identity: git reports
 * real paths, so every path compared against git output is canonicalized. */
function canonical(targetPath: string): string {
  try {
    return realpathSync(targetPath)
  } catch {
    return resolve(targetPath)
  }
}

/** `<workspaceRoot>/.heph/worktrees/<threadId>` — managed, git-excluded. */
export function managedWorktreePath(
  workspaceRoot: string,
  threadId: string,
): string {
  return resolve(canonical(workspaceRoot), ".heph", "worktrees", threadId)
}

function isManagedWorktreePath(targetPath: string): boolean {
  return canonical(targetPath).includes(`${sep}.heph${sep}worktrees${sep}`)
}

/** Adds `.heph/` to `<repo>/.git/info/exclude`, never touching tracked files. */
async function excludeManagedDir(top: string): Promise<void> {
  const gitDir = (await runGit(top, ["rev-parse", "--git-dir"])).stdout.trim()
  const excludePath = resolve(top, gitDir, "info", "exclude")
  await mkdir(dirname(excludePath), { recursive: true })
  const current = await readFile(excludePath, "utf8").catch(() => "")
  if (current.split(/\r?\n/).some((line) => line.trim() === ".heph/")) {
    return
  }
  const separator = current === "" || current.endsWith("\n") ? "" : "\n"
  await writeFile(excludePath, `${current}${separator}.heph/\n`, "utf8")
}

export class WorktreeManager {
  private readonly lock: PathWriteLock

  constructor(readonly store: HephStore) {
    this.lock = new PathWriteLock()
  }

  acquireWriteLock(targetPath: string, ownerId: string): Promise<() => void> {
    return this.lock.acquire(targetPath, ownerId)
  }

  /**
   * Creates an isolated git worktree for a thread, persists it through the
   * store (protocol `Worktree`), and binds the pre-existing thread to it
   * (`thread.bindWorktree`). All DB writes are single-transaction command
   * dispatches; every git call is external I/O strictly outside them.
   */
  async createForThread(input: CreateForThreadInput): Promise<Worktree> {
    const workspace = this.store.workspaces.get(input.workspaceId)
    if (!workspace) {
      throw new Error(`workspace ${input.workspaceId} not found`)
    }
    const path = managedWorktreePath(workspace.rootPath, input.threadId)
    const release = await this.acquireWriteLock(canonical(path), input.threadId)
    try {
      const thread = this.store.threads.get(input.threadId)
      if (!thread) {
        throw new Error(`thread ${input.threadId} not found`)
      }
      if (thread.workspaceId !== input.workspaceId) {
        throw new Error("thread does not belong to the workspace")
      }
      if (thread.worktreeId) {
        const existing = this.store.worktrees.get(thread.worktreeId)
        if (existing?.status === "active") {
          throw new Error(
            `thread ${input.threadId} already has an active worktree`,
          )
        }
      }

      if (this.activeWorktreeForTop(path)) {
        throw new Error("path already has an active worktree")
      }
      const top = (
        await runGit(input.repoPath, ["rev-parse", "--show-toplevel"])
      ).stdout.trim()
      const baseRef = (
        await runGit(top, ["rev-parse", input.baseRef ?? "HEAD"])
      ).stdout.trim()

      // Converge leftovers from a crashed previous lifecycle, then recreate.
      await runGit(top, ["worktree", "prune"]).catch(() => undefined)
      if (existsSync(path)) {
        await rm(path, { recursive: true, force: true })
      }
      await mkdir(dirname(path), { recursive: true })
      await excludeManagedDir(top)
      const branch = await this.addWorktree(top, path, input.threadId, baseRef)

      const worktree = this.store.worktrees.create({
        workspaceId: input.workspaceId,
        repoPath: top,
        path,
        branch,
        baseRef,
      })
      this.store.threads.bindWorktree(input.threadId, worktree.id)
      return worktree
    } finally {
      release()
    }
  }

  /** Prefers `heph/<threadId>`; falls back to a unique branch when the
   * deterministic name survives from an earlier lifecycle. */
  private async addWorktree(
    top: string,
    path: string,
    threadId: string,
    baseRef: string,
  ): Promise<string> {
    const branch = `heph/${threadId}`
    try {
      await runGit(top, ["worktree", "add", "-b", branch, path, baseRef])
      return branch
    } catch (err) {
      if (!(err instanceof GitError) || !/already exists/i.test(err.stderr)) {
        throw err
      }
    }
    const fallback = `heph/${threadId}-${Date.now().toString(36)}`
    await runGit(top, ["worktree", "add", "-b", fallback, path, baseRef])
    return fallback
  }

  async createCheckpoint(
    worktreePath: string,
    options: { maxFileBytes?: number; checkpointId?: string } = {},
  ): Promise<CheckpointOutcome> {
    const top = await this.toplevelOf(worktreePath)
    const outcome = await writeCheckpoint(top, options)
    return {
      ...outcome,
      worktreeId: this.worktreeIdForTop(top),
    }
  }

  async getUnifiedDiff(
    worktreePath: string,
    baseRef?: string,
  ): Promise<string> {
    const top = await this.toplevelOf(worktreePath)
    const base = baseRef ?? this.activeWorktreeForTop(top)?.baseRef ?? "HEAD"
    return getUnifiedDiffForTop(top, base)
  }

  async getWorktreeStatus(worktreeId: string): Promise<WorktreeStatus> {
    const worktree = this.store.worktrees.get(worktreeId)
    if (!worktree) {
      throw new Error(`worktree ${worktreeId} not found`)
    }
    const activeTurns = this.activeTurnCountForWorktree(worktree)
    if (!existsSync(worktree.path)) {
      return {
        worktreeId: worktree.id,
        path: worktree.path,
        branch: worktree.branch,
        dirty: false,
        changedFiles: 0,
        activeTurns,
        isGit: false,
      }
    }
    try {
      const { stdout } = await runGit(worktree.path, [
        "status",
        "--porcelain",
        "-uall",
      ])
      const changedFiles = stdout
        .split(/\r?\n/)
        .filter((line) => line.length > 0).length
      return {
        worktreeId: worktree.id,
        path: worktree.path,
        branch: worktree.branch,
        dirty: changedFiles > 0,
        changedFiles,
        activeTurns,
        isGit: true,
      }
    } catch {
      return {
        worktreeId: worktree.id,
        path: worktree.path,
        branch: worktree.branch,
        dirty: false,
        changedFiles: 0,
        activeTurns,
        isGit: false,
      }
    }
  }

  /**
   * Converges a worktree away, DB-first (architecture Red Line #5): the
   * `worktree.remove` command transaction re-parents bound threads to the
   * workspace (preserving `originCwd`) and appends a `git.worktree.remove`
   * outbox effect on the `worktree` lane; disk removal happens strictly
   * after the synchronous SQLite transaction commits. Refuses removal if
   * any bound thread still has a `running` or `waiting_gate` turn. A
   * second call for an already-removed (or missing) worktree skips the
   * dispatch and still ensures disk cleanup — an idempotent, no-throw no-op.
   */
  async removeWorktree(worktreeId: string): Promise<void> {
    const worktree = this.store.worktrees.get(worktreeId)
    if (!worktree || worktree.status === "removed") {
      await this.cleanupWorktreeDisk({
        worktreeId,
        path: worktree?.path,
      })
      return
    }
    const activeTurns = this.activeTurnCountForWorktree(worktree)
    if (activeTurns > 0) {
      throw new Error(
        `cannot remove worktree ${worktreeId}: ${activeTurns} active turn(s) still running or waiting for a gate`,
      )
    }
    this.store.orchestrator.dispatch({
      type: "worktree.remove",
      worktreeId,
      effects: [
        {
          lane: "worktree",
          kind: WORKTREE_EFFECT,
          payload: { worktreeId, path: worktree.path },
        },
      ],
    })
    await this.cleanupWorktreeDisk({
      worktreeId,
      path: worktree.path,
    })
  }

  /**
   * Idempotent disk-side convergence for `git.worktree.remove` — used
   * inline after the removal transaction commits and as the outbox
   * effect-handler entrypoint for replay after a daemon restart.
   */
  async cleanupWorktreeDisk(payload: {
    worktreeId: string
    path?: string
  }): Promise<void> {
    const targetPath = payload.path
    if (!targetPath) {
      return
    }
    const release = await this.acquireWriteLock(
      canonical(targetPath),
      payload.worktreeId,
    )
    try {
      const worktree = this.store.worktrees.get(payload.worktreeId)
      if (
        worktree?.status === "active" ||
        this.activeWorktreeForTop(targetPath)
      ) {
        return
      }
      const repoTop = worktree?.repoPath
      if (repoTop) {
        try {
          await runGit(repoTop, ["worktree", "remove", "--force", targetPath])
        } catch {
          // Already gone, or never a registered worktree — both fine.
        }
        try {
          await runGit(repoTop, ["worktree", "prune"])
        } catch {
          // Metadata already clean.
        }
      }
      if (isManagedWorktreePath(targetPath)) {
        await rm(targetPath, { recursive: true, force: true })
      }
    } finally {
      release()
    }
  }

  /** Outbox effect-handler adapter: executes `git.worktree.remove` effects. */
  async handleEffect(effect: EffectRequest): Promise<void> {
    if (effect.kind !== WORKTREE_EFFECT) {
      return
    }
    const payload = effect.payload as
      | { worktreeId?: string; path?: string }
      | undefined
    if (!payload?.worktreeId || !payload.path) {
      return
    }
    await this.cleanupWorktreeDisk({
      worktreeId: payload.worktreeId,
      path: payload.path,
    })
  }

  private activeTurnCountForWorktree(worktree: Worktree): number {
    let count = 0
    for (const channel of this.store.channels.listByWorkspace(
      worktree.workspaceId,
    )) {
      for (const thread of this.store.threads.listByChannel(channel.id)) {
        if (thread.worktreeId !== worktree.id) continue
        for (const turn of this.store.turns.listByThread(thread.id)) {
          if (turn.status === "running" || turn.status === "waiting_gate") {
            count += 1
          }
        }
      }
    }
    return count
  }

  private activeWorktreeForTop(top: string): Worktree | undefined {
    const resolved = canonical(top)
    return this.store.worktrees
      .list()
      .find(
        (worktree) =>
          worktree.status === "active" && canonical(worktree.path) === resolved,
      )
  }

  private worktreeIdForTop(top: string): string | undefined {
    return this.activeWorktreeForTop(top)?.id
  }

  private async toplevelOf(dir: string): Promise<string> {
    return (await runGit(dir, ["rev-parse", "--show-toplevel"])).stdout.trim()
  }
}
