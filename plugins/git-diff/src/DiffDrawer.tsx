import type { HephClientContext } from "@heph/plugin-sdk/client"
import { Button, Dialog, StatusBadge } from "@heph/ui"
import {
  ChevronDown,
  ChevronRight,
  ChevronsDownUp,
  ChevronsUpDown,
  Columns2,
  Copy,
  Eraser,
  FileCode2,
  FolderTree,
  GitBranch,
  MessageSquarePlus,
  RefreshCw,
  Rows3,
  Undo2,
  WrapText,
} from "lucide-react"
import {
  type FocusEvent,
  lazy,
  Suspense,
  useEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
} from "react"
import {
  annotationsFor,
  formatReviewBatch,
  rangeLabel,
} from "./annotations-store.js"
import { ChangedFilesTree } from "./ChangedFilesTree.js"
import type { DiscardReview } from "./git-actions.js"

const labels = {
  en: {
    cleanWorkingTree: "Working tree is clean",
    discard: "Discard changes",
    discardConfirmTitle: "Discard changes?",
    discardConfirmBody:
      "This permanently removes unstaged changes and untracked files in the selection.",
    staleDiscard:
      "The file changed. Review the refreshed diff before discarding.",
    openInFiles: "Open in Files",
    untracked: "Untracked",
    splitView: "Split view",
    unifiedView: "Unified view",
    wordWrap: "Word wrap",
    collapseAll: "Collapse all",
    expandAll: "Expand all",
    fileTree: "Changed files tree",
    diffUnavailable: "Diff unavailable",
    commentPlaceholder: "What should the agent change?",
    save: "Save comment",
    edit: "Edit",
    resolve: "Resolve",
    reopen: "Reopen",
    remove: "Delete",
    sent: "Sent",
    resolved: "Resolved",
    resolution: "Resolution",
    send: "Send",
    insert: "Insert batch into composer",
    clearResolved: "Clear resolved",
    clearAll: "Clear all comments",
    review: "Diff review",
    unresolved: "Unresolved comments",
    inserted: "Inserted into composer",
    copied: "Copied",
    failed: "Failed",
    filesChanged: (n: number) => `${n} file${n === 1 ? "" : "s"}`,
    refresh: "Refresh",
    copyPath: "Copy path",
    noChanges: "No uncommitted changes",
    close: "Close",
    cancel: "Cancel",
    diff: "Diff",
  },
  "zh-CN": {
    cleanWorkingTree: "工作区无未提交更改",
    discard: "放弃更改",
    discardConfirmTitle: "放弃更改？",
    discardConfirmBody: "所选文件中未暂存的更改和未跟踪的文件将被永久删除。",
    staleDiscard: "文件已变化，请重新审阅刷新后的差异，再决定是否放弃更改。",
    openInFiles: "在文件中打开",
    untracked: "未跟踪",
    splitView: "并排视图",
    unifiedView: "统一视图",
    wordWrap: "自动换行",
    collapseAll: "全部折叠",
    expandAll: "全部展开",
    fileTree: "变更文件树",
    diffUnavailable: "暂无差异预览",
    commentPlaceholder: "希望 Agent 如何修改？",
    save: "保存评论",
    edit: "编辑",
    resolve: "解决",
    reopen: "重新打开",
    remove: "删除",
    sent: "已发送",
    resolved: "已解决",
    resolution: "解决说明",
    send: "发送",
    insert: "插入批量评论到输入框",
    clearResolved: "清除已解决评论",
    clearAll: "清除所有评论",
    review: "差异审阅",
    unresolved: "未解决评论",
    inserted: "已插入输入框",
    copied: "已复制",
    failed: "已失败",
    filesChanged: (n: number) => `${n} 个文件`,
    refresh: "刷新",
    copyPath: "复制路径",
    noChanges: "工作区暂无未提交改动",
    close: "关闭",
    cancel: "取消",
    diff: "Diff",
  },
}
export type DiffLabels = typeof labels.en

interface GitChange {
  path: string
  added: number
  deleted: number
}
interface WorktreeGitStatus {
  branch: string
  staged: GitChange[]
  unstaged: GitChange[]
  untracked: string[]
}
export interface ParsedDiffFile {
  path: string
  lines: string[]
  added: number
  removed: number
}

