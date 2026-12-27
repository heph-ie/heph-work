import { Button, Dialog as Modal, StatusBadge } from "@heph/ui"
import { GitBranch, Minus, Plus, Undo2 } from "lucide-react"
import { useEffect, useMemo, useRef, useState } from "react"
import { useApp } from "../app-context.js"
import { useStore } from "../hooks.js"
import { isImeCompositionKey } from "../lib/ime.js"
import { dispatchInsertComposerQuote } from "../lib/ui-events.js"
import { SegmentedControl } from "../primitives/SegmentedControl.js"
import type { WorktreeGitStatus } from "../rpc-client.js"

export interface ParsedDiffFile {
  path: string
  lines: string[]
  added: number
  removed: number
}

function unescapeGitQuotedPath(raw: string): string {
  return raw.replace(/\\(["\\])/g, "$1")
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

function formatPathLabel(targetPath: string): string {
  const base = targetPath.split("/").pop() || targetPath
  return targetPath.includes("/worktrees/") ? `wt/${base}` : base
}

function focusComment(input: HTMLInputElement | null) {
  input?.focus()
}
function inlineCode(value: string) {
  const fence = "`".repeat(
    1 + Math.max(0, ...Array.from(value.matchAll(/`+/g), (m) => m[0].length)),
  )
  return fence + value + fence
}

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
  return <Delivery key={props.worktreePath} {...props} />
}

function Delivery({
  worktreePath,
  title,
  threadId,
  workspaceId,
  channelId,
  embedded = false,
  onClose,
}: DrawerProps) {
  const { client, t, toast, stores, openBottomTerminal } = useApp()
  const g = t.gitDelivery
  const worktrees = useStore(stores.worktree)
  const child =
    worktreePath.includes("/worktrees/") ||
    worktrees.some(
      (w) =>
        w.status === "active" &&
        w.path === worktreePath &&
        w.repoPath !== w.path,
    )
  const [status, setStatus] = useState<WorktreeGitStatus | null>(null)
  const [busy, setBusy] = useState(false)
  const [message, setMessage] = useState("")
  const [discard, setDiscard] = useState<string | null>(null)
  const [conflicts, setConflicts] = useState<string[]>([])
  const [comment, setComment] = useState<{ key: string; index: number } | null>(
    null,
  )
  const [draft, setDraft] = useState("")
  const [diff, setDiff] = useState<string | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [refreshTick, setRefreshTick] = useState(0)
  const [expandedKeys, setExpandedKeys] = useState<Set<string>>(() => new Set())
  const knownKeysRef = useRef<Set<string>>(new Set())

  useEffect(() => {
    void refreshTick
    let cancelled = false
    async function refreshStatus() {
      try {
        const result = await client.worktreeGitStatus(worktreePath)
        if (!cancelled) setStatus(result)
      } catch {
        if (!cancelled) setStatus(null)
      } finally {
        if (!cancelled) setBusy(false)
      }
    }
    void refreshStatus()
    setComment(null)
    setError(null)
    void client
      .call<string>("worktree.diff", { worktreePath })
      .then((result) => {
        if (!cancelled) {
          setDiff(result)
          const parsed = parseDiffFiles(result)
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
    return () => {
      cancelled = true
    }
  }, [client, refreshTick, worktreePath])

  const files = useMemo(
    () => (diff !== null ? parseDiffFiles(diff) : []),
    [diff],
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

  async function mutate(title: string, action: () => Promise<unknown>) {
    if (busy) return
    setBusy(true)
    setConflicts([])
    try {
      await action()
      toast.show({ title, tone: "done" })
    } catch (error) {
      toast.show({ title: t.failed, description: String(error), tone: "fail" })
    } finally {
      setRefreshTick((value) => value + 1)
    }
  }

  async function push() {
    const result = await client.worktreePush({
      worktreePath,
      setUpstream: !status?.upstream,
    })
    if (!result.ok) throw new Error(result.error || g.push)
  }

  const changed =
    status &&
    status.staged.length + status.unstaged.length + status.untracked.length > 0
  const canCommit = !!changed && !busy && !!message.trim()
  function commit(andPush: boolean) {
    if (!status || !canCommit) return
    void mutate(andPush ? g.pushed : g.committed, async () => {
      await client.worktreeCommit({
        worktreePath,
        message: message.trim(),
        stageAll: status.staged.length === 0,
      })
      setMessage("")
      if (andPush) await push()
    })
  }

  function merge() {
    void mutate(g.merged, async () => {
      const result = await client.worktreeMerge({ worktreePath })
      if (!result.ok) {
        setConflicts(result.conflicts ?? [])
        throw new Error(result.error || g.mergeConflict)
      }
    })
  }

  function group(kind: "staged" | "unstaged" | "untracked") {
    const rows = status?.[kind]
    if (!rows?.length) return null
    const staged = kind === "staged"
    const Icon = staged ? Minus : Plus
    const action = staged ? g.unstage : g.stage
    const paths = rows.map((row) => (typeof row === "string" ? row : row.path))
    function update(selected: string[]) {
      void mutate(action, () =>
        staged
          ? client.worktreeUnstage(worktreePath, selected)
          : client.worktreeStage(worktreePath, selected),
      )
    }
    return (
      <section className="mb-3">
        <div className="flex items-center justify-between font-sans">
          <h3 className="font-medium">
            {g[kind]} · {rows.length}
          </h3>
          <Button
            size="sm"
            variant="ghost"
            disabled={busy}
            onClick={() => update(paths)}
          >
            {staged ? g.unstageAll : g.stageAll}
          </Button>
        </div>
        {rows.map((row) => {
          const path = typeof row === "string" ? row : row.path
          return (
            <div key={path} className="flex items-center gap-1 hover:bg-hover">
              <span title={path} className="flex-1 truncate">
                {path}
              </span>
              {typeof row !== "string" && (
                <>
                  <span className="text-diff-add-fg">+{row.added}</span>
                  <span className="text-diff-del-fg">-{row.deleted}</span>
                </>
              )}
              {!staged && (
                <Button
                  disabled={busy}
                  size="icon-sm"
                  variant="ghost"
                  aria-label={`${g.discard} ${path}`}
                  onClick={() => setDiscard(path)}
                >
                  <Undo2 size={14} />
                </Button>
              )}
              <Button
                disabled={busy}
                size="icon-sm"
                variant="ghost"
                aria-label={`${action} ${path}`}
                onClick={() => update([path])}
              >
                <Icon size={14} />
              </Button>
            </div>
          )
        })}
      </section>
    )
  }

  const content = (
    <>
      <div className="flex items-center justify-between gap-2 border-b border-hairline px-3.5 py-2 text-[12px]">
        <span className="truncate font-medium text-ink-primary">{title}</span>
        <div className="flex shrink-0 items-center gap-2">
          <span className="font-mono text-[11px] text-ink-muted">
            {formatPathLabel(worktreePath)}
          </span>
          <Button
            aria-label={t.refresh}
            data-testid="diff-refresh"
            disabled={busy}
            onClick={() => {
              setBusy(true)
              setRefreshTick((tick) => tick + 1)
            }}
            size="sm"
            variant="ghost"
          >
            {t.refresh}
          </Button>
        </div>
      </div>
      {status && (
        <div className="flex items-center gap-2 border-b border-hairline px-3 py-1 font-mono text-xs">
          <GitBranch size={14} />
          <span className="truncate" title={status.branch}>
            {status.branch}
          </span>
          {status.upstream && (
            <span className="truncate text-ink-muted" title={status.upstream}>
              → {status.upstream}
            </span>
          )}
          <span className="ml-auto shrink-0" title={`${g.ahead} / ${g.behind}`}>
            ↑{status.ahead} ↓{status.behind}
          </span>
        </div>
      )}
      <div className="flex-1 overflow-auto p-3.5 font-mono text-[12px] leading-[1.6]">
        {group("staged")}
        {group("unstaged")}
        {group("untracked")}
        {error !== null ? (
          <div className="flex items-center gap-2 text-status-fail-fg">
            <StatusBadge kind="failed" label={t.failed} />
            <span className="break-all">{error}</span>
          </div>
        ) : diff === null ? (
          <div className="text-ink-muted">…</div>
        ) : files.length === 0 ? (
          changed ? null : (
            <div className="text-ink-muted">
              {status ? g.cleanWorkingTree : t.noChanges}
            </div>
          )
        ) : (
          <div className="flex flex-col gap-2.5">
            <div className="flex items-center justify-between gap-2 px-0.5 font-sans text-[11.5px] text-ink-secondary">
              <span>{t.filesChanged(files.length)}</span>
              <span className="flex items-center gap-2 font-mono tabular-nums">
                <span className="text-diff-add-fg">+{totalAdded}</span>
                <span className="text-diff-del-fg">-{totalRemoved}</span>
              </span>
            </div>
            {files.map((file, fileIdx) => {
              const cardKey = fileKeys[fileIdx] ?? `${fileIdx}:${file.path}`
              const isOpen = expandedKeys.has(cardKey)
              let inHunk = false
              let oldLine = 0,
                newLine = 0
              return (
                <div
                  className="overflow-hidden rounded-[8px] shadow-[inset_0_0_0_0.5px_var(--border-hairline)]"
                  key={cardKey}
                >
                  <button
                    aria-expanded={isOpen}
                    className="flex w-full cursor-pointer items-center justify-between gap-2 bg-tray px-2.5 py-1.5 text-left text-[11.5px] transition-colors hover:bg-hover"
                    onClick={() => toggleFile(cardKey)}
                    type="button"
                  >
                    <span className="flex min-w-0 items-center gap-1.5">
                      <span aria-hidden className="shrink-0 text-ink-muted">
                        {isOpen ? "▾" : "▸"}
                      </span>
                      <span className="truncate font-mono text-ink-primary">
                        {file.path}
                      </span>
                    </span>
                    <span className="flex shrink-0 items-center gap-1.5 font-mono tabular-nums">
                      <span className="text-diff-add-fg">+{file.added}</span>
                      <span className="text-diff-del-fg">-{file.removed}</span>
                    </span>
                  </button>
                  {isOpen ? (
                    <div className="overflow-x-auto border-t border-hairline py-1">
                      {file.lines.map((line, index) => {
                        const header = /^@@ -(\d+)(?:,\d+)? \+(\d+)/.exec(line)
                        if (header) {
                          inHunk = true
                          oldLine = Number(header[1])
                          newLine = Number(header[2])
                        }
                        const number = line.startsWith("-") ? oldLine : newLine
                        const commentable =
                          inHunk && (header || /^[ +-]/.test(line))
                        if (commentable && !header) {
                          if (!line.startsWith("-")) newLine++
                          if (!line.startsWith("+")) oldLine++
                        }
                        const reference = `${file.path}:${number}`
                        function insert() {
                          if (!draft.trim()) return
                          dispatchInsertComposerQuote(
                            `> ${inlineCode(reference)} (${inlineCode(line)})\n> ${draft.trim()}`,
                          )
                          setComment(null)
                        }
                        const added =
                          line.startsWith("+") &&
                          (inHunk || !line.startsWith("+++"))
                        const removed =
                          line.startsWith("-") &&
                          (inHunk || !line.startsWith("---"))
                        return (
                          <div
                            className={
                              added
                                ? "group min-w-max whitespace-pre bg-diff-add px-2.5 py-[1px] text-diff-add-fg"
                                : removed
                                  ? "group min-w-max whitespace-pre bg-diff-del px-2.5 py-[1px] text-diff-del-fg"
                                  : "group min-w-max whitespace-pre px-2.5 py-[1px] text-ink-secondary"
                            }
                            // biome-ignore lint/suspicious/noArrayIndexKey: un-keyed diff lines
                            key={index}
                          >
                            {commentable && (
                              <Button
                                size="icon-sm"
                                variant="ghost"
                                className="sticky left-0 opacity-0 group-hover:opacity-100 focus:opacity-100"
                                aria-label={`${g.commentOnLine} ${reference}`}
                                onClick={() => {
                                  setComment({ key: cardKey, index })
                                  setDraft("")
                                }}
                              >
                                <Plus size={12} />
                              </Button>
                            )}
                            {line === "" ? " " : line}
                            {comment?.key === cardKey &&
                              comment.index === index && (
                                <div className="sticky left-0 flex w-72 gap-1 py-1 font-sans text-ink-primary">
                                  <input
                                    className="min-w-0 flex-1 rounded bg-surface px-2"
                                    placeholder={g.commentPlaceholder}
                                    value={draft}
                                    onChange={(e) => setDraft(e.target.value)}
                                    onKeyDown={(e) => {
                                      if (isImeCompositionKey(e)) return
                                      if (e.key === "Escape") setComment(null)
                                      if (e.key === "Enter") {
                                        e.preventDefault()
                                        insert()
                                      }
                                    }}
                                    ref={focusComment}
                                  />
                                  <Button
                                    size="sm"
                                    disabled={!draft.trim()}
                                    onClick={insert}
                                  >
                                    {g.insertComment}
                                  </Button>
                                </div>
                              )}
                          </div>
                        )
                      })}
                    </div>
                  ) : null}
                </div>
              )
            })}
          </div>
        )}
      </div>
      {status && (
        <footer className="shrink-0 space-y-2 border-t border-hairline p-3 text-xs">
          {!!conflicts.length && (
            <div
              role="alert"
              className="max-h-24 overflow-auto break-all text-status-fail-fg"
            >
              <StatusBadge kind="failed" label={g.mergeConflict} />
              {conflicts.map((path) => (
                <div key={path}>{path}</div>
              ))}
            </div>
          )}
          <input
            className="w-full rounded border border-hairline bg-surface px-2 py-1"
            placeholder={g.commitPlaceholder}
            value={message}
            disabled={busy}
            onChange={(e) => setMessage(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === "Enter" && !isImeCompositionKey(e)) {
                e.preventDefault()
                commit(false)
              }
            }}
          />
          <div className="flex flex-wrap gap-1">
            <Button
              size="sm"
              disabled={!canCommit}
              onClick={() => commit(false)}
            >
              {g.commit}
            </Button>
            <Button
              size="sm"
              disabled={!canCommit}
              onClick={() => commit(true)}
            >
              {g.commitAndPush}
            </Button>
            {(status.ahead > 0 || !status.upstream) && (
              <Button
                size="sm"
                variant="ghost"
                disabled={busy}
                onClick={() => void mutate(g.pushed, push)}
              >
                {g.push}
              </Button>
            )}
            {child && (
              <Button size="sm" variant="ghost" disabled={busy} onClick={merge}>
                {g.mergeBack}
              </Button>
            )}
          </div>
        </footer>
      )}
      <Modal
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
              onClick={() => {
                if (!discard) return
                setDiscard(null)
                void mutate(g.discard, () =>
                  client.worktreeDiscard(worktreePath, [discard]),
                )
              }}
            >
              {g.discard}
            </Button>
          </>
        }
      >
        <div className="break-all font-mono">{discard}</div>
      </Modal>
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
