import { randomUUID } from "node:crypto"
import { lstatSync, realpathSync } from "node:fs"
import { mkdir, readFile } from "node:fs/promises"
import { basename, dirname, resolve } from "node:path"
import { writeFileAtomic } from "@heph/node-kit/fs"
import {
  GitError,
  resolveGitCommonDir,
  resolveGitToplevel,
  runGit,
} from "@heph/node-kit/git"
import type { Worktree } from "@heph/protocol"
import type { EffectRequest, HephStore } from "@heph/store"
import { type CheckpointOutcome, writeCheckpoint } from "./checkpoint.js"
import { status } from "./git-actions.js"
import { parseProjectConfig, runWorktreeHook } from "./project-config.js"
import {
  applySharedDirectories,
  applyWorktreeInclude,
} from "./worktree-include.js"
import { PathWriteLock } from "./write-lock.js"

export const WORKTREE_EFFECT = "worktree.remove"

export interface WorktreeManagerOptions {
  getSetupPolicy?: () => "auto" | "skip" | Promise<"auto" | "skip">
  logger?: (message: string) => void
}

export interface CreateForThreadInput {
  workspaceId: string
  repoPath: string
  threadId: string
  baseRef?: string
}

export interface WorktreeStatus extends Awaited<ReturnType<typeof status>> {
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
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error
    return resolve(targetPath)
  }
}

/** `<workspaceRoot>/.heph/worktrees/<threadId>` — managed, git-excluded. */
export function managedWorktreePath(
  workspaceRoot: string,
  threadId: string,
): string {
  const root = realpathSync(workspaceRoot)
  const parent = resolve(root, ".heph", "worktrees")
  const target = resolve(parent, threadId)
  if (
    !threadId ||
    basename(target) !== threadId ||
    dirname(target) !== parent ||
    [dirname(parent), parent].some((dir) => entry(dir)?.isSymbolicLink())
  ) {
    throw new Error("Invalid managed worktree path")
  }
  return target
}

function entry(path: string) {
  return lstatSync(path, { throwIfNoEntry: false })
}

const metadataLocks = new PathWriteLock()

async function excludeManagedDir(common: string): Promise<void> {
  await metadataLocks.withWriteLock(common, "worktree.exclude", async () => {
    const file = resolve(common, "info", "exclude")
    const current = await readFile(file, "utf8").catch(
      (error: NodeJS.ErrnoException) => {
        if (error.code === "ENOENT") return ""
        throw error
      },
    )
    if (current.split(/\r?\n/).includes(".heph/")) return
    const separator = current === "" || current.endsWith("\n") ? "" : "\n"
    await writeFileAtomic(file, `${current + separator}.heph/\n`, {
      mode: 0o644,
    })
  })
}

// Adopt only an exact clean checkout from an interrupted provision. Never
// delete a collision, even when status cannot be read.
async function canResume(
  path: string,
  common: string,
  branch: string,
  base: string,
) {
  if (!entry(path)?.isDirectory() || !entry(resolve(path, ".git"))?.isFile())
    return false
  try {
    return (
      (await resolveGitCommonDir(path)) === common &&
      (await resolveGitToplevel(path)) === path &&
      (
        await runGit(path, [
          "status",
          "--porcelain",
          "--untracked-files=all",
          "--ignored",
        ])
      ).stdout === "" &&
      (await runGit(path, ["rev-parse", "HEAD"])).stdout.trim() === base &&
      (await runGit(path, ["branch", "--show-current"])).stdout.trim() ===
        branch
    )
  } catch {
    return false
  }
}

export type WorktreeCleanupResult =
  | { kind: "removed" }
  | { kind: "already_absent" }
  | { kind: "path_reused" }
  | { kind: "failed"; error: string; retryable: boolean }

type CleanupPayload = { worktreeId: string; path?: string }

export class WorktreeManager {
  constructor(
    readonly store: HephStore,
    private readonly locks: PathWriteLock = new PathWriteLock(),
    private readonly maxFileBytes?: number,
    private readonly options: WorktreeManagerOptions = {},
  ) {}

