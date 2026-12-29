import { execFile } from "node:child_process"
import { randomUUID } from "node:crypto"
import {
  copyFile,
  lstat,
  mkdir,
  realpath,
  rm,
  stat,
  utimes,
} from "node:fs/promises"
import { tmpdir } from "node:os"
import { resolve } from "node:path"
import { promisify } from "node:util"

export const MAX_GIT_BUFFER_BYTES = 64 * 1024 * 1024
export const HARD_MAX_GIT_FILE_BYTES = 5 * 1024 * 1024
export function gitDiagnostic(error: unknown) {
  if (!(error instanceof GitError)) return "Git failed"
  const command = error.args[0]
  return /^[a-z][a-z-]*$/.test(command) ? `git ${command} failed` : "Git failed"
}

const execFileAsync = promisify(execFile)

export interface GitResult {
  stdout: string
  stderr: string
}

export class GitError extends Error {
  constructor(
    message: string,
    readonly args: string[],
    readonly stderr: string,
    readonly stdout: string,
  ) {
    super(message)
    this.name = "GitError"
  }
}

export interface GitOptions {
  /** Extra environment (e.g. `GIT_INDEX_FILE`) merged over `process.env`. */
  env?: Record<string, string>
  timeoutMs?: number
  stdin?: string
}

/**
 * Runs `git` via `execFile` — argument arrays only, zero shell
 * interpolation (architecture Red Line #5). Large diffs and checkpoint
 * trees are accounted for by a generous `maxBuffer`.
 */
export async function runGit(
  cwd: string | undefined,
  args: string[],
  options: GitOptions = {},
): Promise<GitResult> {
  try {
    const result = execFileAsync("git", args, {
      cwd,
      timeout: options.timeoutMs ?? 120_000,
      maxBuffer: MAX_GIT_BUFFER_BYTES,
      env: { ...process.env, ...options.env, LC_ALL: "C" },
    })
    result.child.stdin
      ?.on("error", () => {
        // Early exit (e.g. an invalid revision) is reported by execFile.
      })
      .end(options.stdin)
    return await result
  } catch (err) {
    const failure = err as NodeJS.ErrnoException & {
      stderr?: string
      stdout?: string
    }
    const detail = failure.stderr?.trim() || failure.message
    throw new GitError(
      `git ${args.join(" ")} failed: ${detail}`,
      args,
      failure.stderr ?? "",
      failure.stdout ?? "",
    )
  }
}

async function discover(cwd: string, flag: string) {
  const { stdout } = await runGit(cwd, ["rev-parse", flag])
  return realpath(resolve(cwd, stdout.replace(/\r?\n$/, "")))
}
export function resolveGitToplevel(cwd: string) {
  return discover(cwd, "--show-toplevel")
}
export async function requireGitRoot(dir: string) {
  const top = await resolveGitToplevel(dir)
  if ((await realpath(dir)) !== top)
    throw new Error("Expected a Git worktree root")
  return top
}
export function resolveGitCommonDir(cwd: string) {
  return discover(cwd, "--git-common-dir")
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
    "--find-renames",
    "-z",
  ])
  const map = new Map<string, { added: number; deleted: number }>()
  const rows = stdout.split("\0")
  for (let i = 0; i < rows.length - 1; i++) {
    const [added, deleted, ...parts] = rows[i].split("\t")
    // With -z a rename has an empty path field followed by old and new names.
    let path = parts.join("\t")
    if (!path) {
      i += 2
      path = rows[i]
    }
    map.set(path, { added: Number(added) || 0, deleted: Number(deleted) || 0 })
  }
  return map
}

export interface GitStatusEntry {
  path: string
  originalPath?: string
  status: string
}

