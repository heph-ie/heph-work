import { createHash } from "node:crypto"
import { isAbsolute } from "node:path"
import {
  gitLogFormat,
  gitObjectId,
  parseGitLog,
  parseGitNumstat,
  runGit,
} from "@heph/node-kit"
import { z } from "zod"

const field = z
  .string()
  .min(1)
  .max(4096)
  .refine((s) => !s.includes("\0"))
export const historyInput = z.object({
  ref: field
    .refine((s) => !s.startsWith("-") && !s.includes(":"))
    .default("HEAD"),
  cursor: z.string().min(1).max(128).optional(),
  limit: z.number().int().min(1).max(200).default(50),
  author: field.refine((s) => !s.includes("\n")).optional(),
  search: field.refine((s) => !s.includes("\n")).optional(),
  path: field
    .refine((s) => !isAbsolute(s) && !s.split(/[\\/]/).includes(".."))
    .optional(),
})

export async function resolveTip(root: string, ref: string) {
  try {
    const { stdout } = await runGit(root, [
      "rev-parse",
      "--verify",
      "--end-of-options",
      `${ref}^{commit}`,
    ])
    const sha = stdout.trim()
    if (!gitObjectId.test(sha)) throw new Error("Invalid Git revision")
    return sha
  } catch (error) {
    if (ref === "HEAD") {
      const { stdout } = await runGit(
        root,
        ["status", "--porcelain=v2", "-z", "--branch", "-uno"],
        { env: { GIT_OPTIONAL_LOCKS: "0" } },
      )
      if (stdout.startsWith("# branch.oid (initial)\0")) return null
    }
    throw error
  }
}

export async function getGitHistory(root: string, raw: unknown) {
  const { ref, author, search, path, limit, cursor } = historyInput.parse(raw)
  // Bind the offset to a single worktree and filtered traversal. A branch
  // moving between pages must not shift the commits seen by the client.
  const query = createHash("sha256")
    .update(JSON.stringify([root, ref, author, search, path]))
    .digest("base64url")
  let pinnedSha: string | null
  let offset = 0
  if (cursor) {
    const parts = cursor.split(":")
    if (
      parts.length !== 3 ||
      !gitObjectId.test(parts[0]) ||
      !/^[1-9]\d{0,8}$/.test(parts[1]) ||
      parts[2] !== query
    )
      throw new Error("Invalid Git history cursor")
    pinnedSha = parts[0]
    offset = Number(parts[1])
  } else {
    pinnedSha = await resolveTip(root, ref)
    if (!pinnedSha) return { pinnedSha, commits: [], nextCursor: null }
  }
  const { stdout } = await runGit(root, [
    "--literal-pathspecs",
    "log",
    "-z",
    "--no-show-signature",
    "--no-notes",
    "--encoding=UTF-8",
    `--format=${gitLogFormat}`,
    `--skip=${offset}`,
    `--max-count=${limit + 1}`,
    "--fixed-strings",
    "--regexp-ignore-case",
    ...(author ? [`--author=${author}`] : []),
    ...(search ? [`--grep=${search}`] : []),
    pinnedSha,
    "--",
    ...(path ? [path] : []),
  ])
  const commits = parseGitLog(stdout)
  const nextCursor =
    commits.length > limit ? `${pinnedSha}:${offset + limit}:${query}` : null
  return { pinnedSha, commits: commits.slice(0, limit), nextCursor }
}

// The timeline only needs counts. Avoid building a full patch and capturing
// every binary image before the user has selected a document.
export async function getCommitFiles(root: string, sha?: string) {
  if (!sha || !gitObjectId.test(sha))
    throw new Error("A full commit SHA is required")
  const { stdout } = await runGit(
    root,
    [
      "diff-tree",
      "-r",
      "--root",
      "--diff-merges=first-parent",
      "--no-commit-id",
      "--numstat",
      "-z",
      "--find-renames",
      "--no-ext-diff",
      "--no-textconv",
      sha,
      "--",
    ],
    { rawMachineOutput: true },
  )
  const files = Array.from(parseGitNumstat(stdout), ([path, changes]) => ({
    path,
    ...changes,
  }))
  return { sha, files }
}
