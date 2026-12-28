import path from "node:path"
import {
  canonicalizeExistingAncestor,
  isLexicallyContained,
  openVerifiedRegularFile,
} from "@heph/node-kit/fs"

export const canonical = canonicalizeExistingAncestor
export type ScopeEntry = { path: string; worktreeId?: string }

export function scopeRoot(cwd: string, scopePaths: ScopeEntry[]) {
  if (!path.isAbsolute(cwd)) return
  const target = canonical(cwd)
  return scopePaths
    .filter((root) => isLexicallyContained(root.path, target))
    .sort((a, b) => b.path.length - a.path.length)[0]
}
export function matchesScope(cwd: string, scopePaths: ScopeEntry[]) {
  return scopeRoot(cwd, scopePaths) !== undefined
}

export async function containedUnder(rootDir: string, candidatePath: string) {
  const { file } = await openVerifiedRegularFile(
    rootDir,
    candidatePath,
    "transcript_file",
  )
  return file
}
