import { gitObjectId } from "@heph/node-kit"
import {
  emptyTreeHash,
  HARD_MAX_GIT_FILE_BYTES,
  runGit,
  type ScratchOptions,
  withScratchIndex,
} from "@heph/node-kit/git"
import { z } from "zod"
import {
  discardVersions,
  reviewTarget,
  validRelativePath,
} from "./git-actions.js"
import { resolveTip } from "./git-history.js"
import type { ImageDiffStore } from "./image-diff.js"

export const diffOptions = z.object({
  kind: z
    .enum(["review_all", "staged", "unstaged", "untracked", "commit"])
    .optional(),
  path: z.string().refine(validRelativePath).optional(),
  sha: z.string().regex(gitObjectId).optional(),
  parentIndex: z.number().int().nonnegative().optional(),
})
type Comparison = z.infer<typeof diffOptions>

async function revisions(
  top: string,
  base: string,
  headSha: string | null,
  { kind, sha, parentIndex = 0 }: Comparison,
): Promise<ScratchOptions & { parentSha?: string | null }> {
  switch (kind) {
    case "commit": {
      if (!sha) throw new Error("A full commit SHA is required")
      const { stdout } = await runGit(top, [
        "rev-list",
        "--parents",
        "-1",
        sha,
        "--",
      ])
      const [commit, ...parents] = stdout.trim().split(" ")
      if (commit !== sha || parentIndex >= Math.max(1, parents.length))
        throw new Error("Invalid commit or parent index")
      const parentSha = parents[parentIndex] ?? null
      return {
        baseRef: parentSha ?? (await emptyTreeHash(top)),
        source: { tree: sha },
        parentSha,
      }
    }
    case "staged":
      return { baseRef: headSha ?? (await emptyTreeHash(top)), source: "index" }
    case "unstaged":
      return { baseRef: { index: true }, source: "tracked" }
    case "untracked":
      return { baseRef: await emptyTreeHash(top), source: "untracked" }
    default:
      return {
        baseRef:
          base === "HEAD" ? (headSha ?? (await emptyTreeHash(top))) : base,
      }
  }
}

// The NUL-delimited raw format carries full blob identities, including both
// names of renames. A zero object ID denotes the absent side of a change.
export function changedFiles(raw: string) {
  const fields = raw.split("\0")
  const files = []
  for (let i = 0; i < fields.length - 1; ) {
    const [leftMode, rightMode, leftFingerprint, rightFingerprint, status] =
      fields[i++].slice(1).split(" ")
    const originalPath = /^[RC]/.test(status) ? fields[i++] : undefined
    const path = fields[i++]
    files.push({
      path,
      originalPath,
      status,
      leftMode,
      rightMode,
      leftFingerprint,
      rightFingerprint,
    })
  }
  return files
}

