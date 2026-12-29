import { sep } from "node:path"
import type { HostContext } from "@heph/kernel"
import {
  parsePorcelainStatusV2,
  resolveGitToplevel,
  runGit,
} from "@heph/node-kit/git"
import type { Worktree } from "@heph/protocol"
import { z } from "zod"

async function inspectCheckout(path: string) {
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
  return { git, parsed, summary }
}
async function inspectGit(tree: Worktree) {
  const { git, parsed, summary } = await inspectCheckout(tree.path)
  const baseRef = tree.baseRef ?? "HEAD"
  const [counts, stat, local, paths] = await Promise.all([
    git("rev-list", "--left-right", "--count", `${baseRef}...HEAD`, "--"),
    git("diff", "--no-ext-diff", "--no-renames", "--numstat", baseRef, "--"),
    git("rev-list", "--count", "HEAD", "--not", "--remotes", baseRef, "--"),
    git("worktree", "list", "--porcelain", "-z"),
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
    nestedWorktree: paths
      .split("\0")
      .some((line) => line.startsWith(`worktree ${tree.path}${sep}`)),
  }
}

export function registerInspection(host: HostContext) {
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
          const path = thread?.repoPath ?? workspace.rootPath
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
        let inspection = pending.get(tree.id)
        if (!inspection) {
          if (pending.size >= 4) throw new Error("Worktree inspection busy")
          inspection = inspectGit(tree).finally(() => pending.delete(tree.id))
          pending.set(tree.id, inspection)
        }
        const git = await inspection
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
        if (method === "worktree.inspect") return result
        const bound = "SELECT id FROM threads WHERE worktree_id=?"
        const ids = (query: string) =>
          store
            .sql(query)
            .all(tree.id)
            .map((row) => String(row.id))
        const threadIds = ids(bound)
        const activeTurnIds = ids(
          `SELECT id FROM turns WHERE thread_id IN (${bound}) AND status IN ('queued','running','waiting_gate')`,
        )
        const pendingGateIds = ids(
          `SELECT id FROM decision_gates WHERE thread_id IN (${bound}) AND status='pending'`,
        )
        const queuedDeliveryIds = ids(
          `SELECT id FROM message_deliveries WHERE thread_id IN (${bound}) AND status IN ('queued','paused','claimed')`,
        )
        const activeTaskIds = store.delegatedTasks
          .listActive(tree.workspaceId)
          .filter(
            (task) =>
              task.worktreeId === tree.id ||
              threadIds.includes(task.childThreadId) ||
              threadIds.includes(task.parentThreadId),
          )
          .map((task) => task.id)
        const blockers = Object.entries({
          writer: owner,
          turns: activeTurnIds.length,
          tasks: activeTaskIds.length,
          gates: pendingGateIds.length,
          deliveries: queuedDeliveryIds.length,
          dirty: git.dirtyCount,
          untracked: git.untrackedCount,
          unpushed: git.unpushedCount,
          nested: git.nestedWorktree,
        })
          .filter(([, value]) => value)
          .map(([key]) => key)
        return {
          ...result,
          threadIds,
          activeTurnIds,
          pendingGateIds,
          queuedDeliveryIds,
          activeTaskIds,
          blockers,
          canRemove: !blockers.length,
        }
      },
    })
  }
}
