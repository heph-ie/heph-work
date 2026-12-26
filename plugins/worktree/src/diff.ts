import { rm } from "node:fs/promises"
import { DEFAULT_MAX_FILE_BYTES, stageIntoScratchIndex } from "./checkpoint.js"
import { runGit } from "./git-exec.js"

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
      ["diff", "--cached", "--unified=3", "--no-color", base],
      { env: { GIT_INDEX_FILE: staged.scratchPath } },
    )
    return stdout
  } finally {
    await rm(staged.scratchPath, { force: true })
  }
}
