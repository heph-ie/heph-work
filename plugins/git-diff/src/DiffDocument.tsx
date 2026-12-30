import type { HephClientContext } from "@heph/plugin-sdk/client"
import {
  Button,
  formatErrorMessage,
  StatusBadge,
  useKeyedMutation,
} from "@heph/ui"
import { GitBranch, Trash2 } from "lucide-react"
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
import { annotationsFor, rangeLabel } from "./annotations-store.js"
import { ChangedFilesTree } from "./ChangedFilesTree.js"
import { DiffFileHeader } from "./DiffFileHeader.js"
import { DiffLayoutControls, useDiffLayout } from "./DiffLayout.js"
import { DiscardDialog } from "./DiscardDialog.js"
import { labels } from "./diff-labels.js"
import type { DiscardReview } from "./git-actions.js"
import { ImageDiff } from "./ImageDiff.js"
import type { WorktreeGitStatus } from "./parsed-diff.js"
import { ReviewActions } from "./ReviewActions.js"
import type { GitDocument } from "./useGitDocuments.js"
import { useReviewSnapshot } from "./useReviewSnapshot.js"

export type { DiffLabels } from "./diff-labels.js"
export { type ParsedDiffFile, parseDiffFiles } from "./parsed-diff.js"

const RichDiff = lazy(() => import("./RichDiff.js"))

interface DrawerProps {
  document?: GitDocument
  refreshKey?: number
  readStatus?: () => Promise<WorktreeGitStatus | null>
  onRefresh?: () => void
  worktreePath: string
  ctx: HephClientContext
  embedded?: boolean
  onClose?: () => void
}

export function DiffDocument(props: DrawerProps) {
  return (
    <Review
      key={JSON.stringify([props.worktreePath, props.document])}
      {...props}
    />
  )
}

