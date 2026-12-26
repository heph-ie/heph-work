import {
  type CSSProperties,
  type KeyboardEvent,
  type ReactNode,
  useCallback,
  useEffect,
  useId,
  useLayoutEffect,
  useRef,
  useState,
} from "react"
import { createPortal } from "react-dom"
import { isImeCompositionKey } from "../lib/ime.js"

export interface SelectOption<T extends string = string> {
  value: T
  label: string
  description?: string
  icon?: ReactNode
  disabled?: boolean
}

export interface SelectProps<T extends string = string> {
  value: T
  options: readonly SelectOption<T>[]
  onChange: (next: T) => void
  ariaLabel?: string
  placeholder?: string
  disabled?: boolean
  variant?: "field" | "ghost" | "subtle"
  size?: "sm" | "md"
  align?: "left" | "right"
  placement?: "bottom" | "top"
  className?: string
  triggerClassName?: string
  testId?: string
  title?: string
}

const VARIANT_CLASSES: Record<NonNullable<SelectProps["variant"]>, string> = {
  field:
    "bg-surface text-ink-primary shadow-hairline hover:shadow-[var(--shadow-button-hover)]",
  ghost:
    "bg-transparent text-ink-secondary hover:bg-hover hover:text-ink-primary",
  subtle: "bg-subtle text-ink-primary hover:bg-hover",
}

const SIZE_CLASSES: Record<NonNullable<SelectProps["size"]>, string> = {
  sm: "h-6 px-2 text-[12px] rounded-[var(--r-sm)] gap-1.5",
  md: "h-8 px-2.5 text-[13px] rounded-[var(--r-sm)] gap-2",
}

function findNextEnabledIndex<T extends string>(
  options: readonly SelectOption<T>[],
  from: number,
  step: 1 | -1,
): number {
  const len = options.length
  if (len === 0) {
    return -1
  }
  for (let offset = 1; offset <= len; offset += 1) {
    const idx = (from + step * offset + len) % len
    if (!options[idx]?.disabled) {
      return idx
    }
  }
  return -1
}

function findInitialActiveIndex<T extends string>(
  options: readonly SelectOption<T>[],
  value: T,
): number {
  const selectedIdx = options.findIndex(
    (option) => option.value === value && !option.disabled,
  )
  if (selectedIdx !== -1) {
    return selectedIdx
  }
  return options.findIndex((option) => !option.disabled)
}

/**
 * Select: crisp hairline/ghost/subtle trigger,
 * floating 0.5px popover listbox with active highlight, checkmark,
 * optional 2-line description, keyboard navigation, type-ahead, and
 * CJK IME Enter guard.
 */
