import { createHash, randomUUID } from "node:crypto"
import { lstatSync, realpathSync, unlinkSync, writeFileSync } from "node:fs"
import { mkdir } from "node:fs/promises"
import { basename, dirname, isAbsolute, resolve } from "node:path"
import {
  canonicalizeExistingAncestor,
  isLexicallyContained,
} from "@heph/node-kit/fs"
import {
  GitError,
  listGitWorktrees,
  resolveCommitSha,
  resolveGitCommonDir,
  resolveGitToplevel,
  runGit,
} from "@heph/node-kit/git"
import {
  DEFAULT_WORKTREE_BRANCH_PREFIX,
  normalizeWorktreeBranchPrefix,
  type Worktree,
} from "@heph/protocol"
import type { EffectRequest, HephStore } from "@heph/store"
import { type CheckpointOutcome, writeCheckpoint } from "./checkpoint.js"
import { status } from "./git-actions.js"
import {
  checkoutIdentity,
  checkoutPath,
  diskBlockers,
  inspectGit,
} from "./inspect.js"
import { parseProjectConfig, runWorktreeHook } from "./project-config.js"
import {
  applySharedDirectories,
  applyWorktreeInclude,
} from "./worktree-include.js"
import { PathWriteLock } from "./write-lock.js"

export const WORKTREE_EFFECT = "worktree.remove"

export interface WorktreeManagerOptions {
  worktreesRoot: string
  locks?: PathWriteLock
  maxFileBytes?: number
  getSettings?: () => Promise<{
    worktreeBranchPrefix?: string
    worktreeSetupPolicy?: "auto" | "skip"
  }>
  getTerminals?: () => Promise<{ cwd: string; ptyId: string }[]>
  logger?: (message: string) => void
}

export interface CreateForThreadInput {
  workspaceId: string
  repoPath: string
  threadId: string
  baseRef?: string
}

