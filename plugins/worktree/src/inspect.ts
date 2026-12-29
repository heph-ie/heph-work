import { createHash } from "node:crypto"
import { lstatSync } from "node:fs"
import { readdir } from "node:fs/promises"
import { join, sep } from "node:path"
import type { HostContext } from "@heph/kernel"
import {
  parsePorcelainStatusV2,
  resolveGitToplevel,
  runGit,
} from "@heph/node-kit/git"
import type { Thread, Workspace, Worktree } from "@heph/protocol"
import { z } from "zod"
import { inspectIndex } from "./git-actions.js"
import type { WorktreeManager } from "./worktree-manager.js"

/** Git can register a different checkout of the same repo at the same
 * path. Directory and link-file creation times survive ordinary edits. */
export function checkoutIdentity(path: string) {
  const stat = (file: string) =>
    lstatSync(file, { bigint: true, throwIfNoEntry: false })
  const dir = stat(path)
  const link = stat(join(path, ".git"))
  if (!dir?.isDirectory() || !link?.isFile()) return undefined
  const identity = [dir, link]
    .map((s) => [s.dev, s.ino, s.birthtimeNs].join("/"))
    .join(":")
  return createHash("sha256").update(identity).digest("hex")
}

async function inspectCheckout(path: string, removal = false) {
  const git = async (...args: string[]) =>
    (
      await runGit(path, args, {
        timeoutMs: 5000,
        env: { GIT_OPTIONAL_LOCKS: "0" },
      })
    ).stdout
  const status = await git(
    "status",
    "--porcelain=v2",
    "--branch",
    "-z",
    "--untracked-files=all",
    ...(removal ? ["--ignored=matching", "--ignore-submodules=none"] : []),
  )
  const parsed = parsePorcelainStatusV2(status)
  const { branch, untracked } = parsed
  const headSha =
    status
      .split("\0")
      .find((line) => line.startsWith("# branch.oid "))
      ?.slice(13) ?? ""
  const dirtyCount = parsed.entries.length - untracked.length
  const untrackedCount = untracked.length
  const isDetached = branch === "(detached)"
  const summary = {
    branch: isDetached ? null : branch,
    headSha: headSha === "(initial)" ? "" : headSha,
    isDetached,
    dirtyCount,
    untrackedCount,
  }
  const ignored = status.split("\0").filter((row) => row.startsWith("! "))
  return { git, parsed, summary, ignored }
}

async function hasPopulatedGitlink(root: string, gitlinks: string[]) {
  for (const path of gitlinks) {
    const dir = join(root, path)
    const stat = lstatSync(dir, { throwIfNoEntry: false })
    // Fresh worktrees normally contain empty submodule directories.
    if (stat && (!stat.isDirectory() || (await readdir(dir)).length))
      return true
  }
  return false
}

export async function inspectGit(tree: Worktree, removal = false) {
  const { git, parsed, summary, ignored } = await inspectCheckout(
    tree.path,
    removal,
  )
  // A lost base may no longer be safe to subtract from the unpushed
  // set. Only exclude commits we can positively resolve.
  const base =
    tree.baseRef && summary.headSha
      ? await git(
          "rev-parse",
          "--verify",
          "--quiet",
          "--end-of-options",
          `${tree.baseRef}^{commit}`,
        ).then(
          (value) => value.trim(),
          () => undefined,
        )
      : undefined
  const baseRef = base ? tree.baseRef : "HEAD"
  const [counts, stat, local, paths, index] = await Promise.all([
    base
      ? git("rev-list", "--left-right", "--count", `${base}...HEAD`, "--")
      : "0 0",
    git(
      "diff",
      "--no-ext-diff",
      "--no-renames",
      "--numstat",
      summary.headSha ? (base ?? "HEAD") : "--cached",
      "--",
    ),
    summary.headSha
      ? git(
          "rev-list",
          "--count",
          "HEAD",
          "--not",
          "--remotes",
          ...(base ? [base] : []),
          "--",
        )
      : "0",
    git("worktree", "list", "--porcelain", "-z"),
    removal ? inspectIndex(tree.path) : { hiddenIndex: false, gitlinks: [] },
  ])
  const [behind, ahead] = counts.trim().split(/\s+/).map(Number)
  let additions = 0,
    deletions = 0
  for (const line of stat.split("\n")) {
    const [plus, minus] = line.split("\t")
    additions += Number(plus) || 0
    deletions += Number(minus) || 0
  }
  return {
    ...summary,
    baseRef,
    modifiedPaths: parsed.entries
      .filter((entry) => entry.status !== "??")
      .slice(0, 20)
      .map((entry) => entry.path),
    untrackedPaths: parsed.untracked.slice(0, 20),
    ahead,
    behind,
    additions,
    deletions,
    unpushedCount: Number(local),
    ignoredCount: ignored.length,
    hiddenIndex: index.hiddenIndex,
    ownershipChanged:
      !!tree.checkoutIdentity &&
      tree.checkoutIdentity !== checkoutIdentity(tree.path),
    gitLocked: paths
      .split("\0\0")
      .some(
        (record) =>
          record.startsWith(`worktree ${tree.path}\0`) &&
          record
            .split("\0")
            .some((line) => line === "locked" || line.startsWith("locked ")),
      ),
    nestedWorktree:
      paths
        .split("\0")
        .some((line) => line.startsWith(`worktree ${tree.path}${sep}`)) ||
      (await hasPopulatedGitlink(tree.path, index.gitlinks)),
  }
}

