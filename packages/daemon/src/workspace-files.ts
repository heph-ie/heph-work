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

export function resolveWorkspaceRoot(
  store: HephStore,
  scope: { workspaceId: string; threadId?: string } | { worktreePath: string },
) {
  // Path-only diff clients may look up an active managed root, never register one.
  if ("worktreePath" in scope) {
    const worktree = store.worktrees.activeByPath(scope.worktreePath)
    return worktree
      ? {
          workspaceId: worktree.workspaceId,
          rootPath: worktree.path,
          worktreeId: worktree.id,
          baseRef: worktree.baseRef,
        }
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
