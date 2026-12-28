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
  workspaceId: string,
  threadId?: string,
) {
  const workspace = store.workspaces.get(workspaceId)
  if (!workspace) throw new Error(`workspace ${workspaceId} not found`)
  if (!threadId) return workspace.rootPath
  const thread = store.threads.get(threadId)
  if (!thread || thread.workspaceId !== workspaceId) {
    throw new Error(`thread ${threadId} not found in workspace ${workspaceId}`)
  }
  const worktree = thread.worktreeId && store.worktrees.get(thread.worktreeId)
  if (
    worktree &&
    worktree.status === "active" &&
    worktree.workspaceId === workspaceId
  ) {
    return worktree.path
  }
  return thread.repoPath || workspace.rootPath
}
