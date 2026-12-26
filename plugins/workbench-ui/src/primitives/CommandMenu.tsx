import { type ReactNode, useEffect, useMemo, useRef, useState } from "react"
import { isImeCompositionKey } from "../lib/ime.js"

export interface CommandItem {
  id: string
  label: string
  hint?: string
  group?: string
  subtitle?: string
  icon?: ReactNode
  shortcut?: string[]
  run: () => void
}

interface CommandSection {
  name: string
  startIndex: number
  items: readonly CommandItem[]
}

function renderKeycapHint(text: string): ReactNode {
  if (text.startsWith("Tab ")) {
    return (
      <span className="inline-flex items-center gap-1.5">
        <kbd className="inline-flex h-[18px] items-center justify-center rounded-[4px] bg-surface px-1.5 font-mono text-[10.5px] text-ink-secondary shadow-hairline">
          Tab
        </kbd>
        <span>{text.slice(4)}</span>
      </span>
    )
  }
  if (text.startsWith("⌘ K ")) {
    return (
      <span className="inline-flex items-center gap-1">
        <kbd className="inline-flex h-[18px] min-w-[18px] items-center justify-center rounded-[4px] bg-surface px-1 font-mono text-[10.5px] text-ink-secondary shadow-hairline">
          ⌘
        </kbd>
        <kbd className="inline-flex h-[18px] min-w-[18px] items-center justify-center rounded-[4px] bg-surface px-1 font-mono text-[10.5px] text-ink-secondary shadow-hairline">
          K
        </kbd>
        <span className="ml-0.5">{text.slice(4)}</span>
      </span>
    )
  }
  return <span>{text}</span>
}

/**
 * ⌘K command palette fed by a registry of
 * `CommandItem`s. Grouped sections with Tab section-jumping, roving
 * keyboard selection (↑/↓/Tab/Enter/Esc), filter-as-you-type, CJK IME
 * guard, and hairline floating card.
 */
