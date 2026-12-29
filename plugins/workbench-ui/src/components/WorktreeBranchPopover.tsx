import type { Thread, Worktree } from "@heph/protocol"
import { Button, useAsyncResource, useFloatingLayer } from "@heph/ui"
import { GitBranch } from "lucide-react"
import { useEffect, useRef, useState } from "react"
import { createPortal } from "react-dom"
import { useApp } from "../app-context.js"
import { upsertEntity } from "../lib/project-helpers.js"
import { WorktreeRemovalDialog } from "./WorktreeRemovalDialog.js"

interface Inspection {
  isGit: boolean
  branch: string | null
  headSha: string
  baseRef: string
  dirtyCount: number
  untrackedCount: number
  ahead: number
  behind: number
  locked: boolean
  activeWriterThreadId: string | null
}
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
  const { client, stores, locale, t, ui, toast, navigate, openDiff } = useApp()
  const zh = locale === "zh-CN"
  const triggerRef = useRef<HTMLSpanElement>(null)
  const layerRef = useRef<HTMLDivElement>(null)
  const [open, setOpen] = useState(false)
  const [review, setReview] = useState(false)
  const [creating, setCreating] = useState(false)
  const { workspaceId, channelId } = thread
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
  const inspection = useAsyncResource(
    () =>
      client.call<Inspection>(
        "worktree.inspect",
        tree ? { worktreeId: tree.id } : { workspaceId, threadId: thread.id },
      ),
    { enabled: open, key: tree?.id ?? thread.id },
  )
  const info = inspection.data
  const drift = tree && info && tree.branch !== info.branch
  const local = zh ? "本地目录" : "Local"
  const label = zh ? "分支与工作树" : "Branch and worktree"
  const terminal = ui
    ?.get("bottomPanel")
    .find((item) => item.id === "heph.terminal")
  async function copy(value: string) {
    try {
      await navigator.clipboard.writeText(value)
      toast.show({ title: zh ? "已复制" : "Copied", tone: "done" })
    } catch (cause) {
      toast.show({ title: String(cause), tone: "fail" })
    }
  }
  async function isolate() {
    if (creating || !info?.headSha) return
    setCreating(true)
    try {
      const next = await client.call<Thread>("thread.create", {
        workspaceId,
        channelId,
        title: `${title} · ${info.headSha.slice(0, 8)}`,
        activeAgentProfileId: thread.activeAgentProfileId,
      })
      const checkout = await client.call<Worktree>("worktree.create", {
        workspaceId,
        repoPath: path,
        threadId: next.id,
        baseRef: info.headSha,
      })
      stores.worktree.set((prev) => upsertEntity(prev, checkout))
      stores.thread.set((prev) =>
        upsertEntity(prev, {
          ...next,
          repoPath: checkout.path,
          worktreeId: checkout.id,
        }),
      )
      setOpen(false)
      navigate({ kind: "channel", channelId, threadId: next.id })
    } catch (cause) {
      toast.show({ title: String(cause), tone: "fail" })
    } finally {
      setCreating(false)
    }
  }
  return (
    <>
      <span ref={triggerRef} className="app-no-drag inline-flex shrink-0">
        <Button
          variant="ghost"
          size="sm"
          aria-label={label}
          aria-expanded={open}
          aria-haspopup="dialog"
          onClick={() => setOpen(!open)}
        >
          <GitBranch size={13} />
          <span className="max-w-28 truncate font-mono text-xs">
            {tree?.branch ?? local}
          </span>
        </Button>
      </span>
      {open &&
        createPortal(
          <div
            ref={layerRef}
            role="dialog"
            aria-label={label}
            tabIndex={-1}
            className="fixed z-50 w-80 max-w-[95vw] space-y-2 overflow-auto rounded-xl bg-surface p-3 text-xs text-ink-secondary shadow-[var(--shadow-popover)] outline-none"
          >
            <p className="break-all font-mono">{path}</p>
            {!tree && <p>{zh ? "共享工作目录" : "Shared checkout"}</p>}
            {tree && (
              <p className="break-all">
                {zh ? "记录分支" : "Recorded branch"} ·{" "}
                <code>{tree.branch}</code>
              </p>
            )}
            {inspection.status === "failed" ? (
              <p role="alert">{String(inspection.error)}</p>
            ) : !info ? (
              t.loading
            ) : !info.isGit ? (
              <p>{zh ? "写入将自动串行加锁" : "Writes run one at a time"}</p>
            ) : (
              <>
                <p className="break-all">
                  HEAD ·{" "}
                  <code>
                    {info.branch ?? (zh ? "分离头指针" : "Detached")}{" "}
                    {info.headSha.slice(0, 8)}
                  </code>
                </p>
                {drift && (
                  <p className="text-status-warn-fg">
                    {zh ? "分支已变更" : "Branch changed"}
                  </p>
                )}
                <p title={info.baseRef}>
                  {zh ? "基准引用" : "Base Ref"} ·{" "}
                  <code>{info.baseRef.slice(0, 12)}</code> ·{" "}
                  {zh ? "领先" : "Ahead"} {info.ahead} ·{" "}
                  {zh ? "落后" : "Behind"} {info.behind}
                </p>
                <p>
                  {zh ? "已修改" : "Modified"} {info.dirtyCount} ·{" "}
                  {zh ? "未跟踪" : "Untracked"} {info.untrackedCount}
                </p>
              </>
            )}
            {(info?.locked || info?.activeWriterThreadId) && (
              <p className="break-all text-status-warn-fg">
                {zh ? "写锁占用" : "Write lock active"} ·{" "}
                {info.activeWriterThreadId}
              </p>
            )}
            <div className="flex flex-wrap gap-1 border-t border-hairline pt-2">
              {info?.branch && (
                <Button
                  variant="ghost"
                  size="sm"
                  onClick={() => void copy(info.branch ?? "")}
                >
                  {zh ? "复制分支" : "Copy branch"}
                </Button>
              )}
              <Button variant="ghost" size="sm" onClick={() => void copy(path)}>
                {zh ? "复制路径" : "Copy path"}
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
                loading={creating}
                disabled={!info?.headSha}
                onClick={() => void isolate()}
              >
                {zh ? "从此处新建独立线程" : "New isolated thread from here"}
              </Button>
              {tree && (
                <Button
                  size="sm"
                  variant="destructive"
                  onClick={() => {
                    close()
                    setReview(true)
                  }}
                >
                  {zh ? "移除工作树…" : "Remove worktree…"}
                </Button>
              )}
            </div>
          </div>,
          document.body,
        )}
      {review && tree && (
        <WorktreeRemovalDialog
          trees={[tree]}
          onClose={() => setReview(false)}
        />
      )}
    </>
  )
}