export function parsePorcelainStatusV2(output: string) {
  const entries: GitStatusEntry[] = []
  const staged: FileChange[] = [],
    unstaged: FileChange[] = [],
    untracked: string[] = []
  let branch = "",
    upstream: string | null = null,
    ahead = 0,
    behind = 0
  const records = output.split("\0")
  for (let i = 0; i < records.length; i++) {
    const row = records[i]
    if (!row || row.startsWith("! ")) continue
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
    entries.push(entry)
    if (status[0] !== ".")
      staged.push({ path, status: status[0], added: 0, deleted: 0 })
    if (status[1] !== ".")
      unstaged.push({ path, status: status[1], added: 0, deleted: 0 })
  }
  return {
    branch,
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
export type GitStatus = ReturnType<typeof parsePorcelainStatusV2>
export async function getGitStatus(worktreePath: string) {
  const dir = await requireGitRoot(worktreePath)
  const [{ stdout }, index, work] = await Promise.all([
    runGit(dir, [
      "status",
      "--porcelain=v2",
      "--branch",
      "--ahead-behind",
      "--renames",
      "-uall",
      "-z",
    ]),
    counts(dir, true),
    counts(dir, false),
  ])
  const status = parsePorcelainStatusV2(stdout)
  for (const file of status.staged) Object.assign(file, index.get(file.path))
  for (const file of status.unstaged) Object.assign(file, work.get(file.path))
  return status
}

export interface ScratchOptions {
  maxFileBytes?: number
  baseRef?: string
  includeIgnored?: boolean
}
export type SkippedFile =
  | { path: string; reason: "oversize"; sizeBytes: number }
  | { path: string; reason: "ignored" }
export interface StagedScratch {
  indexFile: string
  scratchPath: string
  skippedFiles: SkippedFile[]
}

function missing(error: unknown) {
  return (error as NodeJS.ErrnoException).code === "ENOENT"
}

async function scratchPath() {
  let dir = tmpdir()
  try {
    await mkdir(dir, { recursive: true })
  } catch (error) {
    if (process.platform === "win32") throw error
    dir = "/tmp"
  }
  return resolve(dir, `heph-scratch-${randomUUID()}`)
}

async function cleanup(indexFile: string) {
  await Promise.all(
    [indexFile, `${indexFile}.lock`].map((path) => rm(path, { force: true })),
  )
}

type ScratchGit = (args: string[], stdin?: string) => Promise<GitResult>

// Inspect both sides of changed paths without reading blob contents into Node.
async function checkBlobs(
  git: ScratchGit,
  base: string[],
  limit: number,
  oversize: Map<string, number>,
) {
  const { stdout } = await git([
    "diff",
    "--cached",
    "--raw",
    "--no-abbrev",
    "--no-renames",
    "-z",
    ...base,
    "--",
  ])
  const rows = stdout.split("\0")
  const blobs: { path: string; oid: string }[] = []
  for (let i = 0; i < rows.length - 1; i += 2) {
    const [oldMode, mode, oldId, id] = rows[i].slice(1).split(" ")
    const path = rows[i + 1]
    if (base.length && oldMode !== "000000" && oldMode !== "160000")
      blobs.push({ path, oid: oldId })
    if (mode !== "000000" && mode !== "160000") blobs.push({ path, oid: id })
  }
  if (!blobs.length) return
  const result = await git(
    ["cat-file", "--batch-check=%(objectsize)"],
    blobs.map((b) => `${b.oid}\n`).join(""),
  )
  const sizes = result.stdout.trimEnd().split("\n")
  for (const [i, { path }] of blobs.entries()) {
    const size = Number(sizes[i])
    if (!Number.isSafeInteger(size))
      throw new Error("Cannot determine Git object size")
    if (size > limit)
      oversize.set(path, Math.max(size, oversize.get(path) ?? 0))
  }
}

/** Caller owns the returned index. Prefer withScratchIndex for automatic cleanup. */
export async function stageIntoScratchIndex(
  top: string,
  options: ScratchOptions | number = {},
): Promise<StagedScratch> {
  const opts = typeof options === "number" ? { maxFileBytes: options } : options
  const limit = Math.max(
    0,
    Math.min(
      opts.maxFileBytes ?? HARD_MAX_GIT_FILE_BYTES,
      HARD_MAX_GIT_FILE_BYTES,
    ),
  )
  if (Number.isNaN(limit)) throw new Error("Invalid file size limit")
  await requireGitRoot(top)
  const base =
    opts.baseRef === undefined
      ? []
      : [
          (
            await runGit(top, [
              "rev-parse",
              "--verify",
              "--end-of-options",
              `${opts.baseRef}^{tree}`,
            ])
          ).stdout.trim(),
        ]
  const indexFile = await scratchPath()
  const git: ScratchGit = (args, stdin) =>
    runGit(top, args, { env: { GIT_INDEX_FILE: indexFile }, stdin })
  try {
    // Preserve sparse-checkout flags and staged paths, including forced additions.
    const live = (
      await runGit(top, ["rev-parse", "--git-path", "index"])
    ).stdout.replace(/\r?\n$/, "")
    try {
      const source = resolve(top, live)
      const { atime, mtimeNs } = await stat(source, { bigint: true })
      await copyFile(source, indexFile)
      // Git rechecks matching stat entries at or after the index mtime.
      // Round down so the copy cannot hide a same-tick, same-size edit.
      await utimes(indexFile, atime, Number(mtimeNs / 1_000_000_000n))
    } catch (error) {
      if (!missing(error)) throw error
      // reset without an explicit revision also supports an unborn HEAD.
      await git(["reset", "--quiet", "--", "."])
    }
    const { stdout } = await git([
      "ls-files",
      "--modified",
      "--others",
      "--exclude-standard",
      "-z",
    ])
    const oversize = new Map<string, number>()
    const paths: string[] = [],
      deleted: string[] = []
    for (const path of new Set(stdout.split("\0").filter(Boolean))) {
      try {
        const info = await lstat(resolve(top, path))
        if (info.isDirectory()) {
          // A directory replacing a tracked file must never be staged recursively.
          if (!path.endsWith("/")) {
            const tracked = await git([
              "--literal-pathspecs",
              "ls-files",
              "--stage",
              "-z",
              "--",
              path,
            ])
            if (tracked.stdout.startsWith("160000 ")) paths.push(path)
            else deleted.push(path)
          }
          continue
        }
        if (info.size > limit) oversize.set(path, info.size)
        else paths.push(path)
      } catch (error) {
        if (!missing(error)) throw error
        deleted.push(path)
      }
    }
    if (deleted.length)
      await git(
        ["update-index", "--force-remove", "-z", "--stdin"],
        `${deleted.join("\0")}\0`,
      )
    if (paths.length)
      await git(
        ["update-index", "--add", "-z", "--stdin"],
        `${paths.join("\0")}\0`,
      )
    await checkBlobs(git, base, limit, oversize)
    const skippedFiles: SkippedFile[] = []
    if (oversize.size) {
      await git(
        [
          "--literal-pathspecs",
          "reset",
          "-q",
          "--pathspec-from-file=-",
          "--pathspec-file-nul",
          ...base,
        ],
        `${Array.from(oversize.keys()).join("\0")}\0`,
      )
      for (const [path, sizeBytes] of oversize)
        skippedFiles.push({ path, reason: "oversize", sizeBytes })
    }
    if (opts.includeIgnored !== false) {
      const ignored = await git([
        "ls-files",
        "--others",
        "--ignored",
        "--exclude-standard",
        "--directory",
        "-z",
      ])
      for (const path of ignored.stdout.split("\0"))
        if (path) skippedFiles.push({ path, reason: "ignored" })
    }
    return { indexFile, scratchPath: indexFile, skippedFiles }
  } catch (error) {
    await cleanup(indexFile)
    throw error
  }
}

export async function withScratchIndex<T>(
  top: string,
  options: ScratchOptions,
  fn: (scratch: StagedScratch) => Promise<T> | T,
): Promise<T> {
  const scratch = await stageIntoScratchIndex(top, options)
  try {
    return await fn(scratch)
  } finally {
    await cleanup(scratch.indexFile)
  }
}

/** Only a failed repository probe permits a shared-root fallback. */
export function isNonGitError(error: unknown): boolean {
  return (
    error instanceof GitError &&
    error.args[0] === "rev-parse" &&
    error.args[1] === "--show-toplevel" &&
    error.stderr.includes("not a git repository")
  )
}
