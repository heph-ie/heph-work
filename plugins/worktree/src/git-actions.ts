import { realpath } from "node:fs/promises"
import { getGitStatus, resolveGitToplevel } from "@heph/node-kit/git"

interface Target {
  worktreePath: string
}
export async function requireRoot(dir: string) {
  const top = await resolveGitToplevel(dir)
  if ((await realpath(dir)) !== top)
    throw new Error("Expected a Git worktree root")
  return top
}

export type { FileChange } from "@heph/node-kit/git"

export async function status({ worktreePath }: Target) {
  const { entries: _entries, ...status } = await getGitStatus(worktreePath)
  return status
}
