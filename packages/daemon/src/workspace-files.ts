import { realpathSync } from "node:fs"
import path from "node:path"
import { isLexicallyContained, resolveContainedPath } from "@heph/node-kit/fs"
import type { HephStore } from "@heph/store"

export { openVerifiedRegularFile as openRegularFile } from "@heph/node-kit/fs"

export function containedPath(root: string, input: string, allowRoot = false) {
  if (!isLexicallyContained(root, path.resolve(root, input)))
    throw new Error("Path outside root")
  const real = resolveContainedPath(root, input, "workspace_existing_target")
  if (!allowRoot && real === realpathSync.native(root))
    throw new Error("Path outside root")
  return real
}

function canonical(root: string) {
  try {
    return realpathSync.native(root)
  } catch {
    return path.resolve(root)
  }
}

export function resolveWorkspaceRoot(
  store: HephStore,
  scope: { workspaceId: string; threadId?: string } | { worktreePath: string },
) {
  const root = registeredRoot(store, scope)
  if (!root) return null
  // A turn may have started before the runtime obtains its writer lease.
  // Match the actual checkout across all threads, including workspace aliases.
  const writers = store
    .sql(`
    SELECT DISTINCT COALESCE(w.path, NULLIF(t.repo_path, ''), s.root_path) AS cwd
    FROM turns u JOIN threads t ON t.id = u.thread_id
    JOIN agent_profiles a ON a.id = u.agent_profile_id
    JOIN workspaces s ON s.id = t.workspace_id
    LEFT JOIN worktrees w ON w.id = t.worktree_id
    WHERE u.status IN ('running', 'waiting_gate')
      AND a.permission_policy != 'readonly'
      AND t.permission_policy_ceiling IS NOT 'readonly'
  `)
    .all()
  if (!writers.length) return root
  const target = canonical(root.rootPath)
  return writers.some(({ cwd }) => canonical(String(cwd)) === target)
    ? { ...root, activeWriter: true }
    : root
}

function registeredRoot(
  store: HephStore,
  scope: { workspaceId: string; threadId?: string } | { worktreePath: string },
) {
  // Path-only clients may look up a known checkout, never register one.
  if ("worktreePath" in scope) {
    const worktree = store.worktrees.activeByPath(scope.worktreePath)
    if (worktree)
      return {
        workspaceId: worktree.workspaceId,
        rootPath: worktree.path,
        worktreeId: worktree.id,
        baseRef: worktree.baseRef,
      }
    const workspace = store.workspaces
      .list()
      .find(
        ({ rootPath }) =>
          rootPath === scope.worktreePath ||
          canonical(rootPath) === scope.worktreePath,
      )
    return workspace
      ? { workspaceId: workspace.id, rootPath: workspace.rootPath }
      : null
  }
  const { workspaceId, threadId } = scope
  const workspace = store.workspaces.get(workspaceId)
  if (!workspace) throw new Error(`workspace ${workspaceId} not found`)
  if (!threadId) return { workspaceId, rootPath: workspace.rootPath }
  const thread = store.threads.get(threadId)
  if (!thread || thread.workspaceId !== workspaceId) {
    throw new Error(`thread ${threadId} not found in workspace ${workspaceId}`)
  }
  if (!thread.worktreeId)
    return {
      workspaceId,
      threadId,
      rootPath: thread.repoPath || workspace.rootPath,
    }
  const worktree = store.worktrees.get(thread.worktreeId)
  if (worktree?.status !== "active" || worktree.workspaceId !== workspaceId)
    throw new Error("Invalid thread worktree")
  return {
    workspaceId,
    threadId,
    rootPath: worktree.path,
    worktreeId: worktree.id,
    baseRef: worktree.baseRef,
  }
}
