import { lstat, realpath } from "node:fs/promises"
import { join, win32 } from "node:path"
import { getGitStatus, resolveGitToplevel, runGit } from "@heph/node-kit/git"

interface Target {
  worktreePath: string
}
interface Selection extends Target {
  paths?: string[]
}

export async function requireRoot(dir: string) {
  const top = await resolveGitToplevel(dir)
  if ((await realpath(dir)) !== top)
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
  const { unstaged, untracked } = await getGitStatus(dir)
  const tracked = paths.filter((p) => unstaged.some((file) => file.path === p))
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

export async function head(dir: string) {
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

async function mainRecord(dir: string) {
  return (await runGit(dir, ["worktree", "list", "--porcelain", "-z"])).stdout
    .split("\0\0", 1)[0]
    .split("\0")
}

export async function reviewTarget(top: string) {
  const [path, commit, branch] = await mainRecord(top)
  if (
    !branch?.startsWith("branch refs/heads/") ||
    (await realpath(path.slice("worktree ".length))) === top
  )
    return {}
  return {
    targetBranch: branch.slice("branch refs/heads/".length),
    targetSha: commit.slice("HEAD ".length),
  }
}

export async function mainWorktree(dir: string) {
  await requireRoot(dir)
  const main = (await mainRecord(dir))[0].slice("worktree ".length)
  if ((await realpath(main)) === (await realpath(dir)))
    throw new Error("Expected a child worktree")
  return requireRoot(main)
}

export async function merge(
  {
    worktreePath: dir,
    targetBranch,
    squash,
    expectedSourceSha,
    expectedTargetSha,
  }: Target & {
    targetBranch?: string
    squash?: boolean
    expectedSourceSha?: string
    expectedTargetSha?: string
  },
  lockedMain?: string,
) {
  const main = await realpath(await mainWorktree(dir))
  if (lockedMain && main !== lockedMain)
    throw new Error("Main worktree changed while waiting for lock")
  const mergedBranch = await currentBranch(dir)
  const current = await currentBranch(main)
  const result = {
    mergedBranch,
    targetBranch: targetBranch ?? current,
    sourceSha: await head(dir),
    conflicts: [] as string[],
    checkoutRestored: true,
    restoreError: undefined as string | undefined,
  }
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
    if ((await getGitStatus(main)).dirty)
      throw new Error("Main worktree has local changes")
    if (result.targetBranch !== current) await checkout(result.targetBranch)
    try {
      // Read the selected target after checkout, while both leases are held.
      const [sourceSha, targetSha] = await Promise.all([head(dir), head(main)])
      result.sourceSha = sourceSha
      const staleSource =
        expectedSourceSha !== undefined && sourceSha !== expectedSourceSha
      if (
        staleSource ||
        (expectedTargetSha !== undefined && targetSha !== expectedTargetSha)
      )
        return Object.assign(result, {
          ok: false as const,
          staleReview: true as const,
          code: "STALE_REVIEW" as const,
          phase: staleSource ? "stale_source" : "stale_target",
          actualSourceSha: sourceSha,
          actualTargetSha: targetSha,
          message:
            "The reviewed commits changed. Refresh the diff before merging.",
        })
      await runGit(main, [
        "merge",
        "--no-overwrite-ignore",
        "--no-autostash",
        "--no-edit",
        ...(squash
          ? ["--squash"]
          : [
              "-m",
              `Merge branch '${mergedBranch}' into ${result.targetBranch}`,
            ]),
        sourceSha,
      ])
      if (squash && (await getGitStatus(main)).staged.length)
        await runGit(main, ["commit", "-m", `Squash merge ${mergedBranch}`])
      const integratedSha = await head(main)
      return Object.assign(result, {
        ok: true as const,
        sha: integratedSha,
        integratedSha,
      })
    } catch (err) {
      result.conflicts = (
        await runGit(main, ["diff", "--name-only", "--diff-filter=U", "-z"])
      ).stdout
        .split("\0")
        .filter(Boolean)
      if (result.conflicts.length || (await getGitStatus(main)).dirty) {
        await runGit(
          main,
          squash ? ["reset", "--merge", "HEAD"] : ["merge", "--abort"],
        )
      }
      throw err
    } finally {
      if (result.targetBranch !== current) {
        try {
          await checkout(current)
        } catch (err) {
          result.checkoutRestored = false
          result.restoreError = String(err)
        }
      }
    }
  } catch (err) {
    return { ...result, ok: false, error: String(err) }
  }
}
