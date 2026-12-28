import { Button } from "@heph/ui"
import { type DiffLineAnnotation, parsePatchFiles } from "@pierre/diffs"
import { FileDiff } from "@pierre/diffs/react"
import { CornerDownLeft } from "lucide-react"
import { useMemo, useState } from "react"
import { useApp } from "../app-context.js"
import { isImeCompositionKey } from "../lib/ime.js"
import { dispatchInsertComposerQuote } from "../lib/ui-events.js"
import type { ParsedDiffFile } from "./DiffDrawer.js"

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

function focusComment(input: HTMLInputElement | null) {
  input?.focus()
}
function inlineCode(value: string) {
  const fence = "`".repeat(
    1 + Math.max(0, ...Array.from(value.matchAll(/`+/g), (m) => m[0].length)),
  )
  return fence + value + fence
}

export default function RichDiff({
  file,
  diffStyle,
  wrap,
  themeType,
}: {
  file: ParsedDiffFile
  diffStyle: "unified" | "split"
  wrap: boolean
  themeType: "light" | "dark" | "system"
}) {
  const { t } = useApp()
  const g = t.gitDelivery
  const parsed = useMemo(
    () =>
      file.lines.length
        ? parsePatchFiles(file.lines.join("\n"))[0]?.files[0]
        : undefined,
    [file],
  )
  const [comment, setComment] = useState<DiffLineAnnotation<string> | null>(
    null,
  )
  const [draft, setDraft] = useState("")
  if (!parsed?.hunks.length)
    return <span className="px-2 text-ink-muted">{g.diffUnavailable}</span>
  function insert() {
    if (!comment || !draft.trim()) return
    const reference = `${file.path}:${comment.lineNumber}`
    dispatchInsertComposerQuote(
      `> ${inlineCode(reference)} (${inlineCode(comment.metadata)})\n> ${draft.trim()}`,
    )
    setComment(null)
  }
  return (
    <FileDiff<string>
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
        onLineNumberClick({
          annotationSide: side,
          lineNumber,
          lineElement,
          lineType,
        }) {
          const prefix =
            lineType === "change-addition"
              ? "+"
              : lineType === "change-deletion"
                ? "-"
                : " "
          setComment({
            side,
            lineNumber,
            metadata:
              prefix + (lineElement.textContent ?? "").replace(/\r?\n$/, ""),
          })
          setDraft("")
        },
      }}
      lineAnnotations={comment ? [comment] : []}
      renderAnnotation={() => (
        <div className="flex gap-1 bg-canvas p-1 font-sans text-ink-primary">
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
            size="icon-sm"
            aria-label={g.insertComment}
            title={g.insertComment}
            disabled={!draft.trim()}
            onClick={insert}
          >
            <CornerDownLeft size={14} />
          </Button>
        </div>
      )}
    />
  )
}
