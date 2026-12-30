import { Button, isImeCompositionKey } from "@heph/ui"
import { type DiffLineAnnotation, parsePatchFiles } from "@pierre/diffs"
import { FileDiff } from "@pierre/diffs/react"
import {
  CircleCheck,
  CornerDownLeft,
  Pencil,
  RotateCcw,
  Trash2,
  X,
} from "lucide-react"
import { useMemo, useState } from "react"
import {
  type Annotation,
  type AnnotationsStore,
  rangeLabel,
} from "./annotations-store.js"
import type { DiffLabels } from "./diff-labels.js"
import type { ParsedDiffFile } from "./parsed-diff.js"

const css = `
:host {
 --diffs-font-family: var(--font-mono);
 --diffs-font-size: 12px;
 --diffs-light-bg: var(--bg-surface);
 --diffs-dark-bg: var(--bg-surface);
 --diffs-bg-context-override: var(--bg-surface);
 --diffs-bg-separator-override: var(--bg-canvas);
}
[data-column-number] {cursor:pointer}
[data-diff-type="single"] [data-line-number-content] {
 display:inline-grid;
 grid-template-columns:repeat(2,minmax(3ch,1fr));
 gap:1ch;
}
[data-diff-type="single"] [data-line-number-content]::before {
 content:attr(data-old-number);
}
[data-diff-type="single"] [data-line-type="change-deletion"] [data-line-number-content]::before {
 display:none;
}
[data-separator] {box-shadow: inset 0 0 0 .5px var(--border-hairline)}
`

type Draft = Pick<
  Annotation,
  "side" | "startLine" | "endLine" | "codeExcerpt" | "body"
> & { original?: Annotation }
function focusComment(input: HTMLTextAreaElement | null) {
  input?.focus()
}

