import type { HephClientContext } from "@heph/plugin-sdk/client"
import { formatErrorMessage, useAsyncResource } from "@heph/ui"
import { useEffect, useLayoutEffect, useRef, useState } from "react"
import type { AnnotationsStore } from "./annotations-store.js"
import type { DiscardReview } from "./git-actions.js"
import type { ImageDiff } from "./image-diff.js"
import {
  cardKeysForFiles,
  parseDiffFiles,
  reviewFiles,
  type WorktreeGitStatus,
} from "./parsed-diff.js"
import type { GitDocument } from "./useGitDocuments.js"

interface FileRevision {
  path: string
  leftFingerprint: string
  rightFingerprint: string
}

interface ReviewResult {
  diff: string
  files?: FileRevision[]
  images?: ImageDiff[]
  discardReviews?: DiscardReview[]
}

function snapshot(
  result: ReviewResult,
  status: WorktreeGitStatus | null,
  path?: string,
) {
  const revisions = new Map(result.files?.map((file) => [file.path, file]))
  const files = path
    ? parseDiffFiles(result.diff, new Set([...revisions.keys(), path]))
    : reviewFiles(result.diff, status)
  return {
    status,
    files,
    revisions,
    fileKeys: cardKeysForFiles(files),
    images: new Map(result.images?.map((image) => [image.path, image])),
    reviews: new Map(result.discardReviews?.map((file) => [file.path, file])),
  }
}

export function useReviewSnapshot(
  client: HephClientContext["rpc"],
  store: AnnotationsStore,
  worktreePath: string,
  target: GitDocument | undefined,
  refreshKey: number,
  readStatus: () => Promise<WorktreeGitStatus | null> = () =>
    client.call<WorktreeGitStatus>("worktree.status", { worktreePath }),
) {
  const { kind, path, sha } = target ?? {}
  const [expandedKeys, setExpandedKeys] = useState<Set<string>>(() => new Set())
  const knownKeys = useRef(new Set<string>())

  useEffect(() => {
    const refreshNotes = () => void store.refresh()
    window.addEventListener("focus", refreshNotes)
    return () => window.removeEventListener("focus", refreshNotes)
  }, [store])

  const review = useAsyncResource(
    async () => {
      void store.refresh()
      const input = path
        ? { worktreePath, kind, path, ...(sha ? { sha } : {}) }
        : { worktreePath }
      const [status, result] = await Promise.all([
        path ? null : readStatus().catch(() => null),
        client.call<ReviewResult>(
          kind === "commit" ? "worktree.commitDiff" : "worktree.diff",
          input,
        ),
      ])
      return snapshot(result, status, path)
    },
    { key: JSON.stringify([worktreePath, kind, path, sha]) },
  )

  // A historical tab only needs another request when its image handles expire.
  const liveKey = kind === "commit" ? 0 : refreshKey
  const previous = useRef(liveKey)
  useEffect(() => {
    if (previous.current === liveKey) return
    previous.current = liveKey
    void review.refresh()
  }, [liveKey, review.refresh])

  useLayoutEffect(() => {
    const next = review.data
    if (!next) return
    const known = knownKeys.current
    setExpandedKeys(
      (previous) =>
        new Set(
          next.fileKeys.filter((key) =>
            known.has(key) ? previous.has(key) : next.files.length <= 8,
          ),
        ),
    )
    knownKeys.current = new Set(next.fileKeys)
  }, [review.data])

  return {
    ...(review.data ?? snapshot({ diff: "" }, null)),
    busy:
      review.status === "idle" ||
      review.status === "loading" ||
      review.status === "refreshing",
    error: review.status === "failed" ? formatErrorMessage(review.error) : null,
    refresh: review.refresh,
    expandedKeys,
    setExpandedKeys,
  }
}
