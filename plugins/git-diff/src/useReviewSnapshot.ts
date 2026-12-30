import type { HephClientContext } from "@heph/plugin-sdk/client"
import { useCallback, useEffect, useRef, useState } from "react"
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
) {
  const { kind, path, sha } = target ?? {}
  const [review, setReview] = useState(() => snapshot({ diff: "" }, null))
  const [busy, setBusy] = useState(true)
  const [error, setError] = useState<string | null>(null)
  const [tick, setTick] = useState(0)
  const refresh = useCallback(() => setTick((n) => n + 1), [])
  const [expandedKeys, setExpandedKeys] = useState<Set<string>>(() => new Set())
  const knownKeys = useRef(new Set<string>())

  useEffect(() => {
    const refreshNotes = () => void store.refresh()
    window.addEventListener("focus", refreshNotes)
    return () => window.removeEventListener("focus", refreshNotes)
  }, [store])

  // A historical tab only needs another request when its image handles expire.
  const liveKey = kind === "commit" ? 0 : refreshKey
  useEffect(() => {
    void tick
    void liveKey
    void store.refresh()
    let cancelled = false
    setBusy(true)
    setError(null)
    const input = path
      ? { worktreePath, kind, path, ...(sha ? { sha } : {}) }
      : { worktreePath }
    void Promise.all([
      path
        ? null
        : client
            .call<WorktreeGitStatus>("worktree.status", { worktreePath })
            .catch(() => null),
      client.call<ReviewResult>(
        kind === "commit" ? "worktree.commitDiff" : "worktree.diff",
        input,
      ),
    ])
      .then(([status, result]) => {
        if (cancelled) return
        const next = snapshot(result, status, path)
        setReview(next)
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
      })
      .catch((cause: unknown) => {
        if (!cancelled)
          setError(cause instanceof Error ? cause.message : String(cause))
      })
      .finally(() => {
        if (!cancelled) setBusy(false)
      })
    return () => {
      cancelled = true
    }
  }, [client, store, worktreePath, path, kind, sha, tick, liveKey])
  return {
    ...review,
    busy,
    setBusy,
    error,
    refresh,
    expandedKeys,
    setExpandedKeys,
  }
}
