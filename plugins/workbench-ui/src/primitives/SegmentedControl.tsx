import type { ReactNode } from "react"

export interface SegmentedOption<T extends string> {
  value: T
  label: string
  icon?: ReactNode
  count?: number
}

/**
 * Workbench segmented control:
 * - `"pill"` (default): recessed canvas track with hairline surface pill on
 *   the active item, no color — selection is weight, not hue.
 * - `"minimal"`: borderless count-tab style (`All agents 6  Working 3`) with
 *   semibold active emphasis and muted tabular numerals.
 */
export function SegmentedControl<T extends string>({
  options,
  value,
  onChange,
  ariaLabel,
  variant = "pill",
  className = "",
}: {
  options: readonly SegmentedOption<T>[]
  value: T
  onChange: (next: T) => void
  ariaLabel?: string
  variant?: "pill" | "minimal"
  className?: string
}) {
  const trackClass =
    variant === "minimal"
      ? "inline-flex items-center gap-3.5"
      : "inline-flex items-center gap-0.5 rounded-[var(--r-md)] bg-canvas p-0.5"

  return (
    <div
      aria-label={ariaLabel}
      className={`${trackClass} ${className}`}
      data-variant={variant}
      role="tablist"
    >
      {options.map((option) => {
        const active = option.value === value
        const tabClass =
          variant === "minimal"
            ? `inline-flex h-7 cursor-pointer items-center gap-1.5 text-[13px] transition-colors duration-[var(--t-fast)] ${
                active
                  ? "font-semibold text-ink-primary"
                  : "font-medium text-ink-muted hover:text-ink-primary"
              }`
            : `inline-flex h-6 cursor-pointer items-center gap-1.5 rounded-[calc(var(--r-md)-2px)] px-2.5 text-[12px] font-medium transition-all duration-[var(--t-fast)] ${
                active
                  ? "bg-surface text-ink-primary shadow-pill"
                  : "text-ink-muted hover:text-ink-primary"
              }`

        return (
          <button
            aria-selected={active}
            className={tabClass}
            key={option.value}
            onClick={() => onChange(option.value)}
            role="tab"
            type="button"
          >
            {option.icon ? (
              <span className="inline-flex shrink-0 items-center">
                {option.icon}
              </span>
            ) : null}
            <span>{option.label}</span>
            {option.count !== undefined ? (
              <span
                className={`tabular-nums text-ink-muted ${
                  variant === "minimal"
                    ? "text-[12px] font-normal"
                    : "text-[11px] font-normal"
                }`}
              >
                {option.count}
              </span>
            ) : null}
          </button>
        )
      })}
    </div>
  )
}
