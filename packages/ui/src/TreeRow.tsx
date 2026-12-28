import { ChevronDown, ChevronRight } from "lucide-react"
import {
  type ButtonHTMLAttributes,
  type KeyboardEvent,
  useLayoutEffect,
  useRef,
} from "react"
import { isImeCompositionKey } from "./ime.js"

export interface TreeRowProps extends ButtonHTMLAttributes<HTMLButtonElement> {
  depth?: number
  /** Branch rows toggle on click. Omit for a leaf. */
  expanded?: boolean
  selected?: boolean
}

export function TreeRow({
  depth = 0,
  expanded,
  selected = false,
  children,
  className = "",
  style,
  ...props
}: TreeRowProps) {
  const Chevron = expanded ? ChevronDown : ChevronRight
  return (
    <button
      tabIndex={-1}
      {...props}
      type="button"
      role="treeitem"
      aria-level={depth + 1}
      aria-expanded={expanded}
      aria-selected={selected}
      className={`flex w-full items-center gap-1.5 rounded-[var(--r-sm)] py-1.5 pr-2 text-left text-ui disabled:opacity-45 ${selected ? "bg-hover font-medium text-ink-primary" : "hover:bg-hover"} ${className}`}
      style={{ paddingLeft: depth * 14 + 8, ...style }}
    >
      {expanded === undefined ? (
        <span aria-hidden className="w-[13px] shrink-0" />
      ) : (
        <Chevron aria-hidden size={13} className="shrink-0 text-ink-muted" />
      )}
      {children}
    </button>
  )
}

function treeRows(tree: HTMLElement) {
  return Array.from(
    tree.querySelectorAll<HTMLElement>('[role="treeitem"]:not(:disabled)'),
  ).filter(
    (row) => row.closest('[role="tree"]') === tree && !row.closest("[hidden]"),
  )
}
function setTabStop(rows: HTMLElement[], active: HTMLElement) {
  for (const row of rows) {
    const tabIndex = row === active ? 0 : -1
    if (row.tabIndex !== tabIndex) row.tabIndex = tabIndex
  }
}

/** Spread on the containing div. Render expanded descendants in document order. */
export function useTreeKeyboard() {
  const ref = useRef<HTMLDivElement>(null)
  useLayoutEffect(() => {
    if (!ref.current) return
    const rows = treeRows(ref.current)
    const active =
      rows.find((row) => row.tabIndex === 0) ??
      rows.find((row) => row.ariaSelected === "true") ??
      rows[0]
    if (active) setTabStop(rows, active)
  })
  function onKeyDown(event: KeyboardEvent<HTMLDivElement>) {
    if (event.defaultPrevented || isImeCompositionKey(event)) return
    const rows = treeRows(event.currentTarget)
    if (!(event.target instanceof HTMLElement)) return
    const index = rows.indexOf(event.target)
    const row = rows[index]
    if (!row) return
    let next: HTMLElement | undefined
    switch (event.key) {
      case "ArrowDown":
        next = rows[index + 1]
        break
      case "ArrowUp":
        next = rows[index - 1]
        break
      case "Home":
        next = rows[0]
        break
      case "End":
        next = rows.at(-1)
        break
      case "ArrowRight": {
        const child = rows[index + 1]
        if (row.ariaExpanded === "false") row.click()
        else if (child && Number(child.ariaLevel) > Number(row.ariaLevel))
          next = child
        break
      }
      case "ArrowLeft":
        if (row.ariaExpanded === "true") row.click()
        else
          next = rows
            .slice(0, index)
            .findLast((item) => Number(item.ariaLevel) < Number(row.ariaLevel))
        break
      case "Enter":
        row.click()
        break
      default:
        return
    }
    event.preventDefault()
    next?.focus()
  }
  return {
    role: "tree",
    ref,
    onKeyDown,
    onFocus(event: React.FocusEvent<HTMLDivElement>) {
      const rows = treeRows(event.currentTarget)
      const active = rows.find((row) => row === event.target)
      if (active) setTabStop(rows, active)
    },
  }
}
