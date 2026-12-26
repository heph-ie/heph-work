import { useEffect, useMemo, useRef, useState } from "react"
import { useApp } from "../app-context.js"
import { Button } from "../primitives/Button.js"
import { SegmentedControl } from "../primitives/SegmentedControl.js"
import { StatusBadge } from "../primitives/StatusBadge.js"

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

/**
 * On-demand 380px right Inspector showing the unified diff of a
 * worktree or workspace root (via `worktree.diff`), with a segmented
 * `Diff / Terminal` switcher in its 46px header.
 */
export function DiffDrawer({
  worktreePath,
  title,
  threadId,
  workspaceId,
  channelId,
  embedded = false,
  onClose,
}: {
  worktreePath: string
  title: string
  threadId?: string
  workspaceId?: string
  channelId?: string
  embedded?: boolean
  onClose: () => void
}) {
  const { client, t, setInspector } = useApp()
  const [diff, setDiff] = useState<string | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [refreshTick, setRefreshTick] = useState(0)
  const [expandedKeys, setExpandedKeys] = useState<Set<string>>(() => new Set())
  const prevWorktreePathRef = useRef<string | null>(null)
  const knownKeysRef = useRef<Set<string>>(new Set())

  useEffect(() => {
    void refreshTick
    const pathChanged = prevWorktreePathRef.current !== worktreePath
    if (pathChanged) {
      prevWorktreePathRef.current = worktreePath
      knownKeysRef.current = new Set()
      setExpandedKeys(new Set())
    }
    let cancelled = false
    setDiff(null)
    setError(null)
    void client
      .call<string>("worktree.diff", { worktreePath })
      .then((result) => {
        if (!cancelled) {
          setDiff(result)
          const parsed = parseDiffFiles(result)
          const nextKeys = cardKeysForFiles(parsed)
          const defaultExpand = parsed.length <= 8
          if (pathChanged) {
            setExpandedKeys(defaultExpand ? new Set(nextKeys) : new Set())
          } else {
            setExpandedKeys((prev) => {
              const next = new Set<string>()
              for (const key of nextKeys) {
                if (knownKeysRef.current.has(key)) {
                  if (prev.has(key)) {
                    next.add(key)
                  }
                } else if (defaultExpand) {
                  next.add(key)
                }
              }
              return next
            })
          }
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
            onClick={() => setRefreshTick((tick) => tick + 1)}
            size="sm"
            variant="ghost"
          >
            {t.refresh}
          </Button>
        </div>
      </div>
      <div className="flex-1 overflow-auto p-3.5 font-mono text-[12px] leading-[1.6]">
        {error !== null ? (
          <div className="flex items-center gap-2 text-status-fail-fg">
            <StatusBadge kind="failed" label={t.failed} />
            <span className="break-all">{error}</span>
          </div>
        ) : diff === null ? (
          <div className="text-ink-muted">…</div>
        ) : files.length === 0 ? (
          <div className="text-ink-muted">{t.noChanges}</div>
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
                        if (line.startsWith("@@")) {
                          inHunk = true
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
                                ? "min-w-max whitespace-pre bg-diff-add px-2.5 py-[1px] text-diff-add-fg"
                                : removed
                                  ? "min-w-max whitespace-pre bg-diff-del px-2.5 py-[1px] text-diff-del-fg"
                                  : "min-w-max whitespace-pre px-2.5 py-[1px] text-ink-secondary"
                            }
                            // biome-ignore lint/suspicious/noArrayIndexKey: un-keyed diff lines
                            key={index}
                          >
                            {line === "" ? " " : line}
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
                setInspector({
                  kind: "terminal",
                  threadId,
                  cwd: worktreePath,
                  title,
                  workspaceId,
                  channelId,
                  worktreePath,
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
