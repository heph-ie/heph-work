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
import { dirname, resolve } from "node:path"
import { promisify } from "node:util"

import { gitObjectId } from "./git-history.js"
import { fingerprintStatus, parsePorcelainStatusV2 } from "./git-status.js"

export {
  type FileChange,
  type GitStatusEntry,
  parsePorcelainStatusV2,
} from "./git-status.js"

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
    readonly exitCode?: number,
  ) {
    super(message)
    this.name = "GitError"
  }
}

export interface GitOptions {
  /** Extra environment (e.g. `GIT_INDEX_FILE`) merged over `process.env`. */
  env?: Record<string, string | undefined>
  timeoutMs?: number
  signal?: AbortSignal
  stdin?: string
  /** Internal parsing only. Never log raw configuration or remote URLs. */
  rawMachineOutput?: boolean
  /** Network operations must not return arbitrary server or helper output. */
  suppressOutput?: boolean
}

function sanitizeGitOutput(text: string) {
  return text
    .replace(/([\w+.-]{1,16}:\/\/)[^/\s\0]+@/g, "$1[REDACTED]@")
    .replace(/(https?:\/\/[^\s?#\0]+)[?#][^\s\0]*/gi, "$1[REDACTED]")
    .replace(
      /((?:authorization|password|access_token|private-token)\s*[:=])[^\r\n\0]*/gi,
      "$1[REDACTED]",
    )
}

const missingRepository = "fatal: not a git repository (or any "

// Never copy arguments, hook output, or an execFile exception into an error.
// Callers only need a few well-known Git diagnostics to classify failures.
function diagnostic(stderr: string) {
  if (!stderr) return ""
  if (stderr.startsWith(missingRepository))
    return `${missingRepository}of the parent directories): .git`
  const known =
    /not a git repository|already exists|not a working tree|No such file or directory|not possible to fast-forward|non-fast-forward|fetch first|authentication failed|could not read (?:Username|Password)|returned error: (?:401|403)|permission denied|would be overwritten|untracked working tree files|local changes|modified or untracked files|nothing to commit/i
  return stderr.match(known)?.[0] ?? "Git command failed"
}

export async function readGitBlob(cwd: string, oid: string): Promise<Buffer> {
  if (!gitObjectId.test(oid.toLowerCase())) throw new Error("Invalid blob OID")
  try {
    const { stdout } = await execFileAsync(
      "git",
      ["--no-replace-objects", "cat-file", "blob", oid],
      {
        encoding: "buffer",
        cwd,
        maxBuffer: HARD_MAX_GIT_FILE_BYTES,
        timeout: 10_000,
      },
    )
    return stdout
  } catch {
    throw new GitError("Cannot read Git blob", ["cat-file"], "", "")
  }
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
      signal: options.signal,
      timeout: options.timeoutMs ?? 120_000,
      maxBuffer: MAX_GIT_BUFFER_BYTES,
      env: { ...process.env, ...options.env, LC_ALL: "C" },
    })
    result.child.stdin
      ?.on("error", () => {
        // Early exit (e.g. an invalid revision) is reported by execFile.
      })
      .end(options.stdin)
    const { stdout, stderr } = await result
    if (options.suppressOutput) return { stdout: "", stderr: "" }
    return {
      // Never mutate pathnames, blob contents, or NUL-delimited records.
      stdout:
        options.rawMachineOutput ||
        /^(?:rev-parse|cat-file|ls-files|ls-tree|status|diff|log|show|for-each-ref|worktree|branch|--literal-pathspecs|--no-replace-objects)$/.test(
          args[0],
        )
          ? stdout
          : sanitizeGitOutput(stdout),
      stderr: sanitizeGitOutput(stderr),
    }
  } catch (err) {
    const failure = err as NodeJS.ErrnoException & {
      stderr?: string
      stdout?: string
    }
    const detail =
      args[0] === "commit" && /^nothing to commit\b/m.test(failure.stdout ?? "")
        ? "nothing to commit"
        : diagnostic(failure.stderr ?? "")
    const command =
      /^(?:ls-files|commit|rev-parse|cat-file|worktree|diff|checkout|merge|status|branch|switch|reset|restore|add|stash|log)$/.test(
        args[0],
      )
        ? args[0]
        : ""
    const safeArgs =
      command === "rev-parse" && args[1] === "--show-toplevel"
        ? args.slice(0, 2)
        : [command]
    const operation =
      command === "worktree" && args[1] === "add"
        ? "worktree add (new checkout)"
        : command
    throw new GitError(
      [operation ? `git ${operation} failed` : "Git failed", detail]
        .filter(Boolean)
        .join(": "),
      safeArgs,
      detail,
      failure.stdout ? "[REDACTED]" : "",
      typeof failure.code === "number" ? failure.code : undefined,
    )
  }
}

