import {
  HARD_MAX_GIT_FILE_BYTES,
  runGit,
  withScratchIndex,
} from "@heph/node-kit/git"
import { discardVersions, head, reviewTarget } from "./git-actions.js"

export async function getReviewSnapshot(top: string, base: string) {
  const headSha = await head(top)
  const target = await reviewTarget(top)
  const before = await discardVersions(top)
  const { diff, skipped } = await getUnifiedDiffForTop(
    top,
    base === "HEAD" ? headSha : base,
  )
  // A file can change and change back while Git builds the scratch index.
  // Require both the bytes and the file change time to span the review.
  const after = await discardVersions(top)
  const discardReviews = []
  for (const [path, { reviewToken, changedAt }] of before) {
    const current = after.get(path)
    if (
      !skipped.has(path) &&
      current?.reviewToken === reviewToken &&
      current.changedAt === changedAt
    )
      discardReviews.push({ path, reviewToken })
  }
  if ((await head(top)) !== headSha)
    throw new Error("HEAD changed during review. Refresh the diff.")
  return { diff, headSha, ...target, discardReviews }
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
) {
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
    async ({ indexFile, skippedFiles }) => {
      const { stdout } = await runGit(
        top,
        ["diff", "--cached", "--unified=3", "--no-color", baseRef, "--"],
        { env: { GIT_INDEX_FILE: indexFile } },
      )
      return { diff: stdout, skipped: new Set(skippedFiles.map((f) => f.path)) }
    },
  )
}
