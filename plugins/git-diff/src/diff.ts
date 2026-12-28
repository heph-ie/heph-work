import { randomUUID } from "node:crypto"
import { copyFile, lstat, mkdir, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { resolve } from "node:path"
import { type GitResult, runGit } from "./git-exec.js"

export const DEFAULT_MAX_FILE_BYTES = 5 * 1024 * 1024

export interface SkippedFile {
  path: string
  reason: "oversize" | "ignored"
}

export interface StagedScratch {
  scratchPath: string
  skippedFiles: SkippedFile[]
}

async function resolveScratchDir(): Promise<string> {
  const candidates = [
    tmpdir(),
    ...(process.platform === "win32" ? [] : ["/tmp"]),
  ]
  for (const dir of candidates) {
    try {
      await mkdir(dir, { recursive: true })
      return dir
    } catch {
      // Fall back if the inherited TMPDIR cannot be recreated.
    }
  }
  return tmpdir()
}

/**
 * Copies the worktree's live index into a scratch file under the OS temp
 * dir. Copying (rather than `read-tree` from a tree) preserves per-entry
 * flags such as sparse-checkout skip-worktree, so cone-external paths are
 * never misreported as deletions. The user's real index is never written.
 */
async function copyLiveIndex(top: string): Promise<string> {
  const { stdout } = await runGit(top, ["rev-parse", "--git-path", "index"])
  const indexPath = resolve(top, stdout.trim())
  const scratchDir = await resolveScratchDir()
  const scratchPath = resolve(scratchDir, `heph-scratch-${randomUUID()}`)
  try {
    await copyFile(indexPath, scratchPath)
  } catch {
    // No index on disk yet (fresh worktree): seed the scratch from HEAD.
    await writeFile(scratchPath, "")
    await runGit(top, ["read-tree", "HEAD"], {
      env: { GIT_INDEX_FILE: scratchPath },
    })
  }
  return scratchPath
}

async function gitWithScratch(
  top: string,
  scratchPath: string,
  args: string[],
): Promise<GitResult> {
  return runGit(top, args, { env: { GIT_INDEX_FILE: scratchPath } })
}

/**
 * Stages the worktree's full state (tracked changes, untracked-but-not-
 * ignored files, deletions) into the scratch index via `git add -A`, then
 * drops every staged entry whose on-disk file exceeds `maxFileBytes`,
 * recording it as `oversize`. Gitignored paths never reach the index;
 * they are enumerated (directories collapsed) as `ignored` metadata only.
 * Already-committed content larger than the limit rides along: excluding
 * it would produce a checkpoint tree missing files its base tree has.
 */
export async function stageIntoScratchIndex(
  top: string,
  maxFileBytes: number,
): Promise<StagedScratch> {
  const scratchPath = await copyLiveIndex(top)
  try {
    await gitWithScratch(top, scratchPath, ["add", "-A"])
    const skippedFiles: SkippedFile[] = []
    const { stdout } = await gitWithScratch(top, scratchPath, [
      "diff",
      "--cached",
      "--name-only",
      "--no-renames",
      "-z",
      "HEAD",
    ])
    for (const entry of stdout.split("\0")) {
      if (entry === "") {
        continue
      }
      let size: number
      try {
        size = (await lstat(resolve(top, entry))).size
      } catch {
        continue // deletion staged: nothing on disk to size-check
      }
      if (size > maxFileBytes) {
        await gitWithScratch(top, scratchPath, [
          "--literal-pathspecs",
          "reset",
          "-q",
          "--",
          entry,
        ])
        skippedFiles.push({ path: entry, reason: "oversize" })
      }
    }
    const { stdout: ignored } = await runGit(top, [
      "ls-files",
      "--others",
      "--ignored",
      "--exclude-standard",
      "--directory",
      "-z",
    ])
    for (const entry of ignored.split("\0")) {
      if (entry !== "") {
        skippedFiles.push({ path: entry, reason: "ignored" })
      }
    }
    return { scratchPath, skippedFiles }
  } catch (err) {
    await rm(scratchPath, { force: true })
    throw err
  }
}

/**
 * Unified diff of the worktree's full state (tracked edits, untracked-but-
 * not-ignored new files, deletions) against `base`. The diff reads the
 * same scratch-index staging as checkpoints, so the oversize skip applies
 * here too — a >5MB binary must not be dumped into a reviewable diff.
 */
export async function getUnifiedDiffForTop(
  top: string,
  base: string,
  options: { maxFileBytes?: number } = {},
): Promise<string> {
  const staged = await stageIntoScratchIndex(
    top,
    options.maxFileBytes ?? DEFAULT_MAX_FILE_BYTES,
  )
  try {
    const { stdout } = await runGit(
      top,
      ["diff", "--cached", "--unified=3", "--no-color", base, "--"],
      { env: { GIT_INDEX_FILE: staged.scratchPath } },
    )
    return stdout
  } finally {
    await rm(staged.scratchPath, { force: true })
  }
}