  acquireWriteLock(targetPath: string, ownerId: string): Promise<() => void> {
    return this.locks.acquire(targetPath, ownerId)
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
    let path = managedWorktreePath(workspace.rootPath, input.threadId)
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
      const top = await resolveGitToplevel(input.repoPath)
      const baseRef = (
        await runGit(top, ["rev-parse", input.baseRef ?? "HEAD"])
      ).stdout.trim()

      const common = await resolveGitCommonDir(top)
      await excludeManagedDir(common)
      const registered = (
        await runGit(top, ["worktree", "list", "--porcelain", "-z"])
      ).stdout.split("\0")
      let slug = input.threadId
      let branch = `heph/${slug}`
      path = managedWorktreePath(workspace.rootPath, slug)
      if (
        !registered.includes(`worktree ${path}`) ||
        !(await canResume(path, common, branch, baseRef))
      ) {
        while (
          entry(path) ||
          registered.includes(`worktree ${path}`) ||
          this.activeWorktreeForTop(path)
        ) {
          slug = `${input.threadId}-${randomUUID()}`
          path = managedWorktreePath(workspace.rootPath, slug)
        }
        await mkdir(dirname(path), { recursive: true })
        if (realpathSync(dirname(path)) !== dirname(path))
          throw new Error("Invalid managed root")
        branch = await this.addWorktree(top, path, slug, baseRef)
        const primary = registered[0].slice("worktree ".length)
        await this.prepare(primary, path, workspace.name)
      }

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

  private readonly setups = new Map<string, AbortController>()

  private warn(message: string) {
    const log = this.options.logger ?? console.warn
    log(`[worktree] ${message}`)
  }

  private async bestEffort(label: string, task: () => Promise<void>) {
    try {
      await task()
    } catch (error) {
      this.warn(`${label}: ${String(error)}`)
    }
  }

  private async prepare(root: string, path: string, name: string) {
    await this.bestEffort("sharedDirectories", async () => {
      const primary = parseProjectConfig(root)
      for (const warning of primary.warnings) this.warn(warning)
      const dirs = primary.config?.worktree?.sharedDirectories
      if (!dirs?.length) return
      const result = await applySharedDirectories(root, path, dirs)
      for (const warning of result.warnings) this.warn(warning)
    })
    await this.bestEffort(".worktreeinclude", async () => {
      const result = await applyWorktreeInclude(root, path)
      for (const warning of result.warnings) this.warn(warning)
    })
    await this.bestEffort("setup", () => this.hook("setup", root, path, name))
  }

  private async hook(
    kind: "setup" | "settle",
    root: string,
    path: string,
    name: string,
  ) {
    const project = parseProjectConfig(kind === "setup" ? path : root)
    for (const warning of project.warnings) this.warn(warning)
    const config = project.config?.worktree
    const script = config?.[kind]
    if (!script || (await this.options.getSetupPolicy?.()) === "skip") return
    const env = {
      HEPH_ROOT_PATH: root,
      HEPH_WORKTREE_PATH: path,
      HEPH_WORKSPACE_NAME: name,
    }
    if (kind === "setup" && config?.setupPolicy === "async") {
      const controller = new AbortController()
      this.setups.set(path, controller)
      void runWorktreeHook(script, env, path, 180_000, controller.signal)
        .catch((error) => {
          if (!controller.signal.aborted) this.warn(`setup: ${String(error)}`)
        })
        .finally(() => this.setups.delete(path))
    } else {
      await runWorktreeHook(
        script,
        env,
        path,
        kind === "setup" ? 180_000 : 60_000,
      )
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
    const fallback = `heph/${threadId}-${randomUUID()}`
    await runGit(top, ["worktree", "add", "-b", fallback, path, baseRef])
    return fallback
  }

  async createCheckpoint(
    worktreePath: string,
    options: { maxFileBytes?: number; checkpointId?: string } = {},
  ): Promise<CheckpointOutcome> {
    const top = await resolveGitToplevel(worktreePath)
    const outcome = await this.locks.withWriteLock(
      top,
      "worktree.createCheckpoint",
      () =>
        writeCheckpoint(top, {
          ...options,
          maxFileBytes: Math.min(
            this.maxFileBytes ?? Infinity,
            options.maxFileBytes ?? Infinity,
          ),
        }),
    )
    return {
      ...outcome,
      worktreeId: this.worktreeIdForTop(top),
    }
  }

  async getWorktreeStatus(worktreeId: string): Promise<WorktreeStatus> {
    const worktree = this.store.worktrees.get(worktreeId)
    if (!worktree) {
      throw new Error(`worktree ${worktreeId} not found`)
    }
    const activeTurns = this.activeTurnCountForWorktree(worktree)
    const metadata = {
      worktreeId: worktree.id,
      path: worktree.path,
      activeTurns,
    }
    try {
      return {
        ...metadata,
        ...(await status({ worktreePath: worktree.path })),
        isGit: true,
      }
    } catch {
      return {
        ...metadata,
        branch: worktree.branch,
        dirty: false,
        changedFiles: 0,
        isGit: false,
        clean: false,
        upstream: null,
        ahead: 0,
        behind: 0,
        staged: [],
        unstaged: [],
        untracked: [],
      }
    }
  }

  /**
   * Converges a worktree away, DB-first (architecture Red Line #5): the
   * `worktree.remove` command transaction re-parents bound threads to the
   * workspace (preserving `originCwd`) and appends a `worktree.remove`
   * outbox effect on the `worktree` lane; disk removal happens strictly
   * after the synchronous SQLite transaction commits. Refuses removal if
   * any bound thread still has a `running` or `waiting_gate` turn. A
   * second call for an already-removed (or missing) worktree skips the
   * dispatch and still ensures disk cleanup — idempotent unless disk cleanup fails.
   */
  async removeWorktree(worktreeId: string): Promise<void> {
    const worktree = this.store.worktrees.get(worktreeId)
    if (!worktree || worktree.status === "removed") {
      await this.ensureCleanup({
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
    await this.ensureCleanup({
      worktreeId,
      path: worktree.path,
    })
  }

  private readonly pending = new Map<string, Promise<WorktreeCleanupResult>>()

  cleanupWorktreeDisk(payload: CleanupPayload): Promise<WorktreeCleanupResult> {
    const key = JSON.stringify([payload.worktreeId, payload.path])
    const task = this.pending.get(key)
    if (task) return task
    const pending = this.cleanup(payload)
      .catch(
        (error): WorktreeCleanupResult => ({
          kind: "failed",
          error: String(error),
          retryable: true,
        }),
      )
      .finally(() => this.pending.delete(key))
    this.pending.set(key, pending)
    return pending
  }

  private async cleanup({
    worktreeId,
    path,
  }: CleanupPayload): Promise<WorktreeCleanupResult> {
    const row = this.store.worktrees.get(worktreeId)
    const target = path ?? row?.path
    if (!target) return { kind: "already_absent" }
    return this.locks.withWriteLock<WorktreeCleanupResult>(
      target,
      worktreeId,
      async () => {
        if (this.activeWorktreeForTop(target)) return { kind: "path_reused" }
        const workspace = row && this.store.workspaces.get(row.workspaceId)
        if (!entry(target)) return { kind: "already_absent" }
        if (
          !row ||
          !workspace ||
          row.path !== target ||
          managedWorktreePath(workspace.rootPath, basename(target)) !==
            target ||
          entry(target)?.isSymbolicLink()
        ) {
          return {
            kind: "failed",
            error: "Unverified managed worktree path",
            retryable: false,
          }
        }
        if (
          !entry(resolve(target, ".git"))?.isFile() ||
          (await resolveGitCommonDir(target)) !==
            (await resolveGitCommonDir(row.repoPath))
        ) {
          return {
            kind: "failed",
            error: "Worktree ownership changed",
            retryable: false,
          }
        }
        this.setups.get(target)?.abort()
        await this.bestEffort("settle", async () => {
          const list = await runGit(row.repoPath, [
            "worktree",
            "list",
            "--porcelain",
            "-z",
          ])
          const primary = list.stdout
            .split("\0", 1)[0]
            .slice("worktree ".length)
          await this.hook("settle", primary, target, workspace.name)
        })
        try {
          await runGit(row.repoPath, ["worktree", "remove", "--force", target])
        } catch (error) {
          if (
            !entry(target) &&
            error instanceof GitError &&
            /not a working tree|No such file or directory/.test(error.message)
          )
            return { kind: "already_absent" }
          throw error
        }
        if (entry(target)) throw new Error("Worktree directory still exists")
        return { kind: "removed" }
      },
    )
  }

  private async ensureCleanup(payload: CleanupPayload) {
    const result = await this.cleanupWorktreeDisk(payload)
    if (result.kind === "failed")
      throw Object.assign(new Error(result.error), {
        retryable: result.retryable,
      })
  }

  async handleEffect(
    effect: Pick<EffectRequest, "kind" | "payload">,
  ): Promise<void> {
    if (effect.kind !== WORKTREE_EFFECT) return
    const payload = effect.payload as Partial<CleanupPayload> | undefined
    if (
      typeof payload?.worktreeId !== "string" ||
      !payload.worktreeId ||
      typeof payload.path !== "string" ||
      !payload.path
    )
      throw new Error("Invalid worktree removal payload")
    await this.ensureCleanup({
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
}
