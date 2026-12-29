import { sep } from "node:path"
import type { HostContext } from "@heph/kernel"
import { runGit } from "@heph/node-kit/git"
import type { Worktree } from "@heph/protocol"
import { z } from "zod"

async function inspectGit(tree: Worktree) {
  const git = async (...args: string[]) =>
    (
      await runGit(tree.path, args, {
        timeoutMs: 5000,
        env: { GIT_OPTIONAL_LOCKS: "0" },
      })
    ).stdout
  const baseRef = tree.baseRef ?? "HEAD"
  const status = await git(
    "status",
    "--porcelain=v2",
    "--branch",
    "-z",
    "--untracked-files=all",
  )
  let headSha = "",
    branch = "",
    dirtyCount = 0,
    untrackedCount = 0
  const records = status.split("\0")
  for (let i = 0; i < records.length; i++) {
    const line = records[i]
    if (line.startsWith("# branch.oid ")) headSha = line.slice(13)
    else if (line.startsWith("# branch.head ")) branch = line.slice(14)
    else if (line.startsWith("? ")) untrackedCount++
    else if (/^[12u] /.test(line)) {
      dirtyCount++
      if (line.startsWith("2 ")) i++
    }
  }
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
  const isDetached = branch === "(detached)"
  return {
    branch: isDetached ? null : branch,
    headSha,
    baseRef,
    isDetached,
    dirtyCount,
    untrackedCount,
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
  const inputSchema = z.object({ worktreeId: z.string().min(1) })
  for (const method of ["worktree.inspect", "worktree.inspectRemoval"]) {
    host.rpc.register({
      method,
      inputSchema,
      handler: async (raw) => {
        const { worktreeId } = inputSchema.parse(raw)
        const { store } = host
        const tree = store.worktrees.get(worktreeId)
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
        const result = { ...git, activeWriterThreadId }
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