export function diskBlockers(git: Awaited<ReturnType<typeof inspectGit>>) {
  return Object.entries({
    dirty: git.dirtyCount,
    untracked: git.untrackedCount,
    ignored: git.ignoredCount,
    hiddenIndex: git.hiddenIndex,
    ownershipChanged: git.ownershipChanged,
    unpushed: git.unpushedCount,
    nested: git.nestedWorktree,
    gitLocked: git.gitLocked,
  })
    .filter(([, value]) => value)
    .map(([key]) => key)
}

export function checkoutPath(
  store: HostContext["store"],
  workspace: Workspace,
  thread?: Thread,
  manager?: WorktreeManager,
) {
  const bound = thread?.worktreeId
    ? store.worktrees.get(thread.worktreeId)
    : undefined
  if (
    thread?.worktreeId &&
    (bound?.status !== "active" || bound.workspaceId !== workspace.id)
  )
    throw new Error("Bound worktree unavailable")
  if (bound) manager?.assertManagedPath(bound)
  return bound?.path ?? thread?.repoPath ?? workspace.rootPath
}

export function registerInspection(
  host: HostContext,
  manager: WorktreeManager,
) {
  const pending = new Map<string, ReturnType<typeof inspectGit>>()
  const managed = z.object({ worktreeId: z.string().min(1) })
  const shared = z.object({
    workspaceId: z.string().min(1),
    threadId: z.string().optional(),
    probe: z.boolean().optional(),
  })
  for (const method of ["worktree.inspect", "worktree.inspectRemoval"]) {
    const inputSchema =
      method === "worktree.inspect" ? z.union([managed, shared]) : managed
    host.rpc.register({
      method,
      inputSchema,
      handler: async (raw) => {
        const params = inputSchema.parse(raw)
        const { store } = host
        if ("workspaceId" in params) {
          const workspace = store.workspaces.get(params.workspaceId)
          if (!workspace) throw new Error("Workspace not found")
          const thread = params.threadId
            ? store.threads.get(params.threadId)
            : undefined
          if (params.threadId && thread?.workspaceId !== workspace.id)
            throw new Error("Thread unavailable")
          const path = checkoutPath(store, workspace, thread, manager)
          const root = await resolveGitToplevel(path).catch(() => null)
          const owner = host.locks.describe(root ?? path)
          const lock = {
            locked: !!owner,
            activeWriterThreadId: owner
              ? (store.turns.get(owner)?.threadId ?? null)
              : null,
          }
          if (!root || params.probe) return { isGit: !!root, ...lock }
          const { parsed, summary } = await inspectCheckout(root)
          return {
            isGit: true,
            ...summary,
            baseRef: parsed.upstream ?? "HEAD",
            ahead: parsed.ahead,
            behind: parsed.behind,
            ...lock,
          }
        }
        const tree = store.worktrees.get(params.worktreeId)
        if (tree?.status !== "active") throw new Error("No active worktree")
        manager.assertManagedPath(tree)
        let inspection =
          method === "worktree.inspectRemoval"
            ? inspectGit(tree, true)
            : pending.get(tree.id)
        if (!inspection) {
          if (pending.size >= 4) throw new Error("Worktree inspection busy")
          inspection = inspectGit(tree).finally(() => pending.delete(tree.id))
          pending.set(tree.id, inspection)
        }
        const git = await inspection
        const consumers =
          method === "worktree.inspectRemoval"
            ? await manager.inspectConsumers(tree.path)
            : undefined
        if (store.worktrees.get(tree.id)?.status !== "active")
          throw new Error("Worktree removed")
        const owner = host.locks.describe(tree.path)
        const activeWriterThreadId = owner
          ? (store.turns.get(owner)?.threadId ?? null)
          : null
        const result = {
          ...git,
          isGit: true,
          locked: !!owner,
          activeWriterThreadId,
        }
        if (!consumers) return result
        const impact = store.orchestrator.inspectWorktreeRemoval(tree.id)
        const blockers = [
          ...(owner ? ["writer"] : []),
          ...consumers.blockers,
          ...impact.blockers,
          ...diskBlockers(git),
        ]
        return {
          ...result,
          ...impact,
          activeTerminalIds: consumers.activeTerminalIds,
          blockers,
          canRemove: !blockers.length,
        }
      },
    })
  }
}