interface IsolateInput {
  sourceThreadId: string
  title: string
  baseRef: string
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

function entry(path: string) {
  return lstatSync(path, { throwIfNoEntry: false })
}

/** Keep readable names distinct across clones and stable across workspace aliases. */
export function managedWorktreePath(
  workspaceRoot: string,
  threadId: string,
  worktreesRoot: string,
): string {
  const root = realpathSync(workspaceRoot)
  const storage = resolve(worktreesRoot)
  if (
    !isAbsolute(worktreesRoot) ||
    dirname(storage) === storage ||
    dirname(root) === root ||
    !/^[a-zA-Z0-9_-]+$/.test(threadId)
  )
    throw new Error("Invalid managed worktree path")
  const slug =
    basename(root)
      .replace(/[^A-Za-z0-9_-]+/g, "-")
      .replace(/^-+|-+$/g, "")
      .slice(0, 64) || "project"
  const hash = createHash("sha256").update(root).digest("hex").slice(0, 12)
  const parent = resolve(storage, `${slug}-${hash}`)
  const target = resolve(parent, threadId)
  if (
    canonicalizeExistingAncestor(dirname(storage)) !== dirname(storage) ||
    [storage, parent, target].some((path) => entry(path)?.isSymbolicLink())
  )
    throw new Error("Invalid managed worktree path")
  return target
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
      (await resolveCommitSha(path)) === base &&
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
interface RemovalOptions {
  force?: boolean
  orphanOnly?: boolean
  expectedThreadIds?: string[]
}

export class WorktreeManager {
  private readonly locks: PathWriteLock

  constructor(
    readonly store: HephStore,
    private readonly options: WorktreeManagerOptions,
  ) {
    this.locks = options.locks ?? new PathWriteLock()
  }

  private managedPath(root: string, id: string) {
    return managedWorktreePath(root, id, this.options.worktreesRoot)
  }

  assertManagedPath(tree: Worktree) {
    const workspace = this.store.workspaces.get(tree.workspaceId)
    if (
      !workspace ||
      this.managedPath(workspace.rootPath, basename(tree.path)) !== tree.path
    )
      throw new Error("Unverified managed worktree path")
  }

  acquireWriteLock(targetPath: string, ownerId: string): Promise<() => void> {
    return this.locks.acquire(targetPath, ownerId)
  }

  private readonly provisioning = new Map<Promise<unknown>, string>()

  async waitForProvisioning(threadIds: string[]) {
    const targets = new Set(threadIds)
    await Promise.allSettled(
      [...this.provisioning].flatMap(([job, id]) =>
        targets.has(id) ? [job] : [],
      ),
    )
  }

  async createForThread(
    input: CreateForThreadInput,
    resolveRoot?: () => Promise<string>,
  ): Promise<Worktree> {
    const result = await this.trackProvision(input.threadId, async () => {
      if (!resolveRoot) return input
      const repoPath = await resolveRoot()
      if (realpathSync(input.repoPath) !== repoPath)
        throw new Error("Git root does not match workspace scope")
      return { ...input, repoPath }
    })
    return result.worktree
  }

  async isolate(input: IsolateInput) {
    return this.trackProvision(input.sourceThreadId, () => input)
  }

  private async trackProvision(
    id: string,
    prepare: () => Promise<CreateForThreadInput> | IsolateInput,
  ) {
    if (this.disposed) throw new Error("Worktree manager disposed")
    this.store.orchestrator.assertThreadAcceptingWork(id)
    // Register synchronously so deletion waits for scope checks as well as Git.
    const job = this.waitForProvisioning([id]).then(async () =>
      this.provision(await prepare(), id),
    )
    this.provisioning.set(job, id)
    try {
      return await job
    } finally {
      this.provisioning.delete(job)
    }
  }

  private async provision(
    input: CreateForThreadInput | IsolateInput,
    id: string,
  ) {
    const existing = this.store.threads.get(id)
    if (!existing) throw new Error(`thread ${id} not found`)
    const workspaceId =
      "workspaceId" in input ? input.workspaceId : existing.workspaceId
    const workspace = this.store.workspaces.get(workspaceId)
    if (!workspace) throw new Error(`workspace ${workspaceId} not found`)
    // An isolated sibling has no database identity until Git succeeds.
    const checkoutId = "threadId" in input ? input.threadId : randomUUID()
    let path = this.managedPath(workspace.rootPath, checkoutId)
    const repo =
      "repoPath" in input
        ? input.repoPath
        : checkoutPath(this.store, workspace, existing, this)
    const common = await resolveGitCommonDir(repo)
    return this.locks.withWriteLocks([path, common], checkoutId, async () => {
      const thread = this.store.threads.get(id)
      if (!thread) throw new Error(`thread ${id} not found`)
      if (thread.workspaceId !== workspaceId)
        throw new Error("thread does not belong to the workspace")
      if ("threadId" in input && thread.worktreeId) {
        const bound = this.store.worktrees.get(thread.worktreeId)
        if (bound?.status === "active") {
          throw new Error(`thread ${id} already has an active worktree`)
        }
      }

      if (this.activeWorktreeForTop(path)) {
        throw new Error("path already has an active worktree")
      }
      const top = await resolveGitToplevel(repo)
      if ((await resolveGitCommonDir(top)) !== common)
        throw new Error("Source repository changed")
      const baseRef = await resolveCommitSha(top, input.baseRef)

      const settings = await this.options.getSettings?.()
      const prefix =
        normalizeWorktreeBranchPrefix(settings?.worktreeBranchPrefix ?? "") ??
        DEFAULT_WORKTREE_BRANCH_PREFIX
      const registered = (await listGitWorktrees(top)).map((tree) => tree.path)
      const primary = registered[0]
      // A clean Git status cannot tell us whether a hook already ran. This
      // marker covers the non-idempotent phase through publication, including
      // fallback paths selected after a collision.
      const marker = `${path}.setup-running`
      if (entry(marker))
        throw new Error(
          `Interrupted setup: review the checkout recorded in ${marker} before removing the marker`,
        )
      let slug = checkoutId
      let branch = prefix + slug
      path = this.managedPath(workspace.rootPath, slug)
      if (
        !registered.includes(path) ||
        !(await canResume(path, common, branch, baseRef))
      ) {
        while (
          entry(path) ||
          registered.includes(path) ||
          this.activeWorktreeForTop(path)
        ) {
          slug = `${checkoutId}-${randomUUID()}`
          path = this.managedPath(workspace.rootPath, slug)
        }
        await mkdir(dirname(path), { recursive: true })
        if (realpathSync(dirname(path)) !== dirname(path))
          throw new Error("Invalid managed root")
        branch = await this.addWorktree(top, path, prefix + slug, baseRef)
      }

      if (this.managedPath(workspace.rootPath, slug) !== path)
        throw new Error("Managed worktree path changed")
      const identity = checkoutIdentity(path)
      if (!identity) throw new Error("Invalid managed checkout")
      // Reconcile file preparation even for an interrupted, clean checkout.
      await this.prepare(primary, path)
      const verifyCheckout = (current = checkoutIdentity(path)) => {
        if (
          current !== identity ||
          this.managedPath(workspace.rootPath, slug) !== path
        )
          throw new Error("Managed worktree path changed")
      }
      let marked = false
      try {
        await this.hook("setup", primary, path, workspace.name, (current) => {
          verifyCheckout(current)
          writeFileSync(marker, path, { flag: "wx", mode: 0o600 })
          marked = true
        })
        if (this.disposed) throw new Error("Worktree manager disposed")
        verifyCheckout()
        // Publish the checkout and its binding together after all Git I/O.
        const result = this.store.orchestrator.transaction(() => {
          const worktree = this.store.worktrees.create({
            workspaceId,
            repoPath: primary,
            path,
            branch,
            baseRef,
            checkoutIdentity: identity,
          })
          if ("threadId" in input) {
            return {
              thread: this.store.threads.bindWorktree(id, worktree.id),
              worktree,
            }
          }
          const source = this.store.threads.get(id)
          if (!source || checkoutPath(this.store, workspace, source) !== repo)
            throw new Error("Source checkout changed")
          const sibling = this.store.threads.create({
            preallocatedThreadId: checkoutId,
            workspaceId,
            channelId: source.channelId,
            title: input.title,
            activeAgentProfileId: source.activeAgentProfileId,
            permissionPolicyCeiling: source.permissionPolicyCeiling,
            worktreeId: worktree.id,
            repoPath: worktree.path,
          })
          return { thread: sibling, worktree }
        })
        if (marked)
          await this.bestEffort("clear setup marker", async () =>
            unlinkSync(marker),
          )
        return result
      } catch (error) {
        await this.stopSetup(identity)
        throw error
      }
    })
  }

  private disposed = false
  private readonly setups = new Map<
    string,
    { controller: AbortController; done: Promise<unknown> }
  >()

  private async stopSetup(identity: string) {
    const job = this.setups.get(identity)
    job?.controller.abort()
    await job?.done
  }

  async dispose() {
    this.disposed = true
    await Promise.all(
      [...this.setups.keys()].map((identity) => this.stopSetup(identity)),
    )
  }

  async inspectConsumers(path: string) {
    path = canonical(path)
    const identity = checkoutIdentity(path)
    const terminals = (await this.options.getTerminals?.()) ?? []
    const activeTerminalIds = terminals
      .filter(({ cwd }) =>
        isLexicallyContained(path, canonicalizeExistingAncestor(cwd)),
      )
      .map(({ ptyId }) => ptyId)
    return {
      activeTerminalIds,
      blockers: [
        ...(identity && this.setups.has(identity) ? ["setup"] : []),
        ...(activeTerminalIds.length ? ["terminals"] : []),
      ],
    }
  }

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

  private async prepare(root: string, path: string) {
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
  }

  private async hook(
    kind: "setup" | "settle",
    root: string,
    path: string,
    name: string,
    beforeSetup?: (identity: string) => void,
  ) {
    const project = parseProjectConfig(kind === "setup" ? path : root)
    for (const warning of project.warnings) this.warn(warning)
    const config = project.config?.worktree
    const script = config?.[kind]
    if (
      !script ||
      (await this.options.getSettings?.())?.worktreeSetupPolicy === "skip"
    )
      return
    const env = {
      HEPH_ROOT_PATH: root,
      HEPH_WORKTREE_PATH: path,
      HEPH_WORKSPACE_NAME: name,
    }
    if (kind === "settle") {
      await runWorktreeHook(script, env, path, 60_000)
      return
    }
    if (this.disposed) throw new Error("Worktree manager disposed")
    const identity = checkoutIdentity(path)
    if (!identity || this.setups.has(identity))
      throw new Error("Invalid or busy setup checkout")
    beforeSetup?.(identity)
    const controller = new AbortController()
    const done = runWorktreeHook(script, env, path, 180_000, controller.signal)
      .catch((error) => {
        if (!controller.signal.aborted) this.warn(`setup: ${String(error)}`)
      })
      .finally(() => this.setups.delete(identity))
    this.setups.set(identity, { controller, done })
    if (config?.setupPolicy !== "async") await done
  }

  /** Prefers the configured prefix plus thread ID; falls back to a unique branch when the
   * deterministic name survives from an earlier lifecycle. */
  private async addWorktree(
    top: string,
    path: string,
    branch: string,
    baseRef: string,
  ): Promise<string> {
    try {
      await runGit(top, ["worktree", "add", "-b", branch, path, baseRef])
      return branch
    } catch (err) {
      if (!(err instanceof GitError) || !/already exists/i.test(err.stderr)) {
        throw err
      }
    }
    const fallback = `${branch}-${randomUUID()}`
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
            this.options.maxFileBytes ?? Infinity,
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
    if (worktree?.status !== "active") {
      throw new Error(`active worktree ${worktreeId} not found`)
    }
    const activeTurns =
      this.store.orchestrator.inspectWorktreeRemoval(worktreeId).activeTurnIds
        .length
    const metadata = {
      worktreeId: worktree.id,
      path: worktree.path,
      activeTurns,
    }
    try {
      this.assertManagedPath(worktree)
      return {
        ...metadata,
        ...(await status({ worktreePath: worktree.path })),
        isGit: true,
      }
    } catch {
      return {
        ...metadata,
        branch: worktree.branch,
        headSha: null,
        detached: false,
        unborn: false,
        conflicts: [],
        snapshotFingerprint: "",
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

  /** Preview, synchronous DB convergence and disk cleanup share one path
   * lease. An outbox replay has no continuing authorization to force Git. */
  async removeWorktree(worktreeId: string, options: RemovalOptions = {}) {
    const tree = this.store.worktrees.get(worktreeId)
    if (!tree) return
    if (
      !options.force &&
      this.locks.describe(tree.path) &&
      !this.pending.has(JSON.stringify([worktreeId, tree.path]))
    )
      throw new Error("Cannot remove worktree: active writer")
    const expectedThreadIds =
      options.expectedThreadIds ??
      this.store.orchestrator.inspectWorktreeRemoval(worktreeId).threadIds
    await this.ensureCleanup(
      { worktreeId, path: tree.path },
      {
        force: options.force ?? false,
        orphanOnly: options.orphanOnly ?? false,
        expectedThreadIds: expectedThreadIds.toSorted(),
      },
    )
  }

  private readonly pending = new Map<
    string,
    { intent: string | undefined; result: Promise<WorktreeCleanupResult> }
  >()

  cleanupWorktreeDisk(payload: CleanupPayload): Promise<WorktreeCleanupResult> {
    return this.scheduleCleanup(payload)
  }

  private scheduleCleanup(payload: CleanupPayload, request?: RemovalOptions) {
    const { worktreeId } = payload
    const target = payload.path ?? this.store.worktrees.get(worktreeId)?.path
    if (!target)
      return Promise.resolve<WorktreeCleanupResult>({ kind: "already_absent" })
    const key = JSON.stringify([worktreeId, target])
    const intent = JSON.stringify(request)
    const tail = this.pending.get(key)
    if (tail && tail.intent === intent) return tail.result
    // Only share the queue tail. A different intent (including disk-only
    // replay) must inspect the state left by the preceding attempt.
    const result = Promise.resolve(tail?.result)
      .then(async () => {
        const row = this.store.worktrees.get(worktreeId)
        const common =
          row && entry(target)
            ? await resolveGitCommonDir(row.repoPath)
            : undefined
        return this.locks.withWriteLocks(
          common ? [target, common] : [target],
          worktreeId,
          () => this.cleanupLocked(worktreeId, target, common, request),
        )
      })
      .catch(
        (error): WorktreeCleanupResult => ({
          kind: "failed",
          error: String(error),
          retryable: true,
        }),
      )
      .finally(() => {
        if (this.pending.get(key)?.result === result) this.pending.delete(key)
      })
    this.pending.set(key, { intent, result })
    return result
  }

  private async cleanupLocked(
    worktreeId: string,
    target: string,
    common: string | undefined,
    request?: RemovalOptions,
  ): Promise<WorktreeCleanupResult> {
    const row = this.store.worktrees.get(worktreeId)
    const active = this.activeWorktreeForTop(target)
    if (active && (!request || active.id !== worktreeId))
      return { kind: "path_reused" }
    const workspace = row && this.store.workspaces.get(row.workspaceId)
    const initial = entry(target)
    if (!initial && !active) return { kind: "already_absent" }
    if (!row || !workspace || row.path !== target) {
      return {
        kind: "failed",
        error: "Unverified managed worktree path",
        retryable: false,
      }
    }
    this.assertManagedPath(row)
    const identity =
      row.checkoutIdentity ??
      (request && !request.orphanOnly ? checkoutIdentity(target) : undefined)
    const verify = async () => {
      this.assertManagedPath(row)
      if (
        !identity ||
        checkoutIdentity(target) !== identity ||
        (await resolveGitToplevel(target)) !== target ||
        (await resolveGitCommonDir(target)) !== common ||
        (await resolveGitCommonDir(row.repoPath)) !== common
      )
        throw new Error("Worktree ownership changed")
      if (request?.force !== true) {
        const blockers = diskBlockers(await inspectGit(row, true))
        blockers.push(...(await this.inspectConsumers(target)).blockers)
        if (blockers.length)
          throw new Error(`Cannot remove worktree: ${blockers.join(", ")}`)
      }
      if (checkoutIdentity(target) !== identity)
        throw new Error("Worktree ownership changed")
    }

    if (request && row.status === "active") {
      this.store.orchestrator.assertWorktreeRemovable(worktreeId, request)
      if (initial) await verify()
      // The command rechecks all DB blockers after the last asynchronous read.
      this.store.orchestrator.dispatch({
        type: "worktree.remove",
        worktreeId,
        ...request,
        effects: [
          {
            lane: "worktree",
            kind: WORKTREE_EFFECT,
            payload: { worktreeId, path: target },
          },
        ],
      })
    } else {
      await verify()
    }
    if (identity) await this.stopSetup(identity)
    if (!initial) return { kind: "already_absent" }
    if (this.activeWorktreeForTop(target)) return { kind: "path_reused" }
    await this.bestEffort("settle", async () => {
      const primary = (await listGitWorktrees(row.repoPath))[0].path
      if (checkoutIdentity(target) !== identity)
        throw new Error("Worktree ownership changed")
      await this.hook("settle", primary, target, workspace.name)
    })
    // Keep the orphan reviewable if the post-hook inspection fails or
    // Git itself refuses removal after a last-moment edit.
    try {
      await verify()
      if (this.activeWorktreeForTop(target)) return { kind: "path_reused" }
      await runGit(row.repoPath, [
        "worktree",
        "remove",
        ...(request?.force === true ? ["--force"] : []),
        target,
      ])
      if (entry(target)) throw new Error("Worktree directory still exists")
      return { kind: "removed" }
    } catch (error) {
      if (
        !entry(target) &&
        error instanceof GitError &&
        /not a working tree|No such file or directory/.test(error.message)
      )
        return { kind: "already_absent" }
      if (
        request &&
        identity &&
        checkoutIdentity(target) === identity &&
        !this.activeWorktreeForTop(target)
      )
        this.store.orchestrator.dispatch({
          type: "worktree.retain",
          worktreeId,
        })
      throw error
    }
  }

  private async ensureCleanup(
    payload: CleanupPayload,
    request?: RemovalOptions,
  ) {
    const result = await this.scheduleCleanup(payload, request)
    if (result.kind === "failed")
      throw Object.assign(new Error(result.error), {
        retryable: result.retryable,
      })
    if (
      request &&
      result.kind === "path_reused" &&
      this.store.worktrees.get(payload.worktreeId)?.status === "active"
    )
      throw new Error("Worktree ownership changed")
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