export async function getUnifiedDiffForTop(
  top: string,
  base: string,
  options: Comparison & { maxFileBytes?: number } = {},
  images?: ImageDiffStore,
  headSha?: string | null,
) {
  const {
    path,
    kind = "review_all",
    sha,
    parentIndex,
  } = diffOptions.parse(options)
  const { parentSha, ...pair } = await revisions(
    top,
    base,
    headSha === undefined ? await resolveTip(top, "HEAD") : headSha,
    { kind, sha, parentIndex },
  )
  return withScratchIndex(
    top,
    {
      ...pair,
      maxFileBytes: Math.min(
        options.maxFileBytes ?? HARD_MAX_GIT_FILE_BYTES,
        HARD_MAX_GIT_FILE_BYTES - 1,
      ),
      includeIgnored: false,
    },
    async ({ indexFile, baseTree, skippedFiles }) => {
      if (!baseTree) throw new Error("Missing comparison base")
      const env = { GIT_INDEX_FILE: indexFile, GIT_OPTIONAL_LOCKS: "0" }
      const args = [
        "--literal-pathspecs",
        "diff",
        "--cached",
        "--no-ext-diff",
        "--no-textconv",
        "--no-color",
        "--find-renames",
      ]
      const { stdout } = await runGit(
        top,
        [...args, "--raw", "--no-abbrev", "-z", baseTree, "--"],
        { env, rawMachineOutput: true },
      )
      const files = changedFiles(stdout).filter(
        (file) => !path || file.path === path || file.originalPath === path,
      )
      const paths = path
        ? files.flatMap((file) =>
            file.originalPath ? [file.originalPath, file.path] : [file.path],
          )
        : []
      const diff = files.length
        ? (
            await runGit(
              top,
              [...args, "--unified=3", baseTree, "--", ...paths],
              { env },
            )
          ).stdout
        : ""
      const imageDiffs = []
      if (images && files.length) {
        // Git's binary classification also covers files with no extension.
        // Use literal NUL-delimited names, never parse the patch's display paths.
        const binary = new Set<string>()
        if (diff.includes("Binary files ")) {
          const stats = await runGit(
            top,
            [
              ...args,
              "--no-renames",
              "--numstat",
              "-z",
              baseTree,
              "--",
              ...paths,
            ],
            { env },
          )
          for (const row of stats.stdout.split("\0")) {
            if (row.startsWith("-\t-\t")) binary.add(row.slice(4))
          }
        }
        for (const file of files) {
          if (
            !binary.has(file.path) &&
            !binary.has(file.originalPath ?? "") &&
            !/\.(?:png|jpe?g|webp|gif)$/i.test(file.path)
          )
            continue
          const image = await images.capture(
            top,
            file.path,
            file.leftMode.startsWith("100") ? file.leftFingerprint : undefined,
            file.rightMode.startsWith("100")
              ? file.rightFingerprint
              : undefined,
          )
          if (image) imageDiffs.push(image)
        }
      }
      // A scoped document pins the selected blobs. A whole review pins tree IDs.
      const selected = path && files.length === 1 ? files[0] : undefined
      return {
        kind,
        sha,
        parentSha,
        diff,
        files,
        images: imageDiffs,
        leftFingerprint: selected?.leftFingerprint ?? baseTree,
        rightFingerprint:
          selected?.rightFingerprint ??
          (await runGit(top, ["write-tree"], { env })).stdout.trim(),
        skipped: new Set(skippedFiles.map((file) => file.path)),
      }
    },
  )
}

export async function getReviewSnapshot(
  top: string,
  base: string,
  options: Comparison = {},
  images?: ImageDiffStore,
) {
  const { kind = "review_all", path } = diffOptions.parse(options)
  const headSha = await resolveTip(top, "HEAD")
  const target = kind === "review_all" ? await reviewTarget(top) : {}
  const paths = path ? [path] : []
  const before =
    kind === "staged" || kind === "commit"
      ? null
      : await discardVersions(top, paths)
  const { skipped, ...snapshot } = await getUnifiedDiffForTop(
    top,
    base,
    options,
    images,
    headSha,
  )
  const discardReviews = []
  if (before?.size) {
    // Withhold tokens even for a transient rewrite that restored the same bytes.
    const after = await discardVersions(top, paths)
    const visible = new Set(
      snapshot.files.flatMap((file) => [file.path, file.originalPath]),
    )
    for (const [path, { reviewToken, changedAt }] of before) {
      const current = after.get(path)
      if (
        visible.has(path) &&
        !skipped.has(path) &&
        current?.reviewToken === reviewToken &&
        current.changedAt === changedAt
      )
        discardReviews.push({ path, reviewToken })
    }
  }
  if (kind !== "commit" && (await resolveTip(top, "HEAD")) !== headSha)
    throw new Error("HEAD changed during review. Refresh the diff.")
  return {
    ...snapshot,
    headSha,
    ...target,
    ...(target.targetSha && { sourceSha: headSha }),
    discardReviews,
  }
}
