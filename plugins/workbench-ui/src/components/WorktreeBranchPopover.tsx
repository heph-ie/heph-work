import type { Thread, Worktree } from "@heph/protocol"
import { Button, formatErrorMessage, useFloatingLayer } from "@heph/ui"
import { GitBranch } from "lucide-react"
import { useEffect, useLayoutEffect, useRef, useState } from "react"
import { createPortal } from "react-dom"
import { useApp } from "../app-context.js"
import { upsertEntity } from "../lib/project-helpers.js"
import { useWorktreeInspectionResource } from "../lib/useWorktreeInspection.js"
import { BranchPicker } from "./BranchPicker.js"
import { WorktreeRemovalDialog } from "./WorktreeRemovalDialog.js"

export function WorktreeBranchPopover({
  thread,
  tree,
  path,
  title,
}: {
  thread: Thread
  tree?: Worktree
  path: string
  title: string
}) {
  const { client, stores, route, nav, t, ui, toast, navigate, openDiff } =
    useApp()
  const labels = t.branchPopover
  const triggerRef = useRef<HTMLSpanElement>(null)
  const layerRef = useRef<HTMLDivElement>(null)
  const [open, setOpen] = useState(false)
  const [review, setReview] = useState<string>()
  const [action, setAction] = useState<"isolate" | "switch">()
  if (review !== undefined && review !== tree?.id) setReview(undefined)
  const [revision, setRevision] = useState(0)
  const { workspaceId, channelId } = thread
  const activeThread = useRef<string | null>(null)
  useLayoutEffect(() => {
    activeThread.current = thread.id
    return () => {
      activeThread.current = null
    }
  }, [thread.id])
  const dismiss = useFloatingLayer({
    open,
    triggerRef,
    layerRef,
    onClose: () => setOpen(false),
  })
  function close() {
    dismiss(false)
    triggerRef.current?.querySelector("button")?.focus()
  }
  useEffect(() => {
    if (open) layerRef.current?.focus()
  }, [open])
  const inspection = useWorktreeInspectionResource(
    !open
      ? undefined
      : tree
        ? { worktreeId: tree.id }
        : { workspaceId, threadId: thread.id },
  )
  const info = inspection.data
  const drift = tree && info && tree.branch !== info.branch
  const managed = !!(tree || thread.worktreeId)
  const unavailable = inspection.state === "unavailable"
  const busy = !!(action || inspection.pending || unavailable)
  const canIsolate = !!info?.headSha && !busy
  const blocked = busy || !!info?.locked || !!info?.activeWriterThreadId
  function refresh() {
    setRevision((value) => value + 1)
    inspection.refresh()
  }
  async function selectBranch(name: string, create: boolean) {
    if (!info || blocked || (!create && managed)) return false
    const scope = { workspaceId, threadId: thread.id }
    const generation = client.endpointGeneration
    setAction("switch")
    try {
      if (create) {
        await client.call("worktree.createBranch", {
          ...scope,
          name,
          startRef: info.headSha,
          checkout: !managed,
        })
      } else {
        await client.call("worktree.checkout", {
          ...scope,
          branch: name,
          expectedHead: info.headSha || null,
        })
      }
      return (
        generation === client.endpointGeneration &&
        activeThread.current === thread.id
      )
    } catch (cause) {
      if (generation === client.endpointGeneration)
        toast.show({ title: formatErrorMessage(cause), tone: "fail" })
      return false
    } finally {
      setAction(undefined)
      if (generation === client.endpointGeneration) refresh()
    }
  }
  const terminal = ui
    ?.get("bottomPanel")
    .find((item) => item.id === "heph.terminal")
  async function copy(value: string) {
    try {
      await navigator.clipboard.writeText(value)
      toast.show({ title: t.copied, tone: "done" })
    } catch (cause) {
      toast.show({ title: formatErrorMessage(cause), tone: "fail" })
    }
  }
  async function isolate() {
    if (!canIsolate || !info) return
    const generation = client.endpointGeneration
    setAction("isolate")
    try {
      // Git preparation precedes the single transaction that publishes both
      // records. No unbound thread is visible even if the response is lost.
      const { thread: next, worktree } = await client.call<{
        thread: Thread
        worktree: Worktree
      }>("worktree.isolate", {
        sourceThreadId: thread.id,
        title: `${title} · ${info.headSha.slice(0, 8)}`,
        baseRef: info.headSha,
      })
      if (generation !== client.endpointGeneration) return
      stores.worktree.set((prev) => upsertEntity(prev, worktree))
      stores.thread.set((prev) => upsertEntity(prev, next))
      if (
        activeThread.current !== thread.id ||
        (nav &&
          (nav.route.getSnapshot() !== route || nav.mainView.getSnapshot()))
      )
        return
      setOpen(false)
      navigate({ kind: "channel", channelId, threadId: next.id })
    } catch (cause) {
      if (generation === client.endpointGeneration)
        toast.show({ title: formatErrorMessage(cause), tone: "fail" })
    } finally {
      setAction(undefined)
    }
  }
  return (
    <>
      <span ref={triggerRef} className="app-no-drag inline-flex shrink-0">
        <Button
          variant="ghost"
          size="sm"
          aria-label={labels.label}
          aria-expanded={open}
          aria-haspopup="dialog"
          onClick={() => setOpen(!open)}
        >
          <GitBranch size={13} />
          <span className="max-w-28 truncate font-mono text-xs">
            {tree?.branch ?? labels.local}
          </span>
        </Button>
      </span>
      {open &&
        createPortal(
          <div
            ref={layerRef}
            role="dialog"
            aria-label={labels.label}
            tabIndex={-1}
            className="fixed z-50 w-80 max-w-[95vw] space-y-2 overflow-auto rounded-xl bg-surface p-3 text-xs text-ink-secondary shadow-[var(--shadow-popover)] outline-none"
          >
            <p className="break-all font-mono">{path}</p>
            {!tree && <p>{labels.shared}</p>}
            {tree && (
              <p className="break-all">
                {labels.recorded} · <code>{tree.branch}</code>
              </p>
            )}
            {inspection.error && (
              <p className="break-words text-status-fail-fg" role="alert">
                {inspection.error}
              </p>
            )}
            {!info ? (
              !inspection.error && t.loading
            ) : !info.isGit ? (
              <p>{labels.serialized}</p>
            ) : (
              <>
                <p className="break-all">
                  HEAD ·{" "}
                  <code>
                    {info.branch ?? labels.detached} {info.headSha.slice(0, 8)}
                  </code>
                </p>
                {drift && (
                  <p className="text-status-warn-fg">{labels.changed}</p>
                )}
                <p title={info.baseRef}>
                  {labels.base} · <code>{info.baseRef.slice(0, 12)}</code> ·{" "}
                  {labels.ahead} {info.ahead} · {labels.behind} {info.behind}
                </p>
                <p>
                  {labels.modified} {info.dirtyCount} ·{" "}
                  {t.gitDelivery.untracked} {info.untrackedCount}
                </p>
              </>
            )}
            {(info?.locked || info?.activeWriterThreadId) && (
              <p className="break-all text-status-warn-fg">
                {labels.locked} · {info.activeWriterThreadId}
              </p>
            )}
            {info?.isGit && (
              <BranchPicker
                key={JSON.stringify([
                  client.endpointGeneration,
                  workspaceId,
                  thread.id,
                  tree?.id,
                ])}
                workspaceId={workspaceId}
                threadId={thread.id}
                managed={managed}
                disabled={blocked}
                revision={revision}
                canCreate={!!info.headSha}
                onSelect={selectBranch}
              />
            )}
            <div className="flex flex-wrap gap-1 pt-1">
              <Button
                variant="ghost"
                size="sm"
                loading={inspection.pending || action === "switch"}
                onClick={refresh}
              >
                {unavailable ? t.retry : t.refresh}
              </Button>
              {info?.branch && (
                <Button
                  variant="ghost"
                  size="sm"
                  onClick={() => void copy(info.branch ?? "")}
                >
                  {labels.copyBranch}
                </Button>
              )}
              <Button variant="ghost" size="sm" onClick={() => void copy(path)}>
                {t.copyPath}
              </Button>
              <Button
                variant="ghost"
                size="sm"
                disabled={!info?.isGit}
                onClick={() => {
                  close()
                  openDiff({
                    worktreePath: path,
                    threadId: thread.id,
                    workspaceId,
                    channelId,
                    title,
                  })
                }}
              >
                {t.diff}
              </Button>
              <Button
                variant="ghost"
                size="sm"
                disabled={!terminal}
                onClick={() => {
                  close()
                  if (terminal) ui?.bottomPanel.open(terminal.id)
                }}
              >
                {t.terminal}
              </Button>
              <Button
                variant="ghost"
                size="sm"
                loading={action === "isolate"}
                disabled={!canIsolate}
                onClick={() => void isolate()}
              >
                {labels.isolate}
              </Button>
              {tree && (
                <Button
                  size="sm"
                  variant="destructive"
                  disabled={!!action}
                  onClick={() => {
                    close()
                    setReview(tree.id)
                  }}
                >
                  {labels.remove}
                </Button>
              )}
            </div>
          </div>,
          document.body,
        )}
      {tree && review === tree.id && (
        <WorktreeRemovalDialog
          trees={[tree]}
          onClose={() => setReview(undefined)}
        />
      )}
    </>
  )
}
