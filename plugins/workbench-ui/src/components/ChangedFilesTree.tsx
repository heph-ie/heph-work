import { ChevronRight, Folder } from "lucide-react"
import { type ReactNode, useMemo } from "react"
import { useApp } from "../app-context.js"
import type { ParsedDiffFile } from "./DiffDrawer.js"

interface Directory {
  folders: Map<string, Directory>
  entries: { name: string; file: ParsedDiffFile; index: number }[]
}

function buildTree(files: ParsedDiffFile[]) {
  const root: Directory = { folders: new Map(), entries: [] }
  files.forEach((file, index) => {
    const parts = file.path.split("/")
    const name = parts.pop()
    let dir = root
    for (const part of parts) {
      let child = dir.folders.get(part)
      if (!child) {
        child = { folders: new Map(), entries: [] }
        dir.folders.set(part, child)
      }
      dir = child
    }
    dir.entries.push({ name: name ?? file.path, file, index })
  })
  return root
}

export function ChangedFilesTree({
  files,
  untracked,
  onJump,
}: {
  files: ParsedDiffFile[]
  untracked: Set<string>
  onJump: (index: number) => void
}) {
  const { t } = useApp()
  const root = useMemo(() => buildTree(files), [files])
  function renderDirectory(dir: Directory): ReactNode {
    return (
      <>
        {Array.from(dir.folders, ([name, child]) => (
          <details
            key={name}
            open
            className="[&[open]>summary>svg:first-child]:rotate-90"
          >
            <summary className="flex cursor-pointer items-center gap-1 rounded px-1 py-0.5 hover:bg-hover [&::-webkit-details-marker]:hidden">
              <ChevronRight size={12} className="shrink-0" />
              <Folder size={13} className="shrink-0 text-ink-muted" />
              <span className="truncate">{name}</span>
            </summary>
            <div className="ml-2.5 border-l border-hairline pl-1">
              {renderDirectory(child)}
            </div>
          </details>
        ))}
        {dir.entries.map(({ name, file, index }) => (
          <button
            key={`${file.path}:${index}`}
            type="button"
            title={file.path}
            className="flex w-full items-center gap-2 rounded px-1 py-0.5 text-left hover:bg-hover"
            onClick={() => onJump(index)}
          >
            <span className="flex-1 truncate">{name}</span>
            <span className="text-ink-muted">
              {untracked.has(file.path) ? "U" : "M"}
            </span>
            <span className="text-diff-add-fg">+{file.added}</span>
            <span className="text-diff-del-fg">-{file.removed}</span>
          </button>
        ))}
      </>
    )
  }

  return (
    <nav
      aria-label={t.gitDelivery.fileTree}
      className="max-h-[35%] shrink-0 overflow-auto border-b border-hairline px-2 py-1 font-mono text-xs"
    >
      {renderDirectory(root)}
    </nav>
  )
}
