import { createHash } from "node:crypto"
import { lstat, readFile, readlink, realpath } from "node:fs/promises"
import { join, win32 } from "node:path"
import {
  getGitStatus,
  HARD_MAX_GIT_FILE_BYTES,
  parsePorcelainStatusV2,
  requireGitRoot,
  runGit,
} from "@heph/node-kit/git"

interface Target {
  worktreePath: string
}
interface Selection extends Target {
  paths?: string[]
}

export function validRelativePath(path: string) {
  const parts = path.split("/")
  return !(
    win32.isAbsolute(path) ||
    path.includes("\\") ||
    path.includes("\0") ||
    path.startsWith(":") ||
    /^[a-z]:/i.test(path) ||
    parts.some((p) => !p || p === "." || p === ".." || /^\.git[. ]*$/i.test(p))
  )
}

export async function validPath(dir: string, path: string) {
  if (!validRelativePath(path)) return false
  let parent = dir
  for (const part of path.split("/").slice(0, -1)) {
    parent = join(parent, part)
    const stat = await lstat(parent).catch((err) => {
      if (err.code !== "ENOENT") throw err
    })
    if (stat && !stat.isDirectory()) return false
  }
  return true
}

async function validatePaths(dir: string, paths: string[]) {
  await requireGitRoot(dir)
  for (const path of paths)
    if (!(await validPath(dir, path))) throw new Error("Invalid worktree path")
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

export interface DiscardReview {
  path: string
  reviewToken: string
}

export async function discardVersions(dir: string, paths: string[] = []) {
  const root = await lstat(dir, { bigint: true })
  const { stdout } = await runGit(
    dir,
    [
      "--no-optional-locks",
      "--literal-pathspecs",
      "status",
      "--porcelain=v2",
      "--no-renames",
      "-uall",
      "-z",
      "--",
      ...paths,
    ],
    { rawMachineOutput: true },
  )
  // With renames disabled each record includes one path, XY status, modes
  // and the index object ID. Keep the live index read-only during review.
  const rows = stdout.split("\0").filter((row) => !row.startsWith("# "))
  const { entries } = parsePorcelainStatusV2(stdout)
  const versions = new Map<
    string,
    { reviewToken: string; untracked: boolean; changedAt?: number }
  >()
  for (const [i, { path, status }] of entries.entries()) {
    if (
      status[1] === "." ||
      rows[i][0] === "u" ||
      !(await validPath(dir, path))
    )
      continue
    const file = join(dir, path)
    const stat = await lstat(file).catch((error) => {
      if (error.code !== "ENOENT") throw error
    })
    const hash = createHash("sha256").update(
      JSON.stringify([
        dir,
        String(root.dev),
        String(root.ino),
        String(root.birthtimeNs),
        rows[i],
        stat?.mode,
      ]),
    )
    if (!stat) {
      if (status[1] !== "D") continue
    } else if (stat.isSymbolicLink()) {
      hash.update(await readlink(file, { encoding: "buffer" }))
    } else if (stat.isFile() && stat.size < HARD_MAX_GIT_FILE_BYTES) {
      hash.update(await readFile(file))
    } else continue
    versions.set(path, {
      reviewToken: hash.digest("hex"),
      untracked: status === "??",
      changedAt: stat?.ctimeMs,
    })
  }
  return versions
}

export const staleDiscard = {
  ok: false,
  code: "STALE_REVIEW",
  message:
    "The selected changes no longer match the review. Refresh before discarding.",
} as const

export async function discard(
  { worktreePath, files }: Target & { files: DiscardReview[] },
  dir: string,
) {
  if ((await requireGitRoot(worktreePath).catch(() => null)) !== dir)
    return staleDiscard
  const paths = files.map(({ path }) => path)
  for (const path of paths) {
    if (!validRelativePath(path)) throw new Error("Invalid worktree path")
    if (!(await validPath(dir, path))) return staleDiscard
  }
  const current = await discardVersions(dir, paths)
  const tracked: string[] = []
  const remove: string[] = []
  for (const { path, reviewToken } of files) {
    const version = current.get(path)
    if (!version || version.reviewToken !== reviewToken) return staleDiscard
    if (version.untracked) remove.push(path)
    else tracked.push(path)
  }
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
  mode,
  expectedSnapshot,
}: Target & {
  message: string
  mode: "staged" | "tracked"
  expectedSnapshot: string
}) {
  if (!message.trim()) throw new Error("Commit message required")
  const status = await getGitStatus(dir)
  if (status.snapshotFingerprint !== expectedSnapshot)
    return {
      ok: false,
      code: "STALE_REVIEW",
      message: "The snapshot changed. Refresh before committing.",
    } as const
  if (status.conflicts.length)
    throw new Error("Resolve merge conflicts before committing")
  if (mode === "tracked" && status.staged.length)
    throw new Error("Commit staged changes first")
  if (!(mode === "tracked" ? status.unstaged : status.staged).length)
    throw new Error("No selected changes to commit")

  // Git prepares the tracked-only update under its native index lock.
  // Passing the message on stdin keeps drafts out of process listings.
  await runGit(
    dir,
    ["commit", ...(mode === "tracked" ? ["-a"] : []), "-F", "-"],
    {
      stdin: message.trim(),
    },
  )
  const sha = await head(dir)
  return {
    ok: true as const,
    branch: status.branch,
    sha,
    summary: (
      await runGit(dir, ["log", "-1", "--format=%s", sha, "--"])
    ).stdout.trim(),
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
  await requireGitRoot(dir)
  const main = (await mainRecord(dir))[0].slice("worktree ".length)
  if ((await realpath(main)) === (await realpath(dir)))
    throw new Error("Expected a child worktree")
  return requireGitRoot(main)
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
