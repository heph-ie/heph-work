import {
  type CSSProperties,
  type KeyboardEvent,
  type ReactNode,
  useCallback,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
} from "react"
import { createPortal } from "react-dom"
import { isImeCompositionKey } from "../lib/ime.js"

export interface DropdownMenuItem {
  id: string
  label: string
  description?: string
  icon?: ReactNode
  shortcut?: string[]
  destructive?: boolean
  disabled?: boolean
  separatorBefore?: boolean
  onSelect: () => void
}

export interface DropdownMenuProps {
  trigger: ReactNode
  items: readonly DropdownMenuItem[]
  ariaLabel?: string
  align?: "left" | "right"
  placement?: "bottom" | "top"
  triggerClassName?: string
  triggerTestId?: string
}

function findNextEnabledIndex(
  items: readonly DropdownMenuItem[],
  from: number,
  step: 1 | -1,
): number {
  const len = items.length
  if (len === 0) {
    return -1
  }
  for (let offset = 1; offset <= len; offset += 1) {
    const idx = (from + step * offset + len) % len
    if (!items[idx]?.disabled) {
      return idx
    }
  }
  return -1
}

/**
 * Dropdown Menu: 0.5px hairline floating popover,
 * keyboard navigation, optional dividers, shortcut keycaps, and
 * Morandi rose destructive item styling.
 */
