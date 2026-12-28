import { randomUUID } from "node:crypto"
import { copyFile, lstat, mkdir, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { resolve } from "node:path"
import { requireRoot } from "./git-actions.js"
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
 * Writes an orphan checkpoint commit capturing the staged scratch index
 * (`git write-tree` + `git commit-tree`), pinned by
 * `refs/heph-work/checkpoints/<checkpointId>` so `git gc` cannot collect
 * it. No branch or the user's index is ever mutated.
 */
export async function writeCheckpoint(
  top: string,
  options: { maxFileBytes?: number; checkpointId?: string } = {},
): Promise<Omit<CheckpointOutcome, "worktreeId">> {
  const maxFileBytes = Math.min(
    options.maxFileBytes ?? DEFAULT_MAX_FILE_BYTES,
    DEFAULT_MAX_FILE_BYTES,
  )
  if (!(maxFileBytes >= 0)) throw new Error("Invalid checkpoint size limit")
  const checkpointId = options.checkpointId ?? `cp_${randomUUID()}`
  await checkpointRef(top, checkpointId)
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

async function checkpointRef(top: string, id: string) {
  if (!/^[a-zA-Z0-9._-]+$/.test(id)) throw new Error("Invalid checkpoint ID")
  const ref = `refs/heph-work/checkpoints/${id}`
  await runGit(top, ["check-ref-format", ref])
  return ref
}

export async function revertCheckpoint({
  worktreePath,
  checkpointId,
  maxFileBytes,
}: {
  maxFileBytes?: number
  worktreePath: string
  checkpointId: string
}) {
  const top = await requireRoot(worktreePath)
  const ref = await checkpointRef(top, checkpointId)
  const target = (
    await runGit(top, ["show-ref", "--verify", "--hash", ref])
  ).stdout.trim()
  const files = (
    await runGit(top, ["ls-tree", "-r", "--name-only", "-z", target])
  ).stdout
    .split("\0")
    .filter(Boolean)
  const entries = (await runGit(top, ["ls-files", "-v", "-z"])).stdout.split(
    "\0",
  )
  if (entries.some((entry) => /^[a-zS]/.test(entry)))
    throw new Error("Cannot safely restore with hidden index entries")
  const safety = await writeCheckpoint(top, {
    maxFileBytes,
    checkpointId: `cp_pre_revert_${randomUUID()}`,
  })
  const targets = new Set(files)
  const directories = new Set<string>()
  for (const file of files) {
    let parent = file
    while (parent.includes("/")) {
      parent = parent.slice(0, parent.lastIndexOf("/"))
      directories.add(parent)
    }
  }
  // Protect both file-to-directory and directory-to-file transitions.
  for (const file of safety.skippedFiles) {
    if (file.reason === "oversize")
      throw new Error("Cannot safely restore with oversized changes")
    const path = file.path.replace(/\/$/, "")
    let prefix = ""
    for (const part of path.split("/")) {
      prefix = prefix ? `${prefix}/${part}` : part
      if (targets.has(prefix))
        throw new Error("Checkpoint overlaps ignored files")
    }
    if (directories.has(path))
      throw new Error("Checkpoint overlaps ignored files")
  }
  // Pin the independent staged version too, including partially staged edits.
  const index = (await runGit(top, ["write-tree"])).stdout.trim()
  await runGit(top, [
    "update-ref",
    `refs/heph-work/indexes/${safety.checkpointId}`,
    index,
  ])
  try {
    // Treat captured untracked files as tracked for this restore only. Git
    // removes precisely the extra snapshot entries without a blanket clean.
    await runGit(top, ["read-tree", "--reset", safety.treeSha])
    await runGit(top, ["read-tree", "--reset", "-u", target])
  } catch (error) {
    await runGit(top, ["read-tree", "--reset", index])
    throw new Error(
      `Restore failed. Safety checkpoint: ${safety.checkpointId}`,
      { cause: error },
    )
  }
  return {
    restoredCheckpointId: checkpointId,
    safetyCheckpointId: safety.checkpointId,
  }
}
