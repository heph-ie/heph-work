import { randomUUID } from "node:crypto"
import {
  HARD_MAX_GIT_FILE_BYTES,
  runGit,
  type SkippedFile as ScratchSkip,
  stageIntoScratchIndex as stageScratch,
  withScratchIndex,
} from "@heph/node-kit/git"
import { requireRoot } from "./git-actions.js"

// node-kit uses an inclusive maximum. Checkpoints require files under 5 MiB.
export const DEFAULT_MAX_FILE_BYTES = HARD_MAX_GIT_FILE_BYTES - 1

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

function publicSkips(files: ScratchSkip[]): SkippedFile[] {
  return files.map(({ path, reason }) => ({ path, reason }))
}

export async function stageIntoScratchIndex(
  top: string,
  maxFileBytes: number,
): Promise<StagedScratch> {
  const { scratchPath, skippedFiles } = await stageScratch(
    top,
    Math.min(maxFileBytes, DEFAULT_MAX_FILE_BYTES),
  )
  return { scratchPath, skippedFiles: publicSkips(skippedFiles) }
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
  return withScratchIndex(top, { maxFileBytes }, async (staged) => {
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
      skippedFiles: publicSkips(staged.skippedFiles),
    }
  })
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