export function DropdownMenu({
  trigger,
  items,
  ariaLabel,
  align = "left",
  placement = "bottom",
  triggerClassName = "",
  triggerTestId,
}: DropdownMenuProps) {
  const [open, setOpen] = useState(false)
  const [activeIndex, setActiveIndex] = useState(-1)
  const containerRef = useRef<HTMLDivElement>(null)
  const triggerRef = useRef<HTMLButtonElement>(null)
  const menuRef = useRef<HTMLDivElement>(null)
  const [menuStyle, setMenuStyle] = useState<CSSProperties | null>(null)
  const compactSingle = items.length === 1 && !items[0]?.description
  const minW = compactSingle ? 128 : 152

  const closeMenu = useCallback((refocusTrigger = false) => {
    setOpen(false)
    setActiveIndex(-1)
    if (refocusTrigger) {
      triggerRef.current?.focus()
    }
  }, [])

  const openMenu = useCallback(
    (viaKeyboard = false) => {
      setActiveIndex(
        viaKeyboard ? items.findIndex((item) => !item.disabled) : -1,
      )
      setOpen(true)
    },
    [items],
  )

  const invokeItem = useCallback(
    (item: DropdownMenuItem | undefined) => {
      if (!item || item.disabled) {
        return
      }
      closeMenu(true)
      item.onSelect()
    },
    [closeMenu],
  )

  useLayoutEffect(() => {
    if (!open || !triggerRef.current) {
      setMenuStyle(null)
      return
    }
    const updatePosition = () => {
      const triggerEl = triggerRef.current
      if (!triggerEl) return
      const rect = triggerEl.getBoundingClientRect()
      const vw = window.innerWidth
      const vh = window.innerHeight
      const menuH = Math.min(menuRef.current?.offsetHeight ?? 200, 280)
      const spaceBelow = vh - rect.bottom - 8
      const spaceAbove = rect.top - 8
      const openTop =
        placement === "top"
          ? spaceAbove >= Math.min(menuH, 120) || spaceAbove >= spaceBelow
          : spaceBelow < Math.min(menuH, 140) && spaceAbove > spaceBelow
      const style: CSSProperties = {
        position: "fixed",
        minWidth: minW,
        maxWidth: Math.max(240, vw - 16),
        zIndex: 60,
      }
      if (openTop) {
        style.bottom = Math.max(8, vh - rect.top + 6)
      } else {
        style.top = Math.max(8, rect.bottom + 6)
      }
      if (align === "right") {
        const rightPx = Math.max(8, vw - rect.right)
        style.right = Math.min(rightPx, Math.max(8, vw - minW - 8))
      } else {
        style.left = Math.min(
          Math.max(8, rect.left),
          Math.max(8, vw - minW - 8),
        )
      }
      setMenuStyle(style)
    }
    updatePosition()
    window.addEventListener("resize", updatePosition)
    window.addEventListener("scroll", updatePosition, true)
    return () => {
      window.removeEventListener("resize", updatePosition)
      window.removeEventListener("scroll", updatePosition, true)
    }
  }, [align, minW, open, placement])

  useEffect(() => {
    if (!open) {
      return
    }
    menuRef.current?.focus()
    function handleOutsideMouseDown(event: MouseEvent) {
      const target = event.target as Node
      if (
        !containerRef.current?.contains(target) &&
        !menuRef.current?.contains(target)
      ) {
        setOpen(false)
        setActiveIndex(-1)
      }
    }
    document.addEventListener("mousedown", handleOutsideMouseDown)
    return () => {
      document.removeEventListener("mousedown", handleOutsideMouseDown)
    }
  }, [open])

  const handleKeyDown = (event: KeyboardEvent<HTMLElement>) => {
    if (isImeCompositionKey(event)) {
      return
    }
    if (!open) {
      if (event.key === "ArrowDown" || event.key === "ArrowUp") {
        event.preventDefault()
        openMenu(true)
      }
      return
    }
    if (event.key === "Escape") {
      event.preventDefault()
      closeMenu(true)
      return
    }
    if (event.key === "Tab") {
      closeMenu(false)
      return
    }
    if (event.key === "ArrowDown") {
      event.preventDefault()
      setActiveIndex((prev) => findNextEnabledIndex(items, prev, 1))
      return
    }
    if (event.key === "ArrowUp") {
      event.preventDefault()
      setActiveIndex((prev) =>
        findNextEnabledIndex(items, prev === -1 ? items.length : prev, -1),
      )
      return
    }
    if (event.key === "Enter" || event.key === " ") {
      event.preventDefault()
      invokeItem(items[activeIndex])
    }
  }

  const menuNode = open ? (
    <div
      aria-label={ariaLabel}
      className={`${compactSingle ? "min-w-[128px]" : "min-w-[152px]"} overflow-hidden rounded-[8px] border border-hairline bg-surface p-1 shadow-[var(--shadow-popover)] outline-none`}
      data-bare-input=""
      onKeyDown={handleKeyDown}
      onMouseLeave={() => setActiveIndex(-1)}
      ref={menuRef}
      role="menu"
      style={
        menuStyle ?? {
          position: "fixed",
          top: -9999,
          left: -9999,
          zIndex: 60,
        }
      }
      tabIndex={-1}
    >
      {items.map((item, index) => {
        const isActive = index === activeIndex
        const toneClass = item.destructive
          ? isActive
            ? "bg-[var(--status-fail-bg)] text-[var(--status-fail-fg)]"
            : "text-[var(--status-fail-fg)] hover:bg-[var(--status-fail-bg)]"
          : isActive
            ? "bg-hover text-ink-primary"
            : "text-ink-primary hover:bg-hover"

        return (
          <div key={item.id}>
            {item.separatorBefore ? (
              <hr className="my-1 border-0 border-t border-hairline" />
            ) : null}
            <button
              className={`flex w-full cursor-pointer items-center justify-between gap-3 rounded-[var(--r-sm)] px-2 py-1 text-left text-[12.5px] transition-colors duration-[var(--t-fast)] disabled:cursor-not-allowed disabled:opacity-45 ${toneClass}`}
              data-active={isActive || undefined}
              data-destructive={item.destructive || undefined}
              disabled={item.disabled}
              onClick={() => invokeItem(item)}
              onMouseEnter={() => {
                if (!item.disabled) {
                  setActiveIndex(index)
                }
              }}
              role="menuitem"
              type="button"
            >
              <span
                className={`flex min-w-0 gap-2 ${item.description ? "items-start" : "items-center"}`}
              >
                {item.icon ? (
                  <span
                    className={`inline-flex h-4 w-4 shrink-0 items-center justify-center opacity-80 ${item.description ? "mt-0.5" : ""}`}
                  >
                    {item.icon}
                  </span>
                ) : null}
                <span className="min-w-0">
                  <span className="block truncate font-medium leading-snug">
                    {item.label}
                  </span>
                  {item.description ? (
                    <span className="mt-0.5 block truncate text-[11.5px] leading-snug text-ink-muted">
                      {item.description}
                    </span>
                  ) : null}
                </span>
              </span>
              {item.shortcut && item.shortcut.length > 0 ? (
                <span className="ml-2 inline-flex shrink-0 items-center gap-0.5">
                  {item.shortcut.map((key) => (
                    <kbd
                      className="inline-flex h-[18px] min-w-[18px] items-center justify-center rounded-[4px] bg-tray px-1 font-mono text-[10.5px] text-ink-muted shadow-hairline"
                      key={key}
                    >
                      {key}
                    </kbd>
                  ))}
                </span>
              ) : null}
            </button>
          </div>
        )
      })}
    </div>
  ) : null

  return (
    <div className="relative inline-flex" ref={containerRef}>
      <button
        aria-expanded={open}
        aria-haspopup="menu"
        aria-label={ariaLabel}
        className={`inline-flex cursor-pointer items-center justify-center ${triggerClassName}`}
        data-testid={triggerTestId}
        onClick={() => {
          if (open) {
            closeMenu(false)
          } else {
            openMenu()
          }
        }}
        onKeyDown={handleKeyDown}
        ref={triggerRef}
        type="button"
      >
        {trigger}
      </button>

      {menuNode !== null
        ? typeof document !== "undefined"
          ? createPortal(menuNode, document.body)
          : menuNode
        : null}
    </div>
  )
}
