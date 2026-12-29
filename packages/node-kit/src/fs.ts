import { randomUUID } from "node:crypto"
import {
  closeSync,
  constants,
  lstatSync,
  mkdirSync,
  openSync,
  realpathSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs"
import { type FileHandle, mkdir, open, rename, rm } from "node:fs/promises"
import path from "node:path"

export interface AtomicWriteOptions {
  /** Defaults to owner-only access. Pass 0o644 for general files. */
  mode?: number
}

export async function writeFileAtomic(
  target: string,
  data: string | Uint8Array,
  { mode = 0o600 }: AtomicWriteOptions = {},
) {
  await mkdir(path.dirname(target), { recursive: true })
  const temp = `${target}.${randomUUID()}.tmp`
  const file = await open(temp, "wx", mode)
  try {
    try {
      await file.writeFile(data)
    } finally {
      await file.close()
    }
    await rename(temp, target)
  } finally {
    await rm(temp, { force: true })
  }
}

export function writeFileAtomicSync(
  target: string,
  data: string | Uint8Array,
  { mode = 0o600 }: AtomicWriteOptions = {},
) {
  mkdirSync(path.dirname(target), { recursive: true })
  const temp = `${target}.${randomUUID()}.tmp`
  const fd = openSync(temp, "wx", mode)
  try {
    try {
      writeFileSync(fd, data)
    } finally {
      closeSync(fd)
    }
    renameSync(temp, target)
  } finally {
    rmSync(temp, { force: true })
  }
}

export type FilePolicy =
  "workspace_regular_file" | "attachment_file" | "transcript_file"
export type PathPolicy = FilePolicy | "workspace_existing_target"

function denied(message: string) {
  return Object.assign(new Error(message), { code: "EACCES" })
}

/** Includes the root itself. No filesystem checks. */
export function isLexicallyContained(root: string, candidate: string) {
  const rel = path.relative(root, candidate)
  return (
    !path.isAbsolute(rel) && rel !== ".." && !rel.startsWith(`..${path.sep}`)
  )
}

/** Historical cwd comparison only. Never authorize a read using a missing path. */
export function canonicalizeExistingAncestor(value: string): string {
  let current = path.resolve(value)
  const missing: string[] = []
  // A dangling symlink exists and must fail realpath rather than be treated
  // as a missing component under its lexical parent.
  while (!lstatSync(current, { throwIfNoEntry: false })) {
    const parent = path.dirname(current)
    if (parent === current) throw denied("Missing filesystem root")
    missing.push(path.basename(current))
    current = parent
  }
  return path.join(realpathSync.native(current), ...missing.reverse())
}

export function resolveContainedPath(
  root: string,
  input: string,
  policy: PathPolicy,
) {
  const workspace = policy === "workspace_regular_file"
  if (
    !input ||
    input.includes("\0") ||
    input.split(/[\\/]/).includes("..") ||
    (workspace && (path.win32.isAbsolute(input) || /^[a-z]:/i.test(input))) ||
    (policy === "transcript_file" && !path.isAbsolute(input))
  )
    throw denied("Invalid path")
  const realRoot = realpathSync.native(root)
  const target = path.resolve(root, input)
  if (workspace) {
    if (!isLexicallyContained(root, target)) throw denied("Path outside root")
    let current = path.resolve(root)
    for (const part of path.relative(root, target).split(path.sep)) {
      current = path.join(current, part)
      if (lstatSync(current).isSymbolicLink())
        throw denied("Symlink not allowed")
    }
  }
  if (policy !== "workspace_existing_target" && !lstatSync(target).isFile())
    throw denied("Expected regular file")
  const real = realpathSync.native(target)
  if (!isLexicallyContained(realRoot, real)) throw denied("Path outside root")
  return real
}

export interface VerifiedRegularFile {
  file: FileHandle
  size: number
  mtimeMs: number
}

/** Caller owns the returned handle and must close it in a finally block. */
export async function openVerifiedRegularFile(
  root: string,
  input: string,
  policy: FilePolicy = "workspace_regular_file",
): Promise<VerifiedRegularFile> {
  const realRoot = realpathSync.native(root)
  const target = resolveContainedPath(realRoot, input, policy)
  if (!isLexicallyContained(realRoot, target)) throw denied("Path outside root")
  const expected = lstatSync(target)
  if (!expected.isFile()) throw denied("Expected regular file")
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
      expected.dev !== actual.dev ||
      expected.ino !== actual.ino
    )
      throw denied("File changed")
    // O_NOFOLLOW only protects the final component. Recheck the entire path.
    const current = resolveContainedPath(realRoot, input, policy)
    const latest = lstatSync(current)
    if (
      current !== target ||
      !isLexicallyContained(realRoot, current) ||
      latest.dev !== actual.dev ||
      latest.ino !== actual.ino
    )
      throw denied("File changed")
    return { file, size: actual.size, mtimeMs: actual.mtimeMs }
  } catch (error) {
    await file.close()
    throw error
  }
}

/** Read at most the verified snapshot size, even if another writer appends. */
export async function readVerifiedRegularFile(
  root: string,
  input: string,
  maxBytes: number,
  policy: FilePolicy = "workspace_regular_file",
) {
  if (!Number.isSafeInteger(maxBytes) || maxBytes < 0)
    throw new RangeError("Invalid byte limit")
  const { file, size } = await openVerifiedRegularFile(root, input, policy)
  try {
    if (size > maxBytes)
      throw Object.assign(new Error("File too large"), { code: "EFBIG" })
    return await readBytes(file, size)
  } finally {
    await file.close()
  }
}

async function readBytes(file: FileHandle, size: number) {
  const data = Buffer.alloc(size)
  let offset = 0
  while (offset < size) {
    const { bytesRead } = await file.read(data, offset, size - offset, offset)
    if (bytesRead === 0) break
    offset += bytesRead
  }
  return data.subarray(0, offset)
}

/** Read a canonical file without following even newly substituted parent links. */
export async function readVerifiedUtf8Prefix(target: string, maxBytes: number) {
  if (!Number.isSafeInteger(maxBytes) || maxBytes < 0)
    throw new RangeError("Invalid byte limit")
  const { root } = path.parse(target)
  if (!path.isAbsolute(target) || path.normalize(target) !== target)
    throw denied("Expected canonical path")
  const { file, size } = await openVerifiedRegularFile(
    root,
    path.relative(root, target),
  )
  try {
    const data = await readBytes(file, Math.min(size, maxBytes))
    const truncated = size > maxBytes && data.length === maxBytes
    // A partial final code point is only valid when clipped by the byte budget.
    const content = new TextDecoder("utf-8", { fatal: true }).decode(data, {
      stream: truncated,
    })
    return { content, truncated }
  } finally {
    await file.close()
  }
}
