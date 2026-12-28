import { ChevronRight, Folder } from "lucide-react"
import { type ReactNode, useMemo } from "react"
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
  label,
  files,
  untracked,
  onJump,
}: {
  label: string
  files: ParsedDiffFile[]
  untracked: Set<string>
  onJump: (index: number) => void
}) {
  const root = useMemo(() => buildTree(files), [files])
  function renderDirectory(dir: Directory): ReactNode {
    return (
      <>
        {Array.from(dir.folders, ([name, child]) => (
          <details key={name} open className="hgd-folder">
            <summary className="hgd-summary">
              <ChevronRight size={12} className="hgd-fixed" />
              <Folder size={13} className="hgd-fixed-muted" />
              <span className="hgd-truncate">{name}</span>
            </summary>
            <div className="hgd-children">{renderDirectory(child)}</div>
          </details>
        ))}
        {dir.entries.map(({ name, file, index }) => (
          <button
            key={`${file.path}:${index}`}
            type="button"
            title={file.path}
            className="hgd-entry"
            onClick={() => onJump(index)}
          >
            <span className="hgd-name">{name}</span>
            <span className="hgd-muted">
              {untracked.has(file.path) ? "U" : "M"}
            </span>
            <span className="hgd-added">+{file.added}</span>
            <span className="hgd-removed">-{file.removed}</span>
          </button>
        ))}
      </>
    )
  }

  return (
    <nav aria-label={label} className="hgd-tree">
      {renderDirectory(root)}
    </nav>
  )
}
