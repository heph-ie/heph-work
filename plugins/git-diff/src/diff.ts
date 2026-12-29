import {
  HARD_MAX_GIT_FILE_BYTES,
  runGit,
  withScratchIndex,
} from "@heph/node-kit/git"
import { head, reviewTarget } from "./git-actions.js"

export async function getReviewSnapshot(top: string, base: string) {
  const headSha = await head(top)
  const target = await reviewTarget(top)
  const diff = await getUnifiedDiffForTop(top, base === "HEAD" ? headSha : base)
  if ((await head(top)) !== headSha)
    throw new Error("HEAD changed during review. Refresh the diff.")
  return { diff, headSha, ...target }
}

/**
 * Unified diff of the worktree's full state (tracked edits, untracked-but-
 * not-ignored new files, deletions) against `base`. The diff reads the
 * same scratch-index staging as checkpoints, so the oversize skip applies
 * here too — a binary of 5 MiB or larger must not be dumped into a reviewable diff.
 */
export async function getUnifiedDiffForTop(
  top: string,
  base: string,
  options: { maxFileBytes?: number } = {},
): Promise<string> {
  // Pin the tree so a moving branch cannot invalidate the size checks.
  const baseRef = (
    await runGit(top, [
      "rev-parse",
      "--verify",
      "--end-of-options",
      `${base}^{tree}`,
    ])
  ).stdout.trim()
  return withScratchIndex(
    top,
    {
      maxFileBytes: Math.min(
        options.maxFileBytes ?? HARD_MAX_GIT_FILE_BYTES,
        HARD_MAX_GIT_FILE_BYTES - 1,
      ),
      baseRef,
      includeIgnored: false,
    },
    async ({ indexFile }) => {
      const { stdout } = await runGit(
        top,
        ["diff", "--cached", "--unified=3", "--no-color", baseRef, "--"],
        { env: { GIT_INDEX_FILE: indexFile } },
      )
      return stdout
    },
  )
}