export default function RichDiff({
  file,
  comparisonKind,
  revision,
  diffStyle,
  wrap,
  themeType,
  labels: g,
  store,
  notes,
}: {
  comparisonKind: Annotation["comparisonKind"]
  revision?: Pick<Annotation, "leftFingerprint" | "rightFingerprint">
  labels: DiffLabels
  store: AnnotationsStore
  notes: readonly Annotation[]
  file: ParsedDiffFile
  diffStyle: "unified" | "split"
  wrap: boolean
  themeType: "light" | "dark"
}) {
  const parsed = useMemo(
    () =>
      file.lines.length
        ? parsePatchFiles(file.lines.join("\n"))[0]?.files[0]
        : undefined,
    [file],
  )

  const [draft, setDraft] = useState<Draft | null>(null)
  if (!parsed?.hunks.length)
    return <span className="hgd-unavailable">{g.diffUnavailable}</span>
  function save() {
    if (!draft?.body.trim()) return
    if (draft.original)
      store.update(draft.original.id, draft.body, draft.original)
    else
      store.add({
        ...draft,
        filePath: file.path,
        comparisonKind,
        leftFingerprint: revision?.leftFingerprint,
        rightFingerprint: revision?.rightFingerprint,
      })
    setDraft(null)
  }
  const rows: DiffLineAnnotation<Annotation | null>[] = notes
    .filter((a) => a.id !== draft?.original?.id)
    .map((a) => ({ side: a.side, lineNumber: a.endLine, metadata: a }))
  if (draft)
    rows.push({ side: draft.side, lineNumber: draft.endLine, metadata: null })
  return (
    <FileDiff<Annotation | null>
      fileDiff={parsed}
      options={{
        diffStyle,
        overflow: wrap ? "wrap" : "scroll",
        themeType,
        disableFileHeader: true,
        lineDiffType: "word",
        hunkSeparators: "simple",
        unsafeCSS: css,
        onPostRender(node, _, phase) {
          if (diffStyle !== "unified" || phase === "unmount") return
          // Unified context rows carry their old number on the code cell.
          const root = node.shadowRoot
          if (!root) return
          const lines = root.querySelectorAll("[data-line][data-line-index]")
          const numbers = root.querySelectorAll("[data-line-number-content]")
          numbers.forEach((number, index) => {
            const old = lines[index]?.getAttribute("data-alt-line") ?? ""
            if (number.getAttribute("data-old-number") !== old)
              number.setAttribute("data-old-number", old)
          })
        },
        onLineNumberClick({ annotationSide: side, lineNumber, event }) {
          const added = side === "additions"
          const extend =
            event.shiftKey && draft?.side === side && !draft.original
          const startLine = extend
            ? Math.min(draft.startLine, lineNumber)
            : lineNumber
          const endLine = extend
            ? Math.max(draft.endLine, lineNumber)
            : lineNumber
          const lines = added ? parsed.additionLines : parsed.deletionLines
          const excerpt: string[] = []
          for (const hunk of parsed.hunks) {
            let n = added ? hunk.additionStart : hunk.deletionStart
            if (n > endLine) break
            if (n > startLine && excerpt.length) excerpt.push("…")
            for (const block of hunk.hunkContent) {
              const index = added
                ? block.additionLineIndex
                : block.deletionLineIndex
              const count = block.type === "context" ? block.lines : block[side]
              const prefix = block.type === "context" ? " " : added ? "+" : "-"
              for (
                let i = Math.max(startLine - n, 0);
                i < count && n + i <= endLine;
                i++
              ) {
                excerpt.push(
                  prefix + (lines[index + i] ?? "").replace(/\r?\n$/, ""),
                )
              }
              n += count
            }
          }
          setDraft({
            side,
            startLine,
            endLine,
            codeExcerpt: excerpt.join("\n"),
            body: extend ? draft.body : "",
          })
        },
      }}
      lineAnnotations={rows}
      renderAnnotation={({ metadata: a }) => {
        if (!a)
          return (
            draft && (
              <div className="hgd-comment" key={rangeLabel(draft)}>
                <div className="hgd-note-row">
                  <span className="hgd-pill">{rangeLabel(draft)}</span>
                  <pre className="hgd-excerpt">{draft.codeExcerpt}</pre>
                </div>
                <div className="hgd-note-row">
                  <textarea
                    rows={2}
                    className="hgd-input"
                    placeholder={g.commentPlaceholder}
                    aria-label={g.commentPlaceholder}
                    value={draft.body}
                    onChange={(e) =>
                      setDraft({ ...draft, body: e.target.value })
                    }
                    onKeyDown={(e) => {
                      if (isImeCompositionKey(e)) return
                      if (e.key === "Escape") {
                        e.stopPropagation()
                        setDraft(null)
                      }
                      if (e.key === "Enter" && !e.shiftKey) {
                        e.preventDefault()
                        save()
                      }
                    }}
                    ref={focusComment}
                  />
                  <Button
                    size="icon-sm"
                    variant="ghost"
                    title={g.cancel}
                    aria-label={g.cancel}
                    onClick={() => setDraft(null)}
                  >
                    <X size={14} />
                  </Button>
                  <Button
                    size="icon-sm"
                    title={g.save}
                    aria-label={g.save}
                    disabled={!draft.body.trim()}
                    onClick={save}
                  >
                    <CornerDownLeft size={14} />
                  </Button>
                </div>
              </div>
            )
          )
        const resolved = a.status === "resolved"
        const toggle = resolved ? g.reopen : g.resolve
        return (
          <div key={a.id} className="hgd-comment hgd-note-row">
            <span className="hgd-pill" title={a.codeExcerpt}>
              {rangeLabel(a)}
            </span>
            {a.status !== "open" && (
              <span className="hgd-pill hgd-status">
                {resolved ? g.resolved : g.sent}
              </span>
            )}
            {!resolved && <span className="hgd-note-body">{a.body}</span>}
            {!resolved && (
              <Button
                size="icon-sm"
                variant="ghost"
                aria-label={g.edit}
                title={g.edit}
                onClick={() => setDraft({ ...a, original: a })}
              >
                <Pencil size={13} />
              </Button>
            )}
            <Button
              size="icon-sm"
              variant="ghost"
              aria-label={toggle}
              title={toggle}
              onClick={() =>
                store.setStatus(a.id, resolved ? "open" : "resolved")
              }
            >
              {resolved ? <RotateCcw size={14} /> : <CircleCheck size={14} />}
            </Button>
            <Button
              size="icon-sm"
              variant="ghost"
              aria-label={g.remove}
              title={g.remove}
              onClick={() => store.remove(a.id)}
            >
              <Trash2 size={13} />
            </Button>
          </div>
        )
      }}
    />
  )
}
