import { realpath } from "node:fs/promises"
import { runGit } from "./git-exec.js"

interface Target {
  worktreePath: string
}
export async function requireRoot(dir: string) {
  const top = (
    await runGit(dir, ["rev-parse", "--show-toplevel"])
  ).stdout.replace(/\r?\n$/, "")
  if (!top || (await realpath(dir)) !== (await realpath(top)))
    throw new Error("Expected a Git worktree root")
  return top
}

export interface FileChange {
  path: string
  status: string
  added: number
  deleted: number
}

async function counts(dir: string, cached: boolean) {
  const { stdout } = await runGit(dir, [
    "diff",
    ...(cached ? ["--cached"] : []),
    "--numstat",
    "--no-renames",
    "-z",
  ])
  const map = new Map<string, { added: number; deleted: number }>()
  for (const record of stdout.split("\0")) {
    const [added, deleted, ...path] = record.split("\t")
    if (record)
      map.set(path.join("\t"), {
        added: Number(added) || 0,
        deleted: Number(deleted) || 0,
      })
  }
  return map
}

export async function status({ worktreePath: dir }: Target) {
  await requireRoot(dir)
  const [{ stdout }, index, work] = await Promise.all([
    runGit(dir, [
      "status",
      "--porcelain=v2",
      "--branch",
      "--ahead-behind",
      "--no-renames",
      "-uall",
      "-z",
    ]),
    counts(dir, true),
    counts(dir, false),
  ])
  let branch = "",
    upstream: string | null = null,
    ahead = 0,
    behind = 0,
    changedFiles = 0
  const staged: FileChange[] = [],
    unstaged: FileChange[] = [],
    untracked: string[] = []
  for (const row of stdout.split("\0")) {
    if (!row) continue
    if (row.startsWith("# ")) {
      const [, key, value, minus] = row.split(" ")
      if (key === "branch.head") branch = value
      if (key === "branch.upstream") upstream = value
      if (key === "branch.ab") {
        ahead = Number(value)
        behind = Math.abs(Number(minus))
      }
      continue
    }
    changedFiles++
    if (row.startsWith("? ")) {
      untracked.push(row.slice(2))
      continue
    }
    // Porcelain v2 ordinary and unmerged entries have 8 and 10 fields before the path.
    const path = row
      .split(" ")
      .slice(row.startsWith("u ") ? 10 : 8)
      .join(" ")
    if (row[2] !== ".")
      staged.push({
        path,
        status: row[2],
        ...(index.get(path) ?? { added: 0, deleted: 0 }),
      })
    if (row[3] !== ".")
      unstaged.push({
        path,
        status: row[3],
        ...(work.get(path) ?? { added: 0, deleted: 0 }),
      })
  }
  return {
    branch,
    upstream,
    ahead,
    behind,
    staged,
    unstaged,
    untracked,
    changedFiles,
    clean: !changedFiles,
    dirty: !!changedFiles,
  }
}