function unescapeGitQuotedPath(raw: string): string {
  // Git C-quotes non-ASCII filenames as octal UTF-8 bytes.
  const escapes: Record<string, string> = {
    a: "\u0007",
    b: "\b",
    f: "\f",
    n: "\n",
    r: "\r",
    t: "\t",
    v: "\v",
  }
  return raw.replace(/(?:\\[0-7]{3})+|\\(.)/g, (part, escaped) => {
    if (escaped) return escapes[escaped] ?? escaped
    const octets = part.slice(1).split("\\")
    return new TextDecoder().decode(
      Uint8Array.from(octets, (byte) => Number.parseInt(byte, 8)),
    )
  })
}

function parseGitDiffHeaderPath(
  line: string,
  paths: ReadonlySet<string>,
): string | null {
  if (!line.startsWith("diff --git ")) {
    return null
  }
  const rest = line.slice("diff --git ".length)
  const quotedPair =
    /^(?:"a\/((?:\\.|[^"\\])*)"|a\/(.+?)) "b\/((?:\\.|[^"\\])*)"$/.exec(rest)
  if (quotedPair) {
    return unescapeGitQuotedPath(quotedPair[3])
  }
  if (rest.startsWith("a/")) {
    const midpoint = (rest.length - 5) / 2
    const source = rest.slice(2, 2 + midpoint)
    if (source && rest === `a/${source} b/${source}`) return source
    let fallback: string | undefined
    for (
      let i = rest.indexOf(" b/");
      i !== -1;
      i = rest.indexOf(" b/", i + 3)
    ) {
      const path = rest.slice(i + 3)
      if (!path) continue
      // Scan longest destination first in case a suffix is also tracked.
      if (paths.has(path)) return path
      fallback ??= path
    }
    return fallback ?? null
  }
  const quotedSource = /^"a\/(?:\\.|[^"\\])*" b\/(.+)$/.exec(rest)
  if (quotedSource) return quotedSource[1]
  return null
}

function cardKeysForFiles(files: readonly ParsedDiffFile[]): string[] {
  const counts = new Map<string, number>()
  return files.map((file) => {
    const count = counts.get(file.path) ?? 0
    counts.set(file.path, count + 1)
    return count === 0 ? file.path : `${file.path}#${count}`
  })
}

export function parseDiffFiles(
  diff: string,
  paths: ReadonlySet<string> = new Set(),
): ParsedDiffFile[] {
  if (diff.trim() === "") {
    return []
  }
  const rawLines = diff.split("\n")
  const files: ParsedDiffFile[] = []
  let current: ParsedDiffFile | null = null
  let inHunk = false

  for (const line of rawLines) {
    const headerPath = parseGitDiffHeaderPath(line, paths)
    if (headerPath !== null) {
      inHunk = false
      current = {
        path: headerPath,
        lines: [line],
        added: 0,
        removed: 0,
      }
      files.push(current)
      continue
    }
    if (!current) {
      current = {
        path: "diff",
        lines: [],
        added: 0,
        removed: 0,
      }
      files.push(current)
    }
    if (line.startsWith("@@")) {
      inHunk = true
    }
    current.lines.push(line)
    if (line.startsWith("+") && (inHunk || !line.startsWith("+++"))) {
      current.added += 1
    } else if (line.startsWith("-") && (inHunk || !line.startsWith("---"))) {
      current.removed += 1
    }
  }

  return files
}

function reviewFiles(diff: string, status: WorktreeGitStatus | null) {
  const changes = [...(status?.unstaged ?? []), ...(status?.staged ?? [])]
  const files = parseDiffFiles(
    diff,
    new Set([
      ...(status?.untracked ?? []),
      ...changes.map((change) => change.path),
    ]),
  )
  const paths = new Set(files.map((file) => file.path))
  // The scratch index used by worktree.diff omits oversized files.
  for (const path of status?.untracked ?? []) {
    if (!paths.has(path)) files.push({ path, lines: [], added: 0, removed: 0 })
  }
  for (const change of changes) {
    if (!paths.has(change.path)) {
      files.push({
        path: change.path,
        lines: [],
        added: change.added,
        removed: change.deleted,
      })
      paths.add(change.path)
    }
  }
  return files
}

