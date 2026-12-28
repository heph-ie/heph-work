import { Search } from "lucide-react"
import { type ReactNode, useEffect, useMemo, useRef, useState } from "react"
import { isImeCompositionKey } from "./ime.js"
import { Kbd } from "./patterns.js"

export interface CommandItem {
  id: string
  label: string
  hint?: string
  group?: string
  subtitle?: string
  icon?: ReactNode
  shortcut?: string[]
  disabled?: boolean
  run: () => void
}

interface CommandSection {
  name: string
  startIndex: number
  items: readonly CommandItem[]
}

function findActiveIndex(
  items: readonly CommandItem[],
  id: string | undefined,
  previous: number,
) {
  let closest = -1
  for (const [index, item] of items.entries()) {
    if (item.disabled) continue
    if (item.id === id) return index
    if (
      closest < 0 ||
      Math.abs(index - previous) < Math.abs(closest - previous)
    )
      closest = index
  }
  return closest
}

function renderKeycapHint(text: string): ReactNode {
  if (text.startsWith("Tab ")) {
    return (
      <span className="inline-flex items-center gap-1.5">
        <Kbd>Tab</Kbd>
        <span>{text.slice(4)}</span>
      </span>
    )
  }
  if (text.startsWith("⌘ K ")) {
    return (
      <span className="inline-flex items-center gap-1">
        <Kbd>⌘</Kbd>
        <Kbd>K</Kbd>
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
  const [activeId, setActiveId] = useState<string>()
  const previousIndex = useRef(0)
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

  const enabled = flatItems.filter((item) => !item.disabled)
  const activeIndex = findActiveIndex(
    flatItems,
    activeId,
    previousIndex.current,
  )
  const resolvedId = flatItems[activeIndex]?.id

  useEffect(() => {
    if (open) inputRef.current?.focus()
    else setQuery("")
  }, [open])
  useEffect(() => {
    previousIndex.current = open ? Math.max(0, activeIndex) : 0
    setActiveId(open ? resolvedId : undefined)
  }, [open, activeIndex, resolvedId])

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
        className="w-[540px] max-w-[92vw] overflow-hidden rounded-[var(--r-sheet)] bg-surface shadow-[var(--shadow-popover)]"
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
              for (let jump = 1; jump < sections.length; jump++) {
                const nextSectionIdx =
                  (currentSectionIdx + step * jump + sections.length) %
                  sections.length
                const nextSection = sections[nextSectionIdx]
                const next = nextSection?.items.find((item) => !item.disabled)
                if (next) {
                  setActiveId(next.id)
                  break
                }
              }
            }
            return
          }
          if (event.key === "ArrowDown" || event.key === "ArrowUp") {
            event.preventDefault()
            const index = enabled.findIndex((item) => item.id === resolvedId)
            const next = enabled[index + (event.key === "ArrowDown" ? 1 : -1)]
            if (next) setActiveId(next.id)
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
          <Search
            aria-hidden
            className="h-4 w-4 shrink-0 text-ink-muted"
            size={16}
            strokeWidth={1.75}
          />
          <input
            className="h-11 flex-1 bg-transparent text-body text-ink-primary outline-none placeholder:text-ink-placeholder"
            data-bare-input=""
            onChange={(event) => {
              setQuery(event.target.value)
            }}
            placeholder={placeholder}
            ref={inputRef}
            value={query}
          />
          <Kbd>↵</Kbd>
        </div>

        <div className="max-h-[340px] overflow-y-auto px-2 py-2">
          {flatItems.length === 0 ? (
            <div className="px-2.5 py-6 text-center text-ui text-ink-muted">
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
                  <div className="px-2 pb-1 text-caption font-medium uppercase tracking-[0.06em] text-ink-muted">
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
                        className={`flex w-full cursor-pointer items-center justify-between gap-3 rounded-[var(--r-sm)] px-2 py-1.5 text-left text-ui transition-colors duration-[var(--t-fast)] ${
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
                        disabled={item.disabled}
                        onMouseEnter={() => {
                          if (!item.disabled) setActiveId(item.id)
                        }}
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
                              <span className="truncate text-label text-ink-muted">
                                {item.subtitle}
                              </span>
                            ) : null}
                          </span>
                        </span>
                        {item.shortcut && item.shortcut.length > 0 ? (
                          <span className="ml-2 inline-flex shrink-0 items-center gap-0.5">
                            {item.shortcut.map((key) => (
                              <Kbd key={key}>{key}</Kbd>
                            ))}
                          </span>
                        ) : showHint ? (
                          <span className="ml-3 shrink-0 text-caption text-ink-muted">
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

        <div className="flex items-center justify-between border-t border-hairline bg-tray px-3.5 py-2 text-caption text-ink-muted">
          <div>{renderKeycapHint(footerLeft)}</div>
          <div>{renderKeycapHint(footerRight)}</div>
        </div>
      </div>
    </div>
  )
}
