import { randomUUID } from "node:crypto"
import { copyFile, rm, stat, writeFile } from "node:fs/promises"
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

export interface CheckpointOutcome {
  checkpointId: string
  commitSha: string
  treeSha: string
  /** Worktree row this checkpoint belongs to, when resolvable. */
  worktreeId?: string
  skippedFiles: SkippedFile[]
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
  const scratchPath = resolve(tmpdir(), `heph-scratch-${randomUUID()}`)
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
      "-z",
      "HEAD",
    ])
    for (const entry of stdout.split("\0")) {
      if (entry === "") {
        continue
      }
      let size: number
      try {
        size = (await stat(resolve(top, entry))).size
      } catch {
        continue // deletion staged: nothing on disk to size-check
      }
      if (size > maxFileBytes) {
        await gitWithScratch(top, scratchPath, ["reset", "-q", "--", entry])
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
 * Writes an orphan checkpoint commit capturing the staged scratch index
 * (`git write-tree` + `git commit-tree`), pinned by
 * `refs/heph-work/checkpoints/<checkpointId>` so `git gc` cannot collect
 * it. No branch or the user's index is ever mutated.
 */
export async function writeCheckpoint(
  top: string,
  options: { maxFileBytes?: number; checkpointId?: string } = {},
): Promise<Omit<CheckpointOutcome, "worktreeId">> {
  const maxFileBytes = options.maxFileBytes ?? DEFAULT_MAX_FILE_BYTES
  const checkpointId = options.checkpointId ?? `cp_${randomUUID()}`
  const staged = await stageIntoScratchIndex(top, maxFileBytes)
  try {
    const env = { GIT_INDEX_FILE: staged.scratchPath }
    const treeSha = (await runGit(top, ["write-tree"], { env })).stdout.trim()
    const commitSha = (
      await runGit(
        top,
        ["commit-tree", treeSha, "-m", `heph-work checkpoint ${checkpointId}`],
        { env },
      )
    ).stdout.trim()
    await runGit(top, [
      "update-ref",
      `refs/heph-work/checkpoints/${checkpointId}`,
      commitSha,
    ])
    return {
      checkpointId,
      commitSha,
      treeSha,
      skippedFiles: staged.skippedFiles,
    }
  } finally {
    await rm(staged.scratchPath, { force: true })
  }
}