function readPreference(key: string) {
  try {
    return localStorage.getItem(key)
  } catch {
    return null
  }
}
function savePreference(key: string, value: string) {
  try {
    localStorage.setItem(key, value)
  } catch {
    // Layout remains usable with in-memory preferences.
  }
}

const RichDiff = lazy(() => import("./RichDiff.js"))

interface DrawerProps {
  worktreePath: string
  ctx: HephClientContext
  embedded?: boolean
  onClose?: () => void
}

export function DiffDrawer(props: DrawerProps) {
  return <Review key={props.worktreePath} {...props} />
}

function Review({ ctx, worktreePath, embedded = false, onClose }: DrawerProps) {
  const { rpc: client, workbench, toast } = ctx
  const { locale, appearance, activeWorkspaceId, activeThreadId } =
    useSyncExternalStore(workbench.subscribe, workbench.getSnapshot)
  const [theme, setTheme] = useState(
    () => document.documentElement.dataset.theme,
  )
  useEffect(() => {
    const root = document.documentElement
    const observer = new MutationObserver(() => setTheme(root.dataset.theme))
    observer.observe(root, { attributeFilter: ["data-theme"] })
    return () => observer.disconnect()
  }, [])
  const t = labels[locale]
  const [status, setStatus] = useState<WorktreeGitStatus | null>(null)
  const [busy, setBusy] = useState(true)
  const [discard, setDiscard] = useState<DiscardReview | null>(null)
  const [reviews, setReviews] = useState(new Map<string, DiscardReview>())
  const [diffStyle, setStyle] = useState<"split" | "unified">(() =>
    readPreference("heph.diffStyle") === "split" ? "split" : "unified",
  )
  const [wrap, setWrap] = useState(
    () => readPreference("heph.diffWrap") === "true",
  )
  const [tree, setTree] = useState(false)
  const cards = useRef(new Map<string, HTMLDivElement>())
  const [files, setFiles] = useState<ParsedDiffFile[]>([])
  const [error, setError] = useState<string | null>(null)
  const [refreshTick, setRefreshTick] = useState(0)
  const [expandedKeys, setExpandedKeys] = useState<Set<string>>(() => new Set())
  const store = annotationsFor(worktreePath, client)
  const syncError = useSyncExternalStore(store.subscribe, store.getError)
  useEffect(() => {
    const refresh = () => void store.refresh()
    window.addEventListener("focus", refresh)
    return () => window.removeEventListener("focus", refresh)
  }, [store])

  const knownKeysRef = useRef<Set<string>>(new Set())

  useEffect(() => {
    void refreshTick
    void store.refresh()
    let cancelled = false
    setBusy(true)
    setError(null)
    void Promise.all([
      client
        .call<WorktreeGitStatus>("worktree.status", { worktreePath })
        .catch(() => null),
      client.call<{ diff: string; discardReviews?: DiscardReview[] }>(
        "worktree.diff",
        { worktreePath },
      ),
    ])
      .then(([status, { diff, discardReviews }]) => {
        if (!cancelled) {
          const parsed = reviewFiles(diff, status)
          setStatus(status)
          setReviews(
            new Map((discardReviews ?? []).map((file) => [file.path, file])),
          )
          setFiles(parsed)
          const nextKeys = cardKeysForFiles(parsed)
          const defaultExpand = parsed.length <= 8
          const known = knownKeysRef.current
          setExpandedKeys((prev) => {
            const next = new Set<string>()
            for (const key of nextKeys) {
              if (known.has(key)) {
                if (prev.has(key)) {
                  next.add(key)
                }
              } else if (defaultExpand) {
                next.add(key)
              }
            }
            return next
          })
          knownKeysRef.current = new Set(nextKeys)
        }
      })
      .catch((cause: unknown) => {
        if (!cancelled) {
          setError(cause instanceof Error ? cause.message : String(cause))
        }
      })
      .finally(() => {
        if (!cancelled) setBusy(false)
      })
    return () => {
      cancelled = true
    }
  }, [client, refreshTick, store, worktreePath])

  const untracked = useMemo(() => new Set(status?.untracked), [status])
  const unstaged = useMemo(
    () => new Set(status?.unstaged?.map((change) => change.path)),
    [status],
  )
  const fileKeys = useMemo(() => cardKeysForFiles(files), [files])
  const totalAdded = useMemo(
    () => files.reduce((sum, file) => sum + file.added, 0),
    [files],
  )
  const totalRemoved = useMemo(
    () => files.reduce((sum, file) => sum + file.removed, 0),
    [files],
  )

  function toggleFile(cardKey: string) {
    setExpandedKeys((prev) => {
      const next = new Set(prev)
      if (next.has(cardKey)) {
        next.delete(cardKey)
      } else {
        next.add(cardKey)
      }
      return next
    })
  }

  async function discardFile(file: DiscardReview) {
    if (busy) return
    setDiscard(null)
    setBusy(true)
    try {
      const result = await client.call<{ ok: boolean; code?: string }>(
        "worktree.discard",
        { worktreePath, files: [file] },
      )
      if (!result.ok)
        throw new Error(
          result.code === "STALE_REVIEW" ? t.staleDiscard : t.failed,
        )
      toast.show({ title: t.discard, tone: "done" })
    } catch (error) {
      toast.show({ title: t.failed, description: String(error), tone: "fail" })
    } finally {
      setRefreshTick((value) => value + 1)
    }
  }

  async function copyPath(path: string) {
    try {
      await navigator.clipboard.writeText(path)
      toast.show({ title: t.copied, tone: "done" })
    } catch (error) {
      toast.show({ title: t.failed, description: String(error), tone: "fail" })
    }
  }

  const allExpanded = fileKeys.every((key) => expandedKeys.has(key))

  const notes = useSyncExternalStore(store.subscribe, store.getSnapshot)
  const batch = notes.filter((a) => a.status !== "resolved")
  const hasResolved = batch.length < notes.length
  const clearLabel = hasResolved ? t.clearResolved : t.clearAll
  const [sending, setSending] = useState(false)
  async function deliver(submit: boolean) {
    const text = formatReviewBatch(batch)
    if (!text || sending) return
    setSending(true)
    try {
      const action = "composer.attachContext"
      const available =
        ctx.actions.hasAction?.(action) ?? ctx.hasAction?.(action)
      const target =
        activeWorkspaceId && activeThreadId
          ? { workspaceId: activeWorkspaceId, threadId: activeThreadId }
          : undefined
      const result =
        available === false
          ? undefined
          : await ctx.actions.invoke<{
              attached: boolean
              submitted?: boolean
            }>(action, {
              target,
              title: t.review,
              kind: "generic",
              text,
              submit,
            })
      if (result === undefined) {
        if (
          (ctx.actions.hasAction?.("composer.insertText") ??
            ctx.hasAction?.("composer.insertText")) === false
        )
          throw new Error(t.insert)
        await ctx.actions.invoke("composer.insertText", { text })
        toast.show({ title: t.inserted, tone: "done" })
        return
      }
      if (!result.attached || (submit && result.submitted !== true))
        throw new Error(t.review)
      if (submit)
        store.markSent(
          batch.map((a) => a.id),
          batch,
        )
    } catch (error) {
      toast.show({ title: t.failed, description: String(error), tone: "fail" })
    } finally {
      setSending(false)
    }
  }
  const content = (
    <>
      <div className="hgd-toolbar">
        {status?.branch && (
          <span className="hgd-branch" title={status.branch}>
            <GitBranch size={14} className="hgd-fixed" />
            <span className="hgd-truncate">{status.branch}</span>
          </span>
        )}
        <span>{t.filesChanged(files.length)}</span>
        <span className="hgd-added">+{totalAdded}</span>
        <span className="hgd-removed">-{totalRemoved}</span>

        {notes.length > 0 && (
          <div className="hgd-note-row">
            {batch.length > 0 && (
              <>
                <Button
                  size="sm"
                  disabled={sending}
                  onClick={() => void deliver(true)}
                >
                  {t.send} {batch.length}
                </Button>
                <Button
                  size="icon-sm"
                  variant="ghost"
                  title={t.insert}
                  aria-label={t.insert}
                  disabled={sending}
                  onClick={() => void deliver(false)}
                >
                  <MessageSquarePlus size={15} />
                </Button>
              </>
            )}
            <Button
              size="icon-sm"
              variant="ghost"
              title={clearLabel}
              aria-label={clearLabel}
              disabled={sending}
              onClick={hasResolved ? store.clearResolved : store.clearAll}
            >
              <Eraser size={15} />
            </Button>
          </div>
        )}
        <div className="hgd-actions">
          {(["unified", "split"] as const).map((style) => {
            const label = style === "split" ? t.splitView : t.unifiedView
            const Icon = style === "split" ? Columns2 : Rows3
            return (
              <Button
                key={style}
                size="icon-sm"
                variant={style === diffStyle ? "secondary" : "ghost"}
                title={label}
                aria-label={label}
                aria-pressed={style === diffStyle}
                data-testid={`diff-layout-${style}`}
                onClick={() => {
                  setStyle(style)
                  savePreference("heph.diffStyle", style)
                }}
              >
                <Icon size={14} />
              </Button>
            )
          })}
          <Button
            size="icon-sm"
            variant={wrap ? "secondary" : "ghost"}
            title={t.wordWrap}
            aria-label={t.wordWrap}
            aria-pressed={wrap}
            data-testid="diff-wrap-toggle"
            onClick={() => {
              setWrap(!wrap)
              savePreference("heph.diffWrap", String(!wrap))
            }}
          >
            <WrapText size={14} />
          </Button>
          <Button
            size="icon-sm"
            variant="ghost"
            disabled={!files.length}
            title={allExpanded ? t.collapseAll : t.expandAll}
            aria-label={allExpanded ? t.collapseAll : t.expandAll}
            onClick={() =>
              setExpandedKeys(new Set(allExpanded ? [] : fileKeys))
            }
          >
            {allExpanded ? (
              <ChevronsDownUp size={14} />
            ) : (
              <ChevronsUpDown size={14} />
            )}
          </Button>
          <Button
            size="icon-sm"
            variant={tree ? "secondary" : "ghost"}
            title={t.fileTree}
            aria-label={t.fileTree}
            aria-pressed={tree}
            data-testid="diff-file-tree-toggle"
            onClick={() => setTree(!tree)}
          >
            <FolderTree size={14} />
          </Button>
          <Button
            size="icon-sm"
            variant="ghost"
            aria-label={t.refresh}
            title={t.refresh}
            data-testid="diff-refresh"
            disabled={busy}
            onClick={() => setRefreshTick((tick) => tick + 1)}
          >
            <RefreshCw size={14} />
          </Button>
        </div>
      </div>
      {tree && (
        <ChangedFilesTree
          label={t.fileTree}
          files={files}
          untracked={untracked}
          onJump={(index) => {
            const key = fileKeys[index]
            if (!key) return
            setExpandedKeys((prev) => new Set(prev).add(key))
            requestAnimationFrame(() =>
              cards.current.get(key)?.scrollIntoView?.({ block: "start" }),
            )
          }}
        />
      )}
      <div className="hgd-body">
        {syncError && (
          <div role="alert" className="hgd-error">
            <StatusBadge kind="failed" label={t.review} />
            <span className="hgd-break">{syncError}</span>
          </div>
        )}
        {/* Keep resolutions visible even if the agent removed the hunk. */}
        {notes.map((note) =>
          note.status === "resolved" && note.resolutionNote ? (
            <div className="hgd-resolution" key={note.id}>
              <span>{t.resolution}</span>
              <code>
                {note.filePath} {rangeLabel(note)}
              </code>
              <span>{note.resolutionNote}</span>
            </div>
          ) : null,
        )}
        {error !== null ? (
          <div className="hgd-error">
            <StatusBadge kind="failed" label={t.failed} />
            <span className="hgd-break">{error}</span>
          </div>
        ) : files.length === 0 ? (
          <div className="hgd-muted">
            {busy ? "…" : status ? t.cleanWorkingTree : t.noChanges}
          </div>
        ) : (
          <div className="hgd-cards">
            {files.map((file, fileIdx) => {
              const fileNotes = notes.filter((a) => a.filePath === file.path)
              const count = fileNotes.filter(
                (a) => a.status !== "resolved",
              ).length
              const cardKey = fileKeys[fileIdx] ?? `${fileIdx}:${file.path}`
              const isOpen = expandedKeys.has(cardKey)
              const review = reviews.get(file.path)
              return (
                <div
                  className="hgd-card"
                  key={cardKey}
                  ref={(node) => {
                    if (node) cards.current.set(cardKey, node)
                    else cards.current.delete(cardKey)
                  }}
                >
                  <div className="hgd-header">
                    <button
                      title={file.path}
                      aria-expanded={isOpen}
                      className="hgd-toggle"
                      onClick={() => toggleFile(cardKey)}
                      type="button"
                    >
                      <span className="hgd-path">
                        <span aria-hidden className="hgd-fixed-muted">
                          {isOpen ? (
                            <ChevronDown size={13} />
                          ) : (
                            <ChevronRight size={13} />
                          )}
                        </span>
                        <span className="hgd-truncate">{file.path}</span>
                      </span>
                      {count > 0 && (
                        <span className="hgd-pill" title={t.unresolved}>
                          {count}
                        </span>
                      )}
                      {untracked.has(file.path) && (
                        <span title={t.untracked} className="hgd-untracked">
                          U
                        </span>
                      )}
                      <span className="hgd-counts">
                        <span className="hgd-added">+{file.added}</span>
                        <span className="hgd-removed">-{file.removed}</span>
                      </span>
                    </button>
                    <Button
                      size="icon-sm"
                      variant="ghost"
                      title={t.openInFiles}
                      aria-label={`${t.openInFiles} ${file.path}`}
                      onClick={() =>
                        void ctx.actions.invoke("workspace.openFile", {
                          path: file.path,
                        })
                      }
                    >
                      <FileCode2 size={14} />
                    </Button>
                    <Button
                      size="icon-sm"
                      variant="ghost"
                      title={t.copyPath}
                      aria-label={`${t.copyPath} ${file.path}`}
                      onClick={() => void copyPath(file.path)}
                    >
                      <Copy size={14} />
                    </Button>
                    <Button
                      size="icon-sm"
                      variant="ghost"
                      title={t.discard}
                      aria-label={`${t.discard} ${file.path}`}
                      disabled={
                        busy ||
                        !review ||
                        !(untracked.has(file.path) || unstaged.has(file.path))
                      }
                      onClick={() => review && setDiscard(review)}
                    >
                      <Undo2 size={14} />
                    </Button>
                  </div>
                  {isOpen ? (
                    <div className="hgd-patch">
                      <Suspense fallback="…">
                        <RichDiff
                          key={refreshTick}
                          file={file}
                          diffStyle={diffStyle}
                          wrap={wrap}
                          themeType={
                            theme === "dark" || theme === "light"
                              ? theme
                              : appearance
                          }
                          labels={t}
                          store={store}
                          notes={fileNotes}
                        />
                      </Suspense>
                    </div>
                  ) : null}
                </div>
              )
            })}
          </div>
        )}
      </div>
      <Dialog
        open={discard !== null}
        onClose={() => setDiscard(null)}
        title={t.discardConfirmTitle}
        description={t.discardConfirmBody}
        closeLabel={t.close}
        size="sm"
        footer={
          <>
            <Button variant="ghost" onClick={() => setDiscard(null)}>
              {t.cancel}
            </Button>
            <Button
              disabled={busy}
              onClick={() => discard && void discardFile(discard)}
            >
              {t.discard}
            </Button>
          </>
        }
      >
        <div className="hgd-discard">{discard?.path}</div>
      </Dialog>
    </>
  )

  function refreshOnEntry(event: FocusEvent<HTMLElement>) {
    if (!event.currentTarget.contains(event.relatedTarget)) void store.refresh()
  }

  if (embedded) {
    return (
      <section
        aria-label={t.review}
        className="hgd-embedded"
        onFocus={refreshOnEntry}
        data-testid="diff-drawer"
      >
        {content}
      </section>
    )
  }

  return (
    <aside
      className="hgd-sheet"
      onFocus={refreshOnEntry}
      data-testid="diff-drawer"
    >
      <div className="hgd-titlebar">
        <div className="hgd-title">{t.diff}</div>
        <Button
          aria-label={t.close}
          data-testid="inspector-close"
          onClick={onClose}
          size="icon-sm"
          variant="ghost"
        >
          ✕
        </Button>
      </div>
      {content}
    </aside>
  )
}