async function discover(cwd: string, flag: string) {
  const { stdout } = await runGit(cwd, ["rev-parse", flag], {
    rawMachineOutput: true,
  })
  return realpath(resolve(cwd, stdout.replace(/\r?\n$/, "")))
}
export async function resolveGitToplevel(cwd: string) {
  try {
    return await discover(cwd, "--show-toplevel")
  } catch (error) {
    if (!isNonGitError(error)) throw error
    // Git can report a missing repository while .git is only partly
    // populated. Never authorize shared writers on that diagnostic alone.
    let dir = await realpath(cwd)
    for (;;) {
      const marker = await lstat(resolve(dir, ".git")).catch((cause) => {
        if (!missing(cause)) throw cause
      })
      if (marker)
        throw new Error("git rev-parse failed: incomplete checkout", {
          cause: error,
        })
      const parent = dirname(dir)
      if (dir === parent) throw error
      dir = parent
    }
  }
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

const readOnly = { rawMachineOutput: true, env: { GIT_OPTIONAL_LOCKS: "0" } }

export async function listGitWorktrees(cwd: string) {
  const { stdout } = await runGit(
    cwd,
    ["worktree", "list", "--porcelain", "-z"],
    readOnly,
  )
  const records = stdout.split("\0\0")
  if (records.pop() !== "" || !records.length)
    throw new Error("Incomplete Git worktree list")
  return Promise.all(
    records.map(async (record) => {
      const [first, ...fields] = record.split("\0")
      if (!first.startsWith("worktree "))
        throw new Error("Invalid Git worktree record")
      const raw = first.slice("worktree ".length)
      const path = await realpath(raw).catch((error) => {
        // Git retains registrations for missing, prunable checkouts.
        if (!missing(error)) throw error
        return raw
      })
      const value = (prefix: string) =>
        fields.find((field) => field.startsWith(prefix))?.slice(prefix.length)
      return {
        path,
        branch: value("branch refs/heads/"),
        head: value("HEAD "),
        locked: fields.some(
          (field) => field === "locked" || field.startsWith("locked "),
        ),
      }
    }),
  )
}

export async function resolveCommitSha(
  cwd: string,
  ref = "HEAD",
  options: GitOptions = {},
) {
  const { stdout } = await runGit(
    cwd,
    ["rev-parse", "--verify", "--end-of-options", `${ref}^{commit}`],
    options,
  )
  const sha = stdout.trim()
  if (!gitObjectId.test(sha)) throw new Error("Invalid Git revision")
  return sha
}

export async function readTrackedStatus(cwd: string, options: GitOptions = {}) {
  const { stdout } = await runGit(
    cwd,
    ["status", "--porcelain=v2", "-z", "--branch", "-uno"],
    { ...options, env: { ...options.env, ...readOnly.env } },
  )
  return parsePorcelainStatusV2(stdout)
}

export async function isUnbornHead(cwd: string, options: GitOptions = {}) {
  return (await readTrackedStatus(cwd, options)).unborn
}

export async function emptyTreeHash(cwd: string, options: GitOptions = {}) {
  const { stdout } = await runGit(
    cwd,
    ["hash-object", "-t", "tree", "--stdin"],
    { ...options, stdin: "" },
  )
  return stdout.trim()
}

async function counts(dir: string, cached: boolean) {
  const { stdout } = await runGit(
    dir,
    [
      "diff",
      ...(cached ? ["--cached"] : []),
      "--numstat",
      "--find-renames",
      "-z",
    ],
    readOnly,
  )
  return parseGitNumstat(stdout)
}

export function parseGitNumstat(stdout: string) {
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

export type GitStatus = Awaited<ReturnType<typeof getGitStatus>>
export async function getGitStatus(worktreePath: string) {
  const dir = await requireGitRoot(worktreePath)
  const [{ stdout }, index, work] = await Promise.all([
    runGit(
      dir,
      [
        "status",
        "--porcelain=v2",
        "--branch",
        "--ahead-behind",
        "--renames",
        "-uall",
        "-z",
      ],
      readOnly,
    ),
    counts(dir, true),
    counts(dir, false),
  ])
  const status = parsePorcelainStatusV2(stdout)
  for (const file of status.staged) Object.assign(file, index.get(file.path))
  for (const file of status.unstaged) Object.assign(file, work.get(file.path))
  const snapshotFingerprint = await fingerprintStatus(
    dir,
    stdout,
    status.entries,
  )
  return { ...status, snapshotFingerprint }
}

export interface ScratchOptions {
  maxFileBytes?: number
  /** Resolve against a named Git tree or the untouched copy of the index. */
  baseRef?: string | { index: true }
  /** Default to staging working files on the copied index. */
  source?: "tracked" | "untracked" | "index" | { tree: string }
  includeIgnored?: boolean
}
export type SkippedFile =
  | { path: string; reason: "oversize"; sizeBytes: number }
  | { path: string; reason: "ignored" }
export interface StagedScratch {
  baseTree?: string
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
    typeof opts.baseRef !== "string"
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
    runGit(top, args, {
      env: { GIT_INDEX_FILE: indexFile, GIT_OPTIONAL_LOCKS: "0" },
      rawMachineOutput: true,
      stdin,
    })
  try {
    if (typeof opts.source === "object") {
      await git(["read-tree", "--end-of-options", opts.source.tree])
    } else {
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
    }
    if (typeof opts.baseRef === "object")
      base.push((await git(["write-tree"])).stdout.trim())
    const oversize = new Map<string, number>()
    if (opts.source !== "index" && typeof opts.source !== "object") {
      const { stdout } = await git([
        "ls-files",
        ...(opts.source === "untracked" ? [] : ["--modified"]),
        ...(opts.source === "tracked" ? [] : ["--others"]),
        "--exclude-standard",
        "-z",
      ])
      if (opts.source === "untracked") await git(["read-tree", "--empty"])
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
    }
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
    return {
      indexFile,
      scratchPath: indexFile,
      skippedFiles,
      baseTree: base[0],
    }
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

/** A broken gitdir link also reports "not a git repository". Only an
 * explicit absence in the current directory and its parents is safe. */
export function isNonGitError(error: unknown): boolean {
  return (
    error instanceof GitError &&
    error.args[0] === "rev-parse" &&
    error.args[1] === "--show-toplevel" &&
    error.stderr.startsWith(missingRepository)
  )
}
