import { lstat, realpath } from "node:fs/promises"
import { join, win32 } from "node:path"
import { runGit } from "./git-exec.js"

interface Target {
  worktreePath: string
}
interface Selection extends Target {
  paths?: string[]
}

export async function requireRoot(dir: string) {
  const top = (
    await runGit(dir, ["rev-parse", "--show-toplevel"])
  ).stdout.replace(/\r?\n$/, "")
  if (!top || (await realpath(dir)) !== (await realpath(top)))
    throw new Error("Expected a Git worktree root")
  return top
}

async function validatePaths(dir: string, paths: string[]) {
  await requireRoot(dir)
  for (const path of paths) {
    const parts = path.split("/")
    if (
      win32.isAbsolute(path) ||
      path.includes("\\") ||
      path.includes("\0") ||
      path.startsWith(":") ||
      /^[a-z]:/i.test(path) ||
      parts.some(
        (p) => !p || p === "." || p === ".." || /^\.git[. ]*$/i.test(p),
      )
    )
      throw new Error("Invalid worktree path")
    let parent = dir
    for (const part of parts.slice(0, -1)) {
      parent = join(parent, part)
      const stat = await lstat(parent).catch((err) => {
        if (err.code !== "ENOENT") throw err
      })
      if (stat?.isSymbolicLink()) throw new Error("Symlink traversal")
    }
  }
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

export async function stage({ worktreePath: dir, paths = [] }: Selection) {
  await validatePaths(dir, paths)
  await runGit(dir, ["--literal-pathspecs", "add", "-A", "--", ...paths])
  return { ok: true }
}

export async function unstage({ worktreePath: dir, paths = [] }: Selection) {
  await validatePaths(dir, paths)
  const unborn = (
    await runGit(dir, ["status", "--porcelain=v2", "--branch", "-uno"])
  ).stdout.startsWith("# branch.oid (initial)")
  await runGit(dir, [
    "--literal-pathspecs",
    ...(unborn
      ? [
          "rm",
          "-rf",
          "--cached",
          "--ignore-unmatch",
          "--",
          ...(paths.length ? paths : ["."]),
        ]
      : ["reset", "HEAD", "--", ...paths]),
  ])
  return { ok: true }
}

export async function discard({
  worktreePath: dir,
  paths,
}: Target & { paths: string[] }) {
  if (!paths.length) throw new Error("Select files to discard")
  await validatePaths(dir, paths)
  const { untracked, unstaged } = await status({ worktreePath: dir })
  const tracked = paths.filter((p) =>
    unstaged.some((change) => change.path === p),
  )
  const remove = paths.filter((p) => untracked.includes(p))
  if (paths.some((p) => !tracked.includes(p) && !remove.includes(p)))
    throw new Error("Expected changed files")
  if (tracked.length)
    await runGit(dir, [
      "--literal-pathspecs",
      "restore",
      "--worktree",
      "--",
      ...tracked,
    ])
  if (remove.length)
    await runGit(dir, ["--literal-pathspecs", "clean", "-f", "--", ...remove])
  return { ok: true }
}

async function currentBranch(dir: string) {
  return (await runGit(dir, ["symbolic-ref", "--short", "HEAD"])).stdout.trim()
}

async function head(dir: string) {
  return (await runGit(dir, ["rev-parse", "HEAD"])).stdout.trim()
}

export async function commit({
  worktreePath: dir,
  message,
  stageAll,
}: Target & { message: string; stageAll?: boolean }) {
  if (!message.trim()) throw new Error("Commit message required")
  await requireRoot(dir)
  const branch = await currentBranch(dir)
  if (stageAll) await stage({ worktreePath: dir })
  await runGit(dir, ["commit", "-m", message.trim()])
  return {
    branch,
    sha: await head(dir),
    summary: (await runGit(dir, ["log", "-1", "--format=%s"])).stdout.trim(),
  }
}

export async function push({
  worktreePath: dir,
  setUpstream,
}: Target & { setUpstream?: boolean }) {
  await requireRoot(dir)
  let branch = "",
    remote: string | undefined
  try {
    branch = await currentBranch(dir)
    remote = setUpstream
      ? "origin"
      : (
          await runGit(dir, [
            "for-each-ref",
            "--format=%(push:remotename)",
            `refs/heads/${branch}`,
          ])
        ).stdout.trim() || undefined
    await runGit(
      dir,
      [
        "push",
        ...(setUpstream ? ["-u", "origin", `refs/heads/${branch}`] : []),
      ],
      { env: { GIT_TERMINAL_PROMPT: "0" } },
    )
    return { ok: true, branch, remote }
  } catch (err) {
    return { ok: false, branch, remote, error: String(err) }
  }
}

export async function mainWorktree(dir: string) {
  await requireRoot(dir)
  const main = (
    await runGit(dir, ["worktree", "list", "--porcelain", "-z"])
  ).stdout
    .split("\0")[0]
    .slice("worktree ".length)
  if ((await realpath(main)) === (await realpath(dir)))
    throw new Error("Expected a child worktree")
  return requireRoot(main)
}

export async function merge({
  worktreePath: dir,
  targetBranch,
  squash,
}: Target & { targetBranch?: string; squash?: boolean }) {
  const main = await mainWorktree(dir)
  const mergedBranch = await currentBranch(dir)
  const current = await currentBranch(main)
  const result = { mergedBranch, targetBranch: targetBranch ?? current }
  try {
    if (
      result.targetBranch === mergedBranch ||
      result.targetBranch.startsWith("-")
    )
      throw new Error("Invalid merge target")
    const checkout = async (branch: string) => {
      await runGit(main, [
        "show-ref",
        "--verify",
        "--quiet",
        `refs/heads/${branch}`,
      ])
      await runGit(main, [
        "checkout",
        "--no-guess",
        "--no-overwrite-ignore",
        branch,
        "--",
      ])
    }
    if (!(await status({ worktreePath: main })).clean)
      throw new Error("Main worktree has local changes")
    if (result.targetBranch !== current) await checkout(result.targetBranch)
    const ref = `refs/heads/${mergedBranch}`
    try {
      await runGit(main, [
        "merge",
        "--no-overwrite-ignore",
        "--no-autostash",
        "--no-edit",
        ...(squash ? ["--squash"] : []),
        ref,
      ])
      if (squash && (await status({ worktreePath: main })).staged.length)
        await runGit(main, ["commit", "-m", `Squash merge ${mergedBranch}`])
      return { ...result, ok: true, sha: await head(main) }
    } catch (err) {
      const conflicts = (
        await runGit(main, ["diff", "--name-only", "--diff-filter=U", "-z"])
      ).stdout
        .split("\0")
        .filter(Boolean)
      if (conflicts.length || !(await status({ worktreePath: main })).clean) {
        await runGit(
          main,
          squash ? ["reset", "--merge", "HEAD"] : ["merge", "--abort"],
        )
      }
      return { ...result, ok: false, conflicts, error: String(err) }
    } finally {
      if (result.targetBranch !== current) await checkout(current)
    }
  } catch (err) {
    return { ...result, ok: false, error: String(err) }
  }
}
