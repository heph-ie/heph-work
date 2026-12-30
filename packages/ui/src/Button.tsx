import type { LucideIcon } from "lucide-react"
import type { ButtonHTMLAttributes, ReactNode } from "react"

export type ButtonVariant =
  | "primary" // Morandi violet accent
  | "ink" // ink-black / paper-white
  | "secondary" // surface + hairline shadow
  | "tonal" // accent soft background
  | "tonal-teal"
  | "tonal-sage"
  | "tonal-warn"
  | "ghost"
  | "destructive" // Morandi rose

export interface ButtonProps
  extends Omit<ButtonHTMLAttributes<HTMLButtonElement>, "className"> {
  variant?: ButtonVariant
  size?: "sm" | "md" | "lg" | "icon" | "icon-sm"
  /** Shows the shimmer/morph loading state and disables the button. */
  loading?: boolean
  className?: string
  children?: ReactNode
}

const VARIANT_CLASSES: Record<ButtonVariant, string> = {
  primary:
    "border border-accent bg-accent text-accent-fg shadow-[inset_0_1px_0_rgba(255,255,255,0.16),0_1px_1px_rgba(0,0,0,0.06)] hover:bg-accent-hover active:shadow-none disabled:opacity-45 disabled:shadow-none",
  ink: "border border-transparent bg-[var(--btn-ink-bg)] text-[var(--btn-ink-fg)] hover:bg-[var(--btn-ink-hover)] disabled:opacity-45",
  secondary:
    "border border-[var(--border-strong)] bg-surface text-ink-primary shadow-button hover:bg-hover active:shadow-none disabled:opacity-45 disabled:shadow-none",
  tonal:
    "border border-transparent bg-accent-soft text-accent-text hover:bg-[rgba(104,103,137,0.20)] disabled:opacity-45",
  "tonal-teal":
    "border border-transparent bg-status-run text-status-run-fg hover:brightness-95 disabled:opacity-45",
  "tonal-sage":
    "border border-transparent bg-status-done text-status-done-fg hover:brightness-95 disabled:opacity-45",
  "tonal-warn":
    "border border-transparent bg-status-warn text-status-warn-fg hover:brightness-95 disabled:opacity-45",
  ghost:
    "border border-transparent bg-transparent text-ink-secondary hover:bg-hover hover:text-ink-primary disabled:opacity-45",
  destructive:
    "border border-transparent bg-[var(--status-fail-bg)] text-[var(--status-fail-fg)] hover:bg-[var(--status-fail-bg-hover)] disabled:opacity-45",
}

const SIZE_CLASSES: Record<NonNullable<ButtonProps["size"]>, string> = {
  sm: "h-7 px-2.5 text-ui rounded-[var(--r-sm)] gap-1.5",
  md: "h-8 px-3 text-ui rounded-[var(--r-sm)] gap-1.5",
  lg: "h-9 px-4 text-body rounded-[var(--r-sm)] gap-2",
  icon: "h-8 w-8 rounded-[var(--r-sm)]",
  "icon-sm": "h-7 w-7 rounded-[var(--r-sm)]",
}

/**
 * Button: 6px radius, 0.5px hairline shadows,
 * subtle specular highlight on accent, press scale feedback, shimmer
 * loading state.
 */
export function Button({
  variant = "secondary",
  size = "md",
  loading = false,
  className = "",
  children,
  type = "button",
  disabled,
  ...rest
}: ButtonProps) {
  return (
    <button
      {...rest}
      className={`inline-flex shrink-0 cursor-pointer select-none items-center justify-center whitespace-nowrap font-medium leading-none transition-[background-color,border-color,color,box-shadow,transform] duration-[var(--t-fast)] active:not-disabled:scale-[0.98] disabled:cursor-not-allowed ${VARIANT_CLASSES[variant]} ${SIZE_CLASSES[size]} ${className}`}
      data-loading={loading || undefined}
      disabled={disabled || loading}
      type={type}
    >
      <span className="relative inline-flex items-center gap-1.5 overflow-hidden">
        <span
          className={`inline-flex items-center gap-1.5${
            loading ? " animate-[heph-morph_0.9s_ease-in-out_infinite]" : ""
          }`}
        >
          {children}
        </span>
        {loading ? (
          <span className="pointer-events-none absolute inset-0 animate-[heph-shimmer_1.2s_linear_infinite] bg-gradient-to-r from-transparent via-white/35 to-transparent" />
        ) : null}
      </span>
    </button>
  )
}

export interface IconButtonProps extends Omit<ButtonProps, "size"> {
  "aria-label": string
  size?: "icon" | "icon-sm"
}

export function IconButton({ size = "icon", ...props }: IconButtonProps) {
  return <Button size={size} {...props} />
}

export function IconAction({
  label,
  icon: Icon,
  run,
  disabled,
  expanded,
}: {
  label: string
  icon: LucideIcon
  run: () => void
  disabled?: boolean
  expanded?: boolean
}) {
  return (
    <IconButton
      size="icon-sm"
      variant="ghost"
      title={label}
      aria-label={label}
      aria-expanded={expanded}
      disabled={disabled}
      onClick={run}
    >
      <Icon size={15} aria-hidden />
    </IconButton>
  )
}
