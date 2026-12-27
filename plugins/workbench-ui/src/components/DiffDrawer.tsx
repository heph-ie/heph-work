import { Button, Dialog, StatusBadge } from "@heph/ui"
import {
  ChevronDown,
  ChevronRight,
  ChevronsDownUp,
  ChevronsUpDown,
  Columns2,
  Copy,
  FileCode2,
  FolderTree,
  GitBranch,
  RefreshCw,
  Rows3,
  Undo2,
  WrapText,
} from "lucide-react"
import { lazy, Suspense, useEffect, useMemo, useRef, useState } from "react"
import { useApp } from "../app-context.js"
import { dispatchOpenWorkspaceFile } from "../lib/ui-events.js"
import { SegmentedControl } from "../primitives/SegmentedControl.js"
import type { WorktreeGitStatus } from "../rpc-client.js"
import { ChangedFilesTree } from "./ChangedFilesTree.js"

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

function parseGitDiffHeaderPath(line: string): string | null {
  if (!line.startsWith("diff --git ")) {
    return null
  }
  const rest = line.slice("diff --git ".length)
  const quotedPair =
    /^(?:"a\/((?:\\.|[^"\\])*)"|a\/(.+?)) "b\/((?:\\.|[^"\\])*)"$/.exec(rest)
  if (quotedPair) {
    return unescapeGitQuotedPath(quotedPair[3])
  }
  const unquotedPair = /^(?:"a\/(?:\\.|[^"\\])*"|a\/(.+?)) b\/(.+)$/.exec(rest)
  if (unquotedPair) {
    return unquotedPair[2]
  }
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

export function parseDiffFiles(diff: string): ParsedDiffFile[] {
  if (diff.trim() === "") {
    return []
  }
  const rawLines = diff.split("\n")
  const files: ParsedDiffFile[] = []
  let current: ParsedDiffFile | null = null
  let inHunk = false

  for (const line of rawLines) {
    const headerPath = parseGitDiffHeaderPath(line)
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
  const files = parseDiffFiles(diff)
  const paths = new Set(files.map((file) => file.path))
  // The scratch index used by worktree.diff omits oversized files.
  for (const path of status?.untracked ?? []) {
    if (!paths.has(path)) files.push({ path, lines: [], added: 0, removed: 0 })
  }
  for (const change of [
    ...(status?.unstaged ?? []),
    ...(status?.staged ?? []),
  ]) {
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

const RichDiff = lazy(() => import("./RichDiff.js"))

interface DrawerProps {
  worktreePath: string
  title: string
  threadId?: string
  workspaceId?: string
  channelId?: string
  embedded?: boolean
  onClose: () => void
}

export function DiffDrawer(props: DrawerProps) {
  return <Review key={props.worktreePath} {...props} />
}

function Review({
  worktreePath,
  title,
  threadId,
  workspaceId,
  channelId,
  embedded = false,
  onClose,
}: DrawerProps) {
  const { client, t, toast, openBottomTerminal } = useApp()
  const g = t.gitDelivery
  const [status, setStatus] = useState<WorktreeGitStatus | null>(null)
  const [busy, setBusy] = useState(true)
  const [discard, setDiscard] = useState<string | null>(null)
  const [diffStyle, setStyle] = useState<"split" | "unified">(() =>
    localStorage.getItem("heph.diffStyle") === "split" ? "split" : "unified",
  )
  const [wrap, setWrap] = useState(
    () => localStorage.getItem("heph.diffWrap") === "true",
  )
  const [tree, setTree] = useState(false)
  const cards = useRef(new Map<string, HTMLDivElement>())
  const [theme, setTheme] = useState(
    () => document.documentElement.dataset.theme,
  )
  useEffect(() => {
    const root = document.documentElement
    const observer = new MutationObserver(() => setTheme(root.dataset.theme))
    observer.observe(root, {
      attributes: true,
      attributeFilter: ["data-theme"],
    })
    return () => observer.disconnect()
  }, [])
  const [files, setFiles] = useState<ParsedDiffFile[]>([])
  const [error, setError] = useState<string | null>(null)
  const [refreshTick, setRefreshTick] = useState(0)
  const [expandedKeys, setExpandedKeys] = useState<Set<string>>(() => new Set())
  const knownKeysRef = useRef<Set<string>>(new Set())

  useEffect(() => {
    void refreshTick
    let cancelled = false
    setBusy(true)
    setError(null)
    void Promise.all([
      client.worktreeGitStatus?.(worktreePath).catch(() => null) ?? null,
      client.call<string>("worktree.diff", { worktreePath }),
    ])
      .then(([status, diff]) => {
        if (!cancelled) {
          const parsed = reviewFiles(diff, status)
          setStatus(status)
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
  }, [client, refreshTick, worktreePath])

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

  async function discardFile(path: string) {
    if (busy) return
    setDiscard(null)
    setBusy(true)
    try {
      await client.worktreeDiscard(worktreePath, [path])
      toast.show({ title: g.discard, tone: "done" })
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
  const content = (
    <>
      <div className="flex flex-wrap items-center gap-2 border-b border-hairline px-3 py-1.5 text-xs">
        {status?.branch && (
          <span
            className="flex min-w-0 flex-1 items-center gap-1 font-mono"
            title={status.branch}
          >
            <GitBranch size={14} className="shrink-0" />
            <span className="truncate">{status.branch}</span>
          </span>
        )}
        <span>{t.filesChanged(files.length)}</span>
        <span className="font-mono text-diff-add-fg">+{totalAdded}</span>
        <span className="font-mono text-diff-del-fg">-{totalRemoved}</span>
        <div className="ml-auto flex items-center gap-0.5">
          {(["unified", "split"] as const).map((style) => {
            const label = style === "split" ? g.splitView : g.unifiedView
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
                  localStorage.setItem("heph.diffStyle", style)
                }}
              >
                <Icon size={14} />
              </Button>
            )
          })}
          <Button
            size="icon-sm"
            variant={wrap ? "secondary" : "ghost"}
            title={g.wordWrap}
            aria-label={g.wordWrap}
            aria-pressed={wrap}
            data-testid="diff-wrap-toggle"
            onClick={() => {
              setWrap(!wrap)
              localStorage.setItem("heph.diffWrap", String(!wrap))
            }}
          >
            <WrapText size={14} />
          </Button>
          <Button
            size="icon-sm"
            variant="ghost"
            disabled={!files.length}
            title={allExpanded ? g.collapseAll : g.expandAll}
            aria-label={allExpanded ? g.collapseAll : g.expandAll}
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
            title={g.fileTree}
            aria-label={g.fileTree}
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
      <div className="flex-1 overflow-auto p-3.5 font-mono text-[12px] leading-[1.6]">
        {error !== null ? (
          <div className="flex items-center gap-2 text-status-fail-fg">
            <StatusBadge kind="failed" label={t.failed} />
            <span className="break-all">{error}</span>
          </div>
        ) : files.length === 0 ? (
          <div className="text-ink-muted">
            {busy ? "…" : status ? g.cleanWorkingTree : t.noChanges}
          </div>
        ) : (
          <div className="flex flex-col gap-2.5">
            {files.map((file, fileIdx) => {
              const cardKey = fileKeys[fileIdx] ?? `${fileIdx}:${file.path}`
              const isOpen = expandedKeys.has(cardKey)
              return (
                <div
                  className="overflow-hidden rounded-[8px] shadow-[inset_0_0_0_0.5px_var(--border-hairline)]"
                  key={cardKey}
                  ref={(node) => {
                    if (node) cards.current.set(cardKey, node)
                    else cards.current.delete(cardKey)
                  }}
                >
                  <div className="flex items-center gap-1 bg-tray pr-1">
                    <button
                      title={file.path}
                      aria-expanded={isOpen}
                      className="flex min-w-0 flex-1 cursor-pointer items-center justify-between gap-2 bg-tray px-2.5 py-1.5 text-left text-[11.5px] transition-colors hover:bg-hover"
                      onClick={() => toggleFile(cardKey)}
                      type="button"
                    >
                      <span className="flex min-w-0 items-center gap-1.5">
                        <span aria-hidden className="shrink-0 text-ink-muted">
                          {isOpen ? (
                            <ChevronDown size={13} />
                          ) : (
                            <ChevronRight size={13} />
                          )}
                        </span>
                        <span className="truncate font-mono text-ink-primary">
                          {file.path}
                        </span>
                      </span>
                      {untracked.has(file.path) && (
                        <span
                          title={g.untracked}
                          className="rounded bg-diff-add px-1 text-diff-add-fg"
                        >
                          U
                        </span>
                      )}
                      <span className="flex shrink-0 items-center gap-1.5 rounded-full bg-surface px-2 font-mono tabular-nums">
                        <span className="text-diff-add-fg">+{file.added}</span>
                        <span className="text-diff-del-fg">
                          -{file.removed}
                        </span>
                      </span>
                    </button>
                    <Button
                      size="icon-sm"
                      variant="ghost"
                      title={g.openInFiles}
                      aria-label={`${g.openInFiles} ${file.path}`}
                      onClick={() => dispatchOpenWorkspaceFile(file.path)}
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
                      title={g.discard}
                      aria-label={`${g.discard} ${file.path}`}
                      disabled={
                        busy ||
                        !(untracked.has(file.path) || unstaged.has(file.path))
                      }
                      onClick={() => setDiscard(file.path)}
                    >
                      <Undo2 size={14} />
                    </Button>
                  </div>
                  {isOpen ? (
                    <div className="overflow-x-auto border-t border-hairline py-1">
                      <Suspense fallback="…">
                        <RichDiff
                          key={refreshTick}
                          file={file}
                          diffStyle={diffStyle}
                          wrap={wrap}
                          themeType={
                            theme === "dark" || theme === "light"
                              ? theme
                              : "system"
                          }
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
        title={g.discardConfirmTitle}
        description={g.discardConfirmBody}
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
              {g.discard}
            </Button>
          </>
        }
      >
        <div className="break-all font-mono">{discard}</div>
      </Dialog>
    </>
  )

  if (embedded) {
    return (
      <div
        className="flex min-h-0 flex-1 flex-col bg-surface"
        data-testid="diff-drawer"
      >
        {content}
      </div>
    )
  }

  return (
    <aside
      className="flex h-full w-[380px] shrink-0 flex-col overflow-hidden rounded-[var(--r-sheet)] bg-surface shadow-sheet"
      data-testid="diff-drawer"
    >
      <div className="flex h-[46px] shrink-0 items-center justify-between border-b border-hairline px-3">
        {threadId ? (
          <SegmentedControl
            ariaLabel="Inspector"
            onChange={(next) => {
              if (next === "terminal") {
                openBottomTerminal({
                  threadId,
                  cwd: worktreePath,
                  title,
                  workspaceId,
                  channelId,
                })
              }
            }}
            options={[
              { value: "diff", label: t.diff },
              { value: "terminal", label: t.terminal },
            ]}
            value="diff"
          />
        ) : (
          <div className="truncate text-[13px] font-semibold text-ink-primary">
            {t.diff}
          </div>
        )}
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
