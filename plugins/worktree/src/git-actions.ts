import { getGitStatus, requireGitRoot } from "@heph/node-kit/git"

interface Target {
  worktreePath: string
}

export type { FileChange } from "@heph/node-kit/git"
export { requireGitRoot as requireRoot }

export async function status({ worktreePath }: Target) {
  const { entries: _entries, ...status } = await getGitStatus(worktreePath)
  return status
}
