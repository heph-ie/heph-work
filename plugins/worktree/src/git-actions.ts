import { getGitStatus, requireGitRoot, runGit } from "@heph/node-kit/git"

interface Target {
  worktreePath: string
}

export type { FileChange } from "@heph/node-kit/git"
export { requireGitRoot as requireRoot }

export async function status({ worktreePath }: Target) {
  const { entries: _entries, ...status } = await getGitStatus(worktreePath)
  return status
}

/** Neither hidden edits nor the contents of a gitlink appear in normal status. */
export async function inspectIndex(top: string) {
  const { stdout } = await runGit(top, ["ls-files", "-v", "--stage", "-z"])
  const gitlinks: string[] = []
  let hiddenIndex = false
  for (const entry of stdout.split("\0")) {
    if (/^[a-zS]/.test(entry)) hiddenIndex = true
    if (entry.startsWith("160000 ", 2))
      gitlinks.push(entry.slice(entry.indexOf("\t") + 1))
  }
  return { hiddenIndex, gitlinks }
}
