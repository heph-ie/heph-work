import type { Worktree } from "@heph/protocol"
import { Button, Dialog, formatErrorMessage, useAsyncResource } from "@heph/ui"
import { useRef, useState } from "react"
import { useApp } from "../app-context.js"
import { useStore } from "../hooks.js"
import { removeEntity } from "../lib/project-helpers.js"

interface Impact {
  threadIds: string[]
  activeTurnIds: string[]
  activeTaskIds: string[]
  pendingGateIds: string[]
  queuedDeliveryIds: string[]
  activeHoldIds?: string[]
  activeWriterThreadId: string | null
  modifiedPaths?: string[]
  untrackedPaths?: string[]
  dirtyCount: number
  untrackedCount: number
  unpushedCount: number
  blockers: string[]
  canRemove: boolean
}

export function WorktreeRemovalDialog({
  trees,
  onClose,
}: {
  trees: readonly Worktree[]
  onClose: () => void
}) {
  const { client, stores, t, toast } = useApp()
  const threads = useStore(stores.thread)
  const { worktreeRemoval } = t
  const labels: Record<string, string> = worktreeRemoval.labels
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState("")
  const removed = useRef(new Set<string>())
  const inspect = (worktreeId: string) =>
    client.call<Impact>("worktree.inspectRemoval", { worktreeId })
  const review = useAsyncResource(
    async () => {
      const results = []
      for (const tree of trees) {
        if (removed.current.has(tree.id)) continue
        results.push({ tree, impact: await inspect(tree.id) })
      }
      return results
    },
    { key: trees.map((w) => w.id).join("\0") },
  )
  const allowed =
    review.status === "ready" &&
    review.data.length > 0 &&
    review.data.every(
      ({ impact }) => impact?.canRemove && impact.blockers.length === 0,
    )
  async function remove() {
    if (!allowed || busy || !review.data) return
    setBusy(true)
    setError("")
    try {
      for (const { tree, impact } of review.data) {
        const latest = await inspect(tree.id)
        if (
          !latest.canRemove ||
          latest.blockers.length ||
          JSON.stringify(latest.threadIds) !== JSON.stringify(impact.threadIds)
        ) {
          await review.refresh()
          setError(worktreeRemoval.impactChanged)
          return
        }
        await client.call("worktree.remove", {
          worktreeId: tree.id,
          expectedThreadIds: impact.threadIds,
        })
        removed.current.add(tree.id)
        stores.worktree.set((prev) => removeEntity(prev, tree.id))
      }
      onClose()
    } catch (cause) {
      const message = formatErrorMessage(cause)
      setError(message)
      toast.show({ tone: "fail", title: message })
      await review.refresh()
    } finally {
      setBusy(false)
    }
  }
  return (
    <Dialog
      open
      title={worktreeRemoval.title}
      closeLabel={t.close}
      description={worktreeRemoval.description}
      onClose={() => {
        if (!busy) onClose()
      }}
      footer={
        <>
          <Button variant="ghost" disabled={busy} onClick={onClose}>
            {t.cancel}
          </Button>
          <Button disabled={busy} onClick={() => void review.refresh()}>
            {t.refresh}
          </Button>
          <Button
            variant="destructive"
            loading={busy}
            disabled={!allowed}
            onClick={() => void remove()}
          >
            {t.confirmRemove}
          </Button>
        </>
      }
    >
      {error && (
        <p role="alert" className="text-status-fail-fg">
          {error}
        </p>
      )}
      {review.status === "failed" ? (
        <p role="alert">{formatErrorMessage(review.error)}</p>
      ) : !review.data ? (
        t.loading
      ) : (
        review.data.map(({ tree, impact }) => {
          const groups = {
            turns: impact.activeTurnIds,
            tasks: impact.activeTaskIds,
            gates: impact.pendingGateIds,
            deliveries: impact.queuedDeliveryIds,
            holds: impact.activeHoldIds ?? [],
          }
          return (
            <section
              key={tree.id}
              className="space-y-2 py-2 text-xs"
              data-testid={`worktree-confirm-${tree.id}`}
            >
              <p className="break-all font-mono">{tree.path}</p>
              <p>
                {worktreeRemoval.boundThreads} · {impact.threadIds.length}
              </p>
              {impact.threadIds.map((id) => (
                <div className="break-all" key={id}>
                  {threads.find((th) => th.id === id)?.title} <code>{id}</code>
                </div>
              ))}
              <div className="flex flex-wrap gap-2 text-ink-secondary">
                {Object.entries(groups).map(([key, ids]) => (
                  <span key={key}>
                    {labels[key]} {ids.length}
                  </span>
                ))}
                <span>
                  {labels.dirty} {impact.dirtyCount}
                </span>
                <span>
                  {labels.untracked} {impact.untrackedCount}
                </span>
                <span>
                  {labels.unpushed} {impact.unpushedCount}
                </span>
              </div>
              {(
                [
                  ["dirty", impact.modifiedPaths, impact.dirtyCount],
                  ["untracked", impact.untrackedPaths, impact.untrackedCount],
                ] as const
              ).map(([kind, paths, total]) =>
                paths?.length ? (
                  <details key={kind}>
                    <summary>
                      {labels[kind]} · {paths.length}/{total}
                    </summary>
                    {paths.map((path) => (
                      <p key={path} className="break-all font-mono">
                        {path}
                      </p>
                    ))}
                  </details>
                ) : null,
              )}
              {Object.entries(groups).map(
                ([key, ids]) =>
                  ids.length > 0 && (
                    <p className="break-all" key={key}>
                      {labels[key]} · <code>{ids.join(", ")}</code>
                    </p>
                  ),
              )}
              {impact.blockers.length > 0 && (
                <p
                  role="alert"
                  className="break-all rounded-md bg-status-warn p-2 text-status-warn-fg"
                >
                  {worktreeRemoval.blocked} ·{" "}
                  {impact.blockers
                    .map((key) =>
                      Object.hasOwn(labels, key) ? labels[key] : key,
                    )
                    .join(" · ")}{" "}
                  {impact.activeWriterThreadId}
                </p>
              )}
            </section>
          )
        })
      )}
    </Dialog>
  )
}
