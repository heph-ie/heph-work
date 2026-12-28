import { constants, lstatSync, realpathSync } from "node:fs"
import { open } from "node:fs/promises"
import path from "node:path"

export function canonical(value: string): string {
  const resolved = path.isAbsolute(value) ? value : path.resolve(value)
  try {
    return realpathSync.native(resolved)
  } catch {
    // Resolve existing ancestors even when the original working directory has gone.
    const parent = path.dirname(resolved)
    return parent === resolved
      ? resolved
      : path.join(canonical(parent), path.basename(resolved))
  }
}

function inside(root: string, target: string) {
  const rel = path.relative(root, target)
  return !path.isAbsolute(rel) && rel.split(path.sep)[0] !== ".."
}
export type ScopeEntry = { path: string; worktreeId?: string }

export function scopeRoot(cwd: string, scopePaths: ScopeEntry[]) {
  if (!path.isAbsolute(cwd)) return
  const target = canonical(cwd)
  return scopePaths
    .filter((root) => inside(root.path, target))
    .sort((a, b) => b.path.length - a.path.length)[0]
}
export function matchesScope(cwd: string, scopePaths: ScopeEntry[]) {
  return scopeRoot(cwd, scopePaths) !== undefined
}

// Validate the opened inode before consuming any bytes.
export async function containedUnder(rootDir: string, candidatePath: string) {
  if (
    !path.isAbsolute(candidatePath) ||
    candidatePath.split(path.sep).includes("..")
  )
    throw new Error("Invalid transcript path")
  const root = realpathSync.native(rootDir)
  const stat = lstatSync(candidatePath)
  if (!stat.isFile() || !inside(root, realpathSync.native(candidatePath)))
    throw new Error("Outside transcript root")
  const file = await open(
    candidatePath,
    constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
  )
  try {
    const current = await file.stat()
    if (
      current.dev !== stat.dev ||
      current.ino !== stat.ino ||
      !inside(root, realpathSync.native(candidatePath))
    )
      throw new Error("Transcript changed")
    return file
  } catch (error) {
    await file.close()
    throw error
  }
}