function Review({
  document: target,
  refreshKey = 0,
  readStatus,
  onRefresh,
  ctx,
  worktreePath,
  embedded = false,
  onClose,
}: DrawerProps) {
  const { rpc: client, workbench, toast } = ctx
  const single = !!target?.path
  const kind = target?.kind ?? "review_all"
  const { locale, appearance } = useSyncExternalStore(
    workbench.subscribe,
    workbench.getSnapshot,
  )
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
  const [discard, setDiscard] = useState<DiscardReview | null>(null)
  const layout = useDiffLayout(single)
  const { diffStyle, wrap, tree } = layout
  const cards = useRef(new Map<string, HTMLDivElement>())
  const store = annotationsFor(worktreePath, client)
  const syncError = useSyncExternalStore(store.subscribe, store.getError)
  const {
    status,
    files,
    error,
    busy: loading,
    reviews,
    revisions,
    images,
    refresh: refreshReview,
    fileKeys,
    expandedKeys,
    setExpandedKeys,
  } = useReviewSnapshot(
    client,
    store,
    worktreePath,
    target,
    refreshKey,
    readStatus,
  )
  const refresh = readStatus && onRefresh ? onRefresh : refreshReview
  const discardMutation = useKeyedMutation()
  const busy = loading || discardMutation.isPending("discard")
  const untracked = useMemo(
    () =>
      new Set(
        kind === "untracked" ? files.map((f) => f.path) : status?.untracked,
      ),
    [kind, files, status],
  )
  const unstaged = useMemo(
    () =>
      new Set(
        kind === "unstaged"
          ? files.map((f) => f.path)
          : status?.unstaged?.map((change) => change.path),
      ),
    [kind, files, status],
  )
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

  function discardFile(file: DiscardReview) {
    if (busy) return
    setDiscard(null)
    void discardMutation.run("discard", async () => {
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
        toast.show({
          title: t.failed,
          description: formatErrorMessage(error),
          tone: "fail",
        })
      } finally {
        if (onRefresh) onRefresh()
        else await refresh()
      }
    })
  }

  const allExpanded = fileKeys.every((key) => expandedKeys.has(key))

  const allNotes = useSyncExternalStore(store.subscribe, store.getSnapshot)
  const notes = single
    ? allNotes.filter(
        (note) =>
          note.filePath === target?.path &&
          (!note.comparisonKind || note.comparisonKind === kind),
      )
    : allNotes
  const outdated = notes.filter((note) => {
    const revision = revisions.get(note.filePath)
    return (
      note.leftFingerprint !== revision?.leftFingerprint ||
      note.rightFingerprint !== revision?.rightFingerprint
    )
  })
  const stale = new Set(outdated)
  const current = notes.filter((note) => !stale.has(note))
  const imageOnly = single && images.size > 0
  const content = (
    <>
      <div className="hgd-toolbar">
        {target?.sha && (
          <code className="hgd-pill hgd-status">{target.sha.slice(0, 7)}</code>
        )}
        {!single && status?.branch && (
          <span className="hgd-branch" title={status.branch}>
            <GitBranch size={14} className="hgd-fixed" />
            <span className="hgd-truncate">{status.branch}</span>
          </span>
        )}
        {!single && <span>{t.filesChanged(files.length)}</span>}
        {!imageOnly && (
          <>
            <span className="hgd-added">+{totalAdded}</span>
            <span className="hgd-removed">-{totalRemoved}</span>
          </>
        )}

        <ReviewActions
          ctx={ctx}
          store={store}
          notes={current}
          t={t}
          single={single}
        />
        <DiffLayoutControls
          layout={layout}
          t={t}
          single={single}
          imageOnly={imageOnly}
          empty={!files.length}
          busy={busy}
          refresh={refresh}
          allExpanded={allExpanded}
          toggleAll={() =>
            setExpandedKeys(new Set(allExpanded ? [] : fileKeys))
          }
        />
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
        {!busy &&
          !error &&
          outdated.map((note) => (
            <div key={note.id} className="hgd-comment">
              <div className="hgd-note-row">
                <span className="hgd-pill hgd-status">{t.outdated}</span>
                <code className="hgd-truncate">
                  {note.filePath} {rangeLabel(note)}
                </code>
                <Button
                  size="icon-sm"
                  variant="ghost"
                  title={t.remove}
                  aria-label={t.remove}
                  onClick={() => store.remove(note.id)}
                >
                  <Trash2 size={13} />
                </Button>
              </div>
              <pre className="hgd-excerpt">{note.codeExcerpt}</pre>
              <div className="hgd-note-body">{note.body}</div>
            </div>
          ))}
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
            {busy
              ? "…"
              : single
                ? t.diffUnavailable
                : status
                  ? t.cleanWorkingTree
                  : t.noChanges}
          </div>
        ) : (
          <div className="hgd-cards">
            {files.map((file, fileIdx) => {
              const revision = revisions.get(file.path)
              const image = images.get(file.path)
              const fileNotes = current.filter((a) => a.filePath === file.path)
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
                  <DiffFileHeader
                    ctx={ctx}
                    t={t}
                    file={file}
                    kind={kind}
                    count={count}
                    isOpen={isOpen}
                    isImage={!!image}
                    onToggle={() => toggleFile(cardKey)}
                    untracked={untracked.has(file.path)}
                    unstaged={unstaged.has(file.path)}
                    busy={busy}
                    review={review}
                    setDiscard={setDiscard}
                  />
                  {isOpen ? (
                    <div className="hgd-patch">
                      {image ? (
                        <ImageDiff
                          ctx={ctx}
                          image={image}
                          onRefresh={refresh}
                        />
                      ) : (
                        <Suspense fallback="…">
                          <RichDiff
                            key={`${revision?.leftFingerprint}:${revision?.rightFingerprint}`}
                            comparisonKind={kind}
                            revision={revision}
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
                      )}
                    </div>
                  ) : null}
                </div>
              )
            })}
          </div>
        )}
      </div>
      <DiscardDialog
        t={t}
        review={discard}
        disabled={busy}
        onClose={() => setDiscard(null)}
        onConfirm={discardFile}
      />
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