export function Select<T extends string = string>({
  value,
  options,
  onChange,
  ariaLabel,
  placeholder = "Select…",
  disabled = false,
  variant = "field",
  size = "md",
  align = "left",
  placement = "bottom",
  className = "",
  triggerClassName = "",
  testId,
  title,
}: SelectProps<T>) {
  const [open, setOpen] = useState(false)
  const [activeIndex, setActiveIndex] = useState(() =>
    findInitialActiveIndex(options, value),
  )
  const containerRef = useRef<HTMLDivElement>(null)
  const triggerRef = useRef<HTMLButtonElement>(null)
  const listboxRef = useRef<HTMLDivElement>(null)
  const [menuStyle, setMenuStyle] = useState<CSSProperties | null>(null)
  const typeaheadRef = useRef("")
  const typeaheadTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null)
  const listboxId = useId()

  const selectedOption = options.find((option) => option.value === value)

  const closeMenu = useCallback((refocusTrigger = false) => {
    setOpen(false)
    if (refocusTrigger) {
      triggerRef.current?.focus()
    }
  }, [])

  const openMenu = useCallback(
    (initialIdx?: number) => {
      if (disabled) {
        return
      }
      const nextIdx =
        initialIdx !== undefined
          ? initialIdx
          : findInitialActiveIndex(options, value)
      setActiveIndex(nextIdx)
      setOpen(true)
    },
    [disabled, options, value],
  )

  const selectOption = useCallback(
    (option: SelectOption<T> | undefined) => {
      if (!option || option.disabled) {
        return
      }
      if (option.value !== value) {
        onChange(option.value)
      }
      closeMenu(true)
    },
    [closeMenu, onChange, value],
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
      const minW = Math.max(rect.width, 180)
      const menuH = Math.min(listboxRef.current?.offsetHeight ?? 220, 260)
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
  }, [align, open, placement])

  useEffect(() => {
    if (!open) {
      return
    }
    function handleOutsideMouseDown(event: MouseEvent) {
      const target = event.target as Node
      if (
        !containerRef.current?.contains(target) &&
        !listboxRef.current?.contains(target)
      ) {
        setOpen(false)
      }
    }
    document.addEventListener("mousedown", handleOutsideMouseDown)
    return () => {
      document.removeEventListener("mousedown", handleOutsideMouseDown)
    }
  }, [open])

  useEffect(() => {
    return () => {
      if (typeaheadTimerRef.current !== null) {
        clearTimeout(typeaheadTimerRef.current)
      }
    }
  }, [])

  const handleTypeAhead = useCallback(
    (char: string) => {
      if (typeaheadTimerRef.current !== null) {
        clearTimeout(typeaheadTimerRef.current)
      }
      typeaheadRef.current += char.toLowerCase()
      const query = typeaheadRef.current
      typeaheadTimerRef.current = setTimeout(() => {
        typeaheadRef.current = ""
        typeaheadTimerRef.current = null
      }, 500)

      const matchIdx = options.findIndex(
        (option) =>
          !option.disabled && option.label.toLowerCase().startsWith(query),
      )
      if (matchIdx !== -1) {
        if (!open) {
          openMenu(matchIdx)
        } else {
          setActiveIndex(matchIdx)
        }
      }
    },
    [open, openMenu, options],
  )

  const handleKeyDown = (event: KeyboardEvent<HTMLButtonElement>) => {
    if (isImeCompositionKey(event)) {
      return
    }
    if (disabled) {
      return
    }

    if (!open) {
      if (
        event.key === "ArrowDown" ||
        event.key === "ArrowUp" ||
        event.key === "Enter" ||
        event.key === " "
      ) {
        event.preventDefault()
        openMenu()
        return
      }
      if (
        event.key.length === 1 &&
        !event.ctrlKey &&
        !event.metaKey &&
        !event.altKey
      ) {
        event.preventDefault()
        handleTypeAhead(event.key)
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
      setActiveIndex((prev) => findNextEnabledIndex(options, prev, 1))
      return
    }
    if (event.key === "ArrowUp") {
      event.preventDefault()
      setActiveIndex((prev) =>
        findNextEnabledIndex(options, prev === -1 ? options.length : prev, -1),
      )
      return
    }
    if (event.key === "Home") {
      event.preventDefault()
      setActiveIndex(options.findIndex((option) => !option.disabled))
      return
    }
    if (event.key === "End") {
      event.preventDefault()
      for (let i = options.length - 1; i >= 0; i -= 1) {
        if (!options[i]?.disabled) {
          setActiveIndex(i)
          break
        }
      }
      return
    }
    if (event.key === "Enter" || event.key === " ") {
      event.preventDefault()
      selectOption(options[activeIndex])
      return
    }
    if (
      event.key.length === 1 &&
      !event.ctrlKey &&
      !event.metaKey &&
      !event.altKey
    ) {
      event.preventDefault()
      handleTypeAhead(event.key)
    }
  }

  const listboxNode = open ? (
    <div
      aria-label={ariaLabel}
      className="max-h-[260px] overflow-y-auto rounded-[var(--r-md)] border border-hairline bg-surface p-1 shadow-[var(--shadow-popover)]"
      id={listboxId}
      ref={listboxRef}
      role="listbox"
      style={
        menuStyle ?? {
          position: "fixed",
          top: -9999,
          left: -9999,
          zIndex: 60,
        }
      }
    >
      {options.map((option, index) => {
        const isSelected = option.value === value
        const isActive = index === activeIndex
        return (
          <div
            aria-disabled={option.disabled || undefined}
            aria-selected={isSelected}
            className={`flex cursor-pointer select-none items-start justify-between gap-2 rounded-[var(--r-sm)] px-2 py-1.5 text-left transition-colors duration-[var(--t-fast)] ${
              option.disabled
                ? "cursor-not-allowed opacity-45"
                : isActive
                  ? "bg-hover text-ink-primary"
                  : "text-ink-primary hover:bg-hover"
            }`}
            data-active={isActive || undefined}
            data-value={option.value}
            key={option.value}
            onClick={() => selectOption(option)}
            onKeyDown={(event) => {
              if (event.key === "Enter" || event.key === " ") {
                event.preventDefault()
                selectOption(option)
              }
            }}
            onMouseDown={(event) => {
              event.preventDefault()
            }}
            onMouseEnter={() => {
              if (!option.disabled) {
                setActiveIndex(index)
              }
            }}
            role="option"
            tabIndex={-1}
          >
            <span className="flex min-w-0 items-start gap-2">
              {option.icon ? (
                <span className="mt-0.5 inline-flex shrink-0 items-center text-ink-secondary">
                  {option.icon}
                </span>
              ) : null}
              <span className="min-w-0">
                <span className="block truncate text-[13px] font-medium leading-snug text-ink-primary">
                  {option.label}
                </span>
                {option.description ? (
                  <span className="mt-0.5 line-clamp-2 block text-[11.5px] leading-snug text-ink-muted">
                    {option.description}
                  </span>
                ) : null}
              </span>
            </span>
            {isSelected ? (
              <svg
                aria-hidden="true"
                className="mt-0.5 h-3.5 w-3.5 shrink-0 text-ink-primary"
                fill="none"
                viewBox="0 0 16 16"
              >
                <path
                  d="M3.5 8.5L6.5 11.5L12.5 4.75"
                  stroke="currentColor"
                  strokeLinecap="round"
                  strokeLinejoin="round"
                  strokeWidth="1.6"
                />
              </svg>
            ) : null}
          </div>
        )
      })}
    </div>
  ) : null

  return (
    <div
      className={`relative inline-flex ${className}`}
      data-placement={placement}
      data-variant={variant}
      ref={containerRef}
    >
      <button
        aria-controls={open ? listboxId : undefined}
        aria-expanded={open}
        aria-haspopup="listbox"
        aria-label={ariaLabel}
        className={`inline-flex w-full cursor-pointer select-none items-center justify-between whitespace-nowrap font-medium leading-none transition-all duration-[var(--t-fast)] disabled:cursor-not-allowed disabled:opacity-45 ${VARIANT_CLASSES[variant]} ${SIZE_CLASSES[size]} ${triggerClassName}`}
        data-testid={testId}
        data-value={value}
        disabled={disabled}
        onClick={() => {
          if (open) {
            closeMenu(false)
          } else {
            openMenu()
          }
        }}
        onKeyDown={handleKeyDown}
        ref={triggerRef}
        role="combobox"
        title={title}
        type="button"
      >
        <span className="inline-flex min-w-0 items-center gap-1.5 truncate">
          {selectedOption?.icon ? (
            <span className="inline-flex shrink-0 items-center text-ink-secondary">
              {selectedOption.icon}
            </span>
          ) : null}
          <span
            className={`truncate ${
              selectedOption ? "" : "text-ink-placeholder"
            }`}
          >
            {selectedOption ? selectedOption.label : placeholder}
          </span>
        </span>
        <svg
          aria-hidden="true"
          className={`h-3.5 w-3.5 shrink-0 text-ink-muted transition-transform duration-[var(--t-fast)] ${
            open ? "rotate-180" : ""
          }`}
          fill="none"
          viewBox="0 0 16 16"
        >
          <path
            d="M4.25 6.25L8 10L11.75 6.25"
            stroke="currentColor"
            strokeLinecap="round"
            strokeLinejoin="round"
            strokeWidth="1.4"
          />
        </svg>
      </button>

      {listboxNode !== null
        ? typeof document !== "undefined"
          ? createPortal(listboxNode, document.body)
          : listboxNode
        : null}
    </div>
  )
}
