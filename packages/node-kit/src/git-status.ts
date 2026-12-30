import { createHash } from "node:crypto"
import { lstat, readlink, realpath } from "node:fs/promises"
import { dirname, resolve } from "node:path"
import { isLexicallyContained, openVerifiedRegularFile } from "./fs.js"

export interface FileChange {
  path: string
  status: string
  added: number
  deleted: number
}

export interface GitStatusEntry {
  path: string
  originalPath?: string
  status: string
}

export function parsePorcelainStatusV2(output: string) {
  const entries: GitStatusEntry[] = []
  const conflicts: string[] = []
  const staged: FileChange[] = [],
    unstaged: FileChange[] = [],
    untracked: string[] = []
  let branch = "",
    headSha: string | null = null,
    unborn = false,
    upstream: string | null = null,
    ahead = 0,
    behind = 0
  const records = output.split("\0")
  for (let i = 0; i < records.length; i++) {
    const row = records[i]
    if (!row || row.startsWith("! ")) continue
    if (row.startsWith("# ")) {
      const [, key, value, minus] = row.split(" ")
      if (key === "branch.oid") {
        unborn = value === "(initial)"
        headSha = unborn ? null : value
      }
      if (key === "branch.head") branch = value
      if (key === "branch.upstream") upstream = value
      if (key === "branch.ab") {
        ahead = Number(value)
        behind = Math.abs(Number(minus))
      }
      continue
    }
    if (row.startsWith("? ")) {
      untracked.push(row.slice(2))
      entries.push({ path: row.slice(2), status: "??" })
      continue
    }
    const kind = row[0]
    const fields = kind === "1" ? 8 : kind === "2" ? 9 : kind === "u" ? 10 : 0
    if (!fields) throw new Error("Unexpected porcelain record")
    let start = 0
    for (let n = 0; n < fields; n++) {
      start = row.indexOf(" ", start) + 1
      if (!start) throw new Error("Incomplete porcelain record")
    }
    const path = row.slice(start)
    const status = row.slice(2, 4)
    const entry: GitStatusEntry = { path, status }
    if (kind === "2") {
      entry.originalPath = records[++i]
      if (!entry.originalPath) throw new Error("Missing original path")
    }
    if (kind === "u") conflicts.push(path)
    entries.push(entry)
    if (status[0] !== ".")
      staged.push({ path, status: status[0], added: 0, deleted: 0 })
    if (status[1] !== ".")
      unstaged.push({ path, status: status[1], added: 0, deleted: 0 })
  }
  return {
    branch,
    headSha,
    detached: branch === "(detached)",
    unborn,
    conflicts,
    upstream,
    ahead,
    behind,
    staged,
    unstaged,
    untracked,
    entries,
    changedFiles: entries.length,
    dirty: !!entries.length,
    clean: !entries.length,
  }
}

// Porcelain carries HEAD, modes and full index OIDs. Working bytes are absent
// from those records, including for untracked files and unresolved conflicts.
export async function fingerprintStatus(
  root: string,
  porcelain: string,
  entries: GitStatusEntry[],
) {
  const { dev, ino } = await lstat(root, { bigint: true })
  const hash = createHash("sha256")
    .update(`${root}\0${dev}/${ino}\0`)
    .update(porcelain)
  for (const { path, status } of entries) {
    if (status[1] === "." || (status[1] === "D" && !status.includes("U")))
      continue
    try {
      hash.update(await workingDigest(root, path))
    } catch (error) {
      // A conflict can remain unmerged after the working file is deleted.
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error
      hash.update(createHash("sha256").update("absent").digest())
    }
  }
  return hash.digest("hex")
}

async function workingDigest(root: string, path: string) {
  const target = resolve(root, path)
  if (
    !isLexicallyContained(root, target) ||
    (await realpath(dirname(target))) !== dirname(target)
  )
    throw new Error("Invalid Git status path")
  const info = await lstat(target)
  const digest = createHash("sha256").update(`${info.mode}\0`)
  if (info.isSymbolicLink()) {
    digest.update(await readlink(target, { encoding: "buffer" }))
  } else if (info.isFile()) {
    const { file, size } = await openVerifiedRegularFile(root, path)
    try {
      if (size) {
        const stream = file.createReadStream({
          autoClose: false,
          end: size - 1,
        })
        for await (const chunk of stream) digest.update(chunk)
      }
    } finally {
      await file.close()
    }
  }
  return digest.digest()
}
