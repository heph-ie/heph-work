import { constants, lstatSync, realpathSync } from "node:fs"
import { open } from "node:fs/promises"
import path from "node:path"

function denied(message: string) {
  return Object.assign(new Error(message), { code: "EACCES" })
}

function inside(root: string, target: string, allowRoot: boolean) {
  const rel = path.relative(root, target)
  if (
    (!allowRoot && !rel) ||
    path.isAbsolute(rel) ||
    rel.split(path.sep)[0] === ".."
  )
    throw denied("Path outside root")
}

export function containedPath(root: string, input: string, allowRoot = false) {
  if (
    !input ||
    input.includes("\0") ||
    path.isAbsolute(input) ||
    input.split(/[\\/]/).includes("..")
  )
    throw denied("Invalid path")
  const target = path.resolve(root, input)
  inside(root, target, allowRoot)
  let current = path.resolve(root)
  for (const part of path.relative(root, target).split(path.sep)) {
    if (!part) continue
    current = path.join(current, part)
    if (lstatSync(current).isSymbolicLink()) throw denied("Symlink not allowed")
  }
  const real = realpathSync(target)
  inside(realpathSync(root), real, allowRoot)
  return real
}

export async function openRegularFile(root: string, input: string) {
  const realRoot = realpathSync(root)
  const target = containedPath(realRoot, input)
  const expected = lstatSync(target)
  if (!expected.isFile() || expected.isSymbolicLink())
    throw denied("Expected regular file")
  const file = await open(
    target,
    constants.O_RDONLY |
      (constants.O_NOFOLLOW ?? 0) |
      (constants.O_NONBLOCK ?? 0),
  )
  try {
    const actual = await file.stat()
    if (
      !actual.isFile() ||
      actual.dev !== expected.dev ||
      actual.ino !== expected.ino
    )
      throw denied("File changed")
    // O_NOFOLLOW only protects the final component. Check the parents again.
    const current = realpathSync(target)
    inside(realRoot, current, false)
    const latest = lstatSync(current)
    if (latest.dev !== actual.dev || latest.ino !== actual.ino)
      throw denied("File changed")
    return { file, size: actual.size }
  } catch (error) {
    await file.close()
    throw error
  }
}
