import { constants, realpathSync, statSync } from "node:fs"
import { open } from "node:fs/promises"
import path from "node:path"
import type { HephStore } from "@heph/store"

function inside(root: string, target: string, allowRoot: boolean) {
  const rel = path.relative(root, target)
  if (
    (!allowRoot && !rel) ||
    path.isAbsolute(rel) ||
    rel.split(path.sep)[0] === ".."
  )
    throw new Error("Path outside root")
}

export function containedPath(root: string, input: string, allowRoot = false) {
  if (!input || input.split(/[\\/]/).includes(".."))
    throw new Error("Invalid path")
  const target = path.resolve(root, input)
  inside(root, target, allowRoot)
  const real = realpathSync(target)
  inside(realpathSync(root), real, allowRoot)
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

export async function openRegularFile(target: string) {
  const expected = statSync(target)
  if (!expected.isFile()) throw new Error("Expected regular file")
  const file = await open(
    target,
    constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
  )
  try {
    const actual = await file.stat()
    if (
      !actual.isFile() ||
      actual.dev !== expected.dev ||
      actual.ino !== expected.ino
    )
      throw new Error("File changed")
    return { file, size: actual.size, mtimeMs: actual.mtimeMs }
  } catch (error) {
    await file.close()
    throw error
  }
}
