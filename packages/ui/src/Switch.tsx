export interface SwitchProps {
  checked: boolean
  onChange: (next: boolean) => void
  disabled?: boolean
  ariaLabel?: string
  size?: "sm" | "md"
  testId?: string
  className?: string
}

/**
 * Switch: Morandi violet active track with crisp
 * white circular thumb and hairline pill shadow.
 */
export function Switch({
  checked,
  onChange,
  disabled = false,
  ariaLabel,
  size = "md",
  testId,
  className = "",
}: SwitchProps) {
  const trackSize = size === "sm" ? "h-4 w-7" : "h-5 w-9"
  const thumbSize = size === "sm" ? "h-3 w-3" : "h-4 w-4"
  const thumbTranslate =
    size === "sm"
      ? checked
        ? "translate-x-3"
        : "translate-x-0"
      : checked
        ? "translate-x-4"
        : "translate-x-0"

  return (
    <button
      aria-checked={checked}
      aria-label={ariaLabel}
      className={`inline-flex shrink-0 cursor-pointer items-center rounded-full p-0.5 transition-colors duration-[var(--t-fast)] disabled:cursor-not-allowed disabled:opacity-45 ${trackSize} ${
        checked ? "bg-accent" : "bg-border-strong"
      } ${className}`}
      data-size={size}
      data-testid={testId}
      disabled={disabled}
      onClick={() => {
        if (!disabled) {
          onChange(!checked)
        }
      }}
      role="switch"
      type="button"
    >
      <span
        className={`pointer-events-none block rounded-full bg-[var(--switch-thumb)] shadow-pill transition-transform duration-[var(--t-fast)] ease-[var(--ease-out)] ${thumbSize} ${thumbTranslate}`}
      />
    </button>
  )
}
