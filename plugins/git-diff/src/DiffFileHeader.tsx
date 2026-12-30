import type { HephClientContext } from "@heph/plugin-sdk/client"
import { Button } from "@heph/ui"
import { ChevronDown, ChevronRight, Copy, FileCode2, Undo2 } from "lucide-react"
import type { DiffLabels } from "./diff-labels.js"
import type { DiscardReview } from "./git-actions.js"
import type { ParsedDiffFile } from "./parsed-diff.js"
import type { GitDocument } from "./useGitDocuments.js"
export function DiffFileHeader({
  ctx,
  t,
  file,
  kind,
  count,
  isOpen,
  isImage,
  onToggle,
  untracked,
  unstaged,
  busy,
  review,
  setDiscard,
}: {
  ctx: HephClientContext
  t: DiffLabels
  file: ParsedDiffFile
  kind: GitDocument["kind"]
  count: number
  isOpen: boolean
  isImage: boolean
  onToggle: () => void
  untracked: boolean
  unstaged: boolean
  busy: boolean
  review?: DiscardReview
  setDiscard: (review: DiscardReview) => void
}) {
  const { toast } = ctx
  async function copyPath(path: string) {
    try {
      await navigator.clipboard.writeText(path)
      toast.show({ title: t.copied, tone: "done" })
    } catch (error) {
      toast.show({ title: t.failed, description: String(error), tone: "fail" })
    }
  }

  return (
    <div className="hgd-header">
      <button
        title={file.path}
        aria-expanded={isOpen}
        className="hgd-toggle"
        onClick={onToggle}
        type="button"
      >
        <span className="hgd-path">
          <span aria-hidden className="hgd-fixed-muted">
            {isOpen ? <ChevronDown size={13} /> : <ChevronRight size={13} />}
          </span>
          <span className="hgd-truncate">{file.path}</span>
        </span>
        {count > 0 && (
          <span className="hgd-pill" title={t.unresolved}>
            {count}
          </span>
        )}
        {untracked && (
          <span title={t.untracked} className="hgd-untracked">
            U
          </span>
        )}
        {!isImage && (
          <span className="hgd-counts">
            <span className="hgd-added">+{file.added}</span>
            <span className="hgd-removed">-{file.removed}</span>
          </span>
        )}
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
      {kind !== "commit" && kind !== "staged" && (
        <Button
          size="icon-sm"
          variant="ghost"
          title={t.discard}
          aria-label={`${t.discard} ${file.path}`}
          disabled={busy || !review || !(untracked || unstaged)}
          onClick={() => review && setDiscard(review)}
        >
          <Undo2 size={14} />
        </Button>
      )}
    </div>
  )
}