export function CommandMenu({
  open,
  items,
  onClose,
  placeholder = "Search…",
  emptyText = "No matches",
  footerLeft = "Tab to jump sections",
  footerRight = "⌘ K to open",
}: {
  open: boolean
  items: readonly CommandItem[]
  onClose: () => void
  placeholder?: string
  emptyText?: string
  footerLeft?: string
  footerRight?: string
}) {
  const [query, setQuery] = useState("")
  const [activeIndex, setActiveIndex] = useState(0)
  const inputRef = useRef<HTMLInputElement>(null)

  const { sections, flatItems } = useMemo(() => {
    const needle = query.trim().toLowerCase()
    const matched =
      needle === ""
        ? items
        : items.filter(
            (item) =>
              item.label.toLowerCase().includes(needle) ||
              (item.subtitle?.toLowerCase().includes(needle) ?? false) ||
              (item.group?.toLowerCase().includes(needle) ?? false) ||
              (item.hint?.toLowerCase().includes(needle) ?? false),
          )

    const grouped = new Map<string, CommandItem[]>()
    for (const item of matched) {
      const sectionName = item.group ?? item.hint ?? ""
      const bucket = grouped.get(sectionName)
      if (bucket) {
        bucket.push(item)
      } else {
        grouped.set(sectionName, [item])
      }
    }

    const builtSections: CommandSection[] = []
    const builtFlat: CommandItem[] = []
    for (const [name, sectionItems] of grouped.entries()) {
      builtSections.push({
        name,
        startIndex: builtFlat.length,
        items: sectionItems,
      })
      builtFlat.push(...sectionItems)
    }

    return { sections: builtSections, flatItems: builtFlat }
  }, [items, query])

  useEffect(() => {
    if (open) {
      setQuery("")
      setActiveIndex(0)
      inputRef.current?.focus()
    }
  }, [open])

  if (!open) {
    return null
  }

  return (
    // biome-ignore lint/a11y/noStaticElementInteractions: palette backdrop
    <div
      className="fixed inset-0 z-50 flex items-start justify-center bg-black/15 pt-[14vh] dark:bg-black/35"
      data-testid="command-menu-backdrop"
      onMouseDown={(event) => {
        if (event.target === event.currentTarget) {
          onClose()
        }
      }}
      role="presentation"
    >
      <div
        aria-modal="true"
        className="w-[540px] max-w-[92vw] overflow-hidden rounded-[14px] bg-surface shadow-[var(--shadow-popover)]"
        onKeyDown={(event) => {
          // CJK IME guard (Red Line #6): an IME selection Enter must
          // never run a command or close the palette.
          if (isImeCompositionKey(event)) {
            return
          }
          if (event.key === "Escape") {
            event.preventDefault()
            onClose()
            return
          }
          if (event.key === "Tab") {
            event.preventDefault()
            if (sections.length > 1) {
              let currentSectionIdx = 0
              for (let i = sections.length - 1; i >= 0; i -= 1) {
                const sec = sections[i]
                if (sec && activeIndex >= sec.startIndex) {
                  currentSectionIdx = i
                  break
                }
              }
              const step = event.shiftKey ? -1 : 1
              const nextSectionIdx =
                (currentSectionIdx + step + sections.length) % sections.length
              const nextSection = sections[nextSectionIdx]
              if (nextSection) {
                setActiveIndex(nextSection.startIndex)
              }
            }
            return
          }
          if (event.key === "ArrowDown") {
            event.preventDefault()
            if (flatItems.length > 0) {
              setActiveIndex((i) => Math.min(i + 1, flatItems.length - 1))
            }
            return
          }
          if (event.key === "ArrowUp") {
            event.preventDefault()
            setActiveIndex((i) => Math.max(i - 1, 0))
            return
          }
          if (event.key === "Enter") {
            event.preventDefault()
            const item = flatItems[activeIndex]
            if (item) {
              onClose()
              item.run()
            }
          }
        }}
        role="dialog"
      >
        <div className="flex items-center gap-2.5 border-b border-hairline px-3.5">
          <svg
            aria-hidden="true"
            className="h-4 w-4 shrink-0 text-ink-muted"
            fill="none"
            viewBox="0 0 16 16"
          >
            <circle
              cx="7.25"
              cy="7.25"
              r="4.75"
              stroke="currentColor"
              strokeWidth="1.4"
            />
            <path
              d="M10.75 10.75L13.75 13.75"
              stroke="currentColor"
              strokeLinecap="round"
              strokeWidth="1.4"
            />
          </svg>
          <input
            className="h-11 flex-1 bg-transparent text-[14px] text-ink-primary outline-none placeholder:text-ink-placeholder"
            data-bare-input=""
            onChange={(event) => {
              setQuery(event.target.value)
              setActiveIndex(0)
            }}
            placeholder={placeholder}
            ref={inputRef}
            value={query}
          />
          <kbd className="inline-flex h-5 min-w-5 shrink-0 items-center justify-center rounded-[5px] bg-tray px-1.5 font-mono text-[11px] text-ink-muted shadow-hairline">
            ↵
          </kbd>
        </div>

        <div className="max-h-[340px] overflow-y-auto px-2 py-2">
          {flatItems.length === 0 ? (
            <div className="px-2.5 py-6 text-center text-[13px] text-ink-muted">
              {emptyText}
            </div>
          ) : (
            sections.map((section, sectionIdx) => (
              <div
                className={sectionIdx > 0 ? "mt-2.5" : undefined}
                data-section={section.name || undefined}
                key={section.name || "__default"}
              >
                {section.name !== "" ? (
                  <div className="px-2 pb-1 text-[10.5px] font-medium uppercase tracking-[0.06em] text-ink-muted">
                    {section.name}
                  </div>
                ) : null}
                <div className="flex flex-col gap-0.5">
                  {section.items.map((item, offset) => {
                    const index = section.startIndex + offset
                    const active = index === activeIndex
                    const showHint =
                      (!item.shortcut || item.shortcut.length === 0) &&
                      Boolean(item.hint) &&
                      item.hint !== section.name

                    return (
                      <button
                        className={`flex w-full cursor-pointer items-center justify-between gap-3 rounded-[var(--r-sm)] px-2 py-1.5 text-left text-[13px] transition-colors duration-[var(--t-fast)] ${
                          active
                            ? "bg-hover text-ink-primary"
                            : "text-ink-primary hover:bg-hover"
                        }`}
                        data-active={active || undefined}
                        data-command-id={item.id}
                        key={item.id}
                        onClick={() => {
                          onClose()
                          item.run()
                        }}
                        onMouseEnter={() => setActiveIndex(index)}
                        type="button"
                      >
                        <span className="flex min-w-0 items-center gap-2.5">
                          {item.icon ? (
                            <span className="inline-flex h-4 w-4 shrink-0 items-center justify-center text-ink-secondary">
                              {item.icon}
                            </span>
                          ) : null}
                          <span className="flex min-w-0 items-baseline gap-2 truncate">
                            <span className="truncate font-medium text-ink-primary">
                              {item.label}
                            </span>
                            {item.subtitle ? (
                              <span className="truncate text-[12.5px] text-ink-muted">
                                {item.subtitle}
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
                        ) : showHint ? (
                          <span className="ml-3 shrink-0 text-[11px] text-ink-muted">
                            {item.hint}
                          </span>
                        ) : null}
                      </button>
                    )
                  })}
                </div>
              </div>
            ))
          )}
        </div>

        <div className="flex items-center justify-between border-t border-hairline bg-tray px-3.5 py-2 text-[11.5px] text-ink-muted">
          <div>{renderKeycapHint(footerLeft)}</div>
          <div>{renderKeycapHint(footerRight)}</div>
        </div>
      </div>
    </div>
  )
}
