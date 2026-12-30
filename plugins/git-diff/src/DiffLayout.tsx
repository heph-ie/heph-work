import { Button } from "@heph/ui"
import {
  ChevronsDownUp,
  ChevronsUpDown,
  Columns2,
  FolderTree,
  RefreshCw,
  Rows3,
  WrapText,
} from "lucide-react"
import { useState } from "react"
import type { DiffLabels } from "./diff-labels.js"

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

export function useDiffLayout(single: boolean) {
  const [diffStyle, setStyle] = useState<"split" | "unified">(() =>
    readPreference("heph.diffStyle") === "split" ? "split" : "unified",
  )
  const [wrap, setWrap] = useState(
    () => (readPreference("heph.diffWrap") ?? String(single)) === "true",
  )
  const [tree, setTree] = useState(false)

  return { diffStyle, setStyle, wrap, setWrap, tree, setTree }
}

export function DiffLayoutControls({
  layout,
  t,
  single,
  imageOnly,
  empty,
  busy,
  refresh,
  allExpanded,
  toggleAll,
}: {
  layout: ReturnType<typeof useDiffLayout>
  t: DiffLabels
  single: boolean
  imageOnly: boolean
  empty: boolean
  busy: boolean
  refresh: () => void
  allExpanded: boolean
  toggleAll: () => void
}) {
  const { diffStyle, setStyle, wrap, setWrap, tree, setTree } = layout
  return (
    <div className="hgd-actions">
      {!imageOnly && (
        <>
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
        </>
      )}
      {!single && (
        <>
          <Button
            size="icon-sm"
            variant="ghost"
            disabled={empty}
            title={allExpanded ? t.collapseAll : t.expandAll}
            aria-label={allExpanded ? t.collapseAll : t.expandAll}
            onClick={() => toggleAll()}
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
        </>
      )}
      <Button
        size="icon-sm"
        variant="ghost"
        aria-label={t.refresh}
        title={t.refresh}
        data-testid="diff-refresh"
        disabled={busy}
        onClick={refresh}
      >
        <RefreshCw size={14} />
      </Button>
    </div>
  )
}
