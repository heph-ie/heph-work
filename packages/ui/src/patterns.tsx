import {
  type ComponentPropsWithRef,
  createContext,
  type KeyboardEventHandler,
  type ReactNode,
  useContext,
  useId,
} from "react"
import { isImeCompositionKey } from "./ime.js"

export interface FieldProps {
  label: ReactNode
  htmlFor?: string
  description?: ReactNode
  error?: ReactNode
  required?: boolean
  children: ReactNode
  className?: string
}

const FieldContext = createContext<{
  id: string
  describedBy: string
  invalid: boolean
  required?: boolean
} | null>(null)

export function Field({
  label,
  htmlFor,
  description,
  error,
  required,
  children,
  className = "",
}: FieldProps) {
  const generated = useId()
  const id = htmlFor ?? generated
  const hint = description ? `${id}-hint` : undefined
  const warning = error ? `${id}-error` : undefined
  const describedBy = [hint, warning].filter(Boolean).join(" ")
  return (
    <div
      className={`grid min-w-0 gap-1.5 text-[length:var(--text-label)] ${className}`}
    >
      <label htmlFor={id} className="font-medium text-ink-primary">
        {label}
        {required && (
          <span aria-hidden="true" className="ml-1 text-status-fail-fg">
            *
          </span>
        )}
      </label>
      <FieldContext
        value={{ id, describedBy, invalid: Boolean(error), required }}
      >
        {children}
      </FieldContext>
      {hint && (
        <div id={hint} className="text-ink-secondary">
          {description}
        </div>
      )}
      {warning && (
        <div role="alert" id={warning} className="text-status-fail-fg">
          {error}
        </div>
      )}
    </div>
  )
}

interface TextControlProps<T extends HTMLElement> {
  error?: boolean | string
  onEnter?: KeyboardEventHandler<T>
}

function useTextControl<T extends HTMLInputElement | HTMLTextAreaElement>(
  props: TextControlProps<T> & {
    id?: string
    required?: boolean
    "aria-describedby"?: string
    "aria-invalid"?: ComponentPropsWithRef<"input">["aria-invalid"]
    onKeyDown?: KeyboardEventHandler<T>
  },
) {
  const field = useContext(FieldContext)
  const describedBy = [props["aria-describedby"], field?.describedBy]
    .filter(Boolean)
    .join(" ")
  const onKeyDown: KeyboardEventHandler<T> = (event) => {
    if (isImeCompositionKey(event)) {
      event.stopPropagation()
      return
    }
    props.onKeyDown?.(event)
    if (!event.defaultPrevented && event.key === "Enter") props.onEnter?.(event)
  }
  return {
    id: props.id ?? field?.id,
    required: props.required ?? field?.required,
    "aria-describedby": describedBy || undefined,
    "aria-invalid":
      props["aria-invalid"] ??
      (Boolean(props.error) || field?.invalid || undefined),
    onKeyDown,
  }
}

const controlStyle =
  "w-full min-w-0 rounded-[var(--r-sm)] bg-surface px-2.5 text-ink-primary shadow-hairline placeholder:text-ink-muted focus:outline-2 focus:outline-focus-ring aria-invalid:outline aria-invalid:outline-status-fail-fg disabled:cursor-not-allowed disabled:opacity-50"

export type InputProps = Omit<ComponentPropsWithRef<"input">, "size"> &
  TextControlProps<HTMLInputElement> & { size?: "sm" | "md" }

export function Input({
  size = "md",
  className = "",
  error,
  onEnter,
  ...props
}: InputProps) {
  const control = useTextControl<HTMLInputElement>({ ...props, error, onEnter })
  const sizing =
    size === "sm"
      ? "h-7 text-[length:var(--text-label)]"
      : "h-8 text-[length:var(--text-ui)]"
  return (
    <input
      {...props}
      {...control}
      className={`${controlStyle} ${sizing} ${className}`}
    />
  )
}

export type TextareaProps = ComponentPropsWithRef<"textarea"> &
  TextControlProps<HTMLTextAreaElement> & { mono?: boolean }

export function Textarea({
  mono,
  className = "",
  error,
  onEnter,
  ...props
}: TextareaProps) {
  const control = useTextControl<HTMLTextAreaElement>({
    ...props,
    error,
    onEnter,
  })
  const font = mono
    ? "font-mono text-[length:var(--text-mono)]"
    : "text-[length:var(--text-ui)]"
  return (
    <textarea
      rows={4}
      {...props}
      {...control}
      className={`${controlStyle} resize-y py-2 ${font} ${className}`}
    />
  )
}

export function SurfaceCard({
  className = "",
  ...props
}: ComponentPropsWithRef<"div">) {
  return (
    <div
      {...props}
      className={`rounded-[var(--r-lg)] bg-surface shadow-hairline ${className}`}
    />
  )
}

export interface PageHeaderProps {
  title: ReactNode
  subtitle?: ReactNode
  actions?: ReactNode
}

export function PageHeader({ title, subtitle, actions }: PageHeaderProps) {
  return (
    <header className="flex min-h-9 flex-wrap items-start justify-between gap-3">
      <div className="min-w-0">
        <h1 className="text-[length:var(--text-title)] font-semibold leading-7 text-ink-primary">
          {title}
        </h1>
        {subtitle && (
          <div className="mt-1 text-[length:var(--text-ui)] text-ink-secondary">
            {subtitle}
          </div>
        )}
      </div>
      {actions && <div className="flex items-center gap-2">{actions}</div>}
    </header>
  )
}

export interface SettingsPageProps extends PageHeaderProps {
  layout?: "form" | "wide" | "split"
  children: ReactNode
  className?: string
}

const widths = {
  form: "max-w-[760px]",
  wide: "max-w-[880px]",
  split: "max-w-[1040px]",
}

export function SettingsPage({
  layout = "form",
  children,
  className = "",
  ...header
}: SettingsPageProps) {
  return (
    <section
      data-layout={layout}
      className={`h-full min-h-0 min-w-0 overflow-auto px-[clamp(1rem,4%,2rem)] py-6 ${className}`}
    >
      <div className={`mx-auto flex w-full flex-col gap-5 ${widths[layout]}`}>
        <PageHeader {...header} />
        {children}
      </div>
    </section>
  )
}

export interface SettingsCardProps {
  title?: ReactNode
  description?: ReactNode
  actions?: ReactNode
  className?: string
  children: ReactNode
}

export function SettingsCard({
  title,
  description,
  actions,
  children,
  className = "",
}: SettingsCardProps) {
  return (
    <SurfaceCard
      className={`@container/settings min-w-0 divide-y-[0.5px] divide-hairline ${className}`}
    >
      {(title || description || actions) && (
        <header className="flex flex-wrap items-center gap-2 px-4 py-3">
          <div className="min-w-0 flex-auto">
            {title && (
              <h2 className="font-medium text-[length:var(--text-subtitle)] text-ink-primary">
                {title}
              </h2>
            )}
            {description && (
              <div className="text-[length:var(--text-label)] text-ink-secondary">
                {description}
              </div>
            )}
          </div>
          {actions && (
            <div className="ml-auto flex min-w-0 flex-wrap items-center gap-2">
              {actions}
            </div>
          )}
        </header>
      )}
      {children}
    </SurfaceCard>
  )
}

export interface SettingsRowProps {
  label: ReactNode
  description?: ReactNode
  layout?: "inline" | "stacked"
  feedback?: ReactNode
  reset?: ReactNode
  disabled?: boolean
  control?: ReactNode
  children?: ReactNode
}

export function SettingsRow({
  label,
  description,
  layout = "inline",
  feedback,
  reset,
  disabled,
  control,
  children,
}: SettingsRowProps) {
  const id = useId()
  const inline = layout === "inline"
  const columns = inline
    ? "@min-[32rem]/settings:grid-cols-[minmax(0,1fr)_auto] @min-[32rem]/settings:items-center @min-[32rem]/settings:gap-6"
    : ""
  const controls = inline
    ? "flex flex-wrap items-center gap-2 @min-[32rem]/settings:max-w-[60cqi] @min-[32rem]/settings:justify-end"
    : "flex w-full flex-col gap-2"
  return (
    <fieldset
      disabled={disabled}
      aria-labelledby={id}
      aria-describedby={feedback ? `${id}-feedback` : undefined}
      className={`grid min-w-0 grid-cols-1 gap-2 px-4 py-3 disabled:opacity-50 ${columns}`}
    >
      <div className="min-w-0 wrap-anywhere">
        <div
          id={id}
          className="font-medium text-[length:var(--text-ui)] text-ink-primary"
        >
          {label}
        </div>
        {description && (
          <div className="mt-0.5 text-[length:var(--text-label)] text-ink-secondary">
            {description}
          </div>
        )}
      </div>
      <div inert={disabled} className={`min-w-0 ${controls}`}>
        {reset}
        {control ?? children}
      </div>
      {feedback && (
        <div
          id={`${id}-feedback`}
          aria-live="polite"
          className={`col-span-full wrap-anywhere text-[length:var(--text-label)] text-ink-secondary ${inline ? "@min-[32rem]/settings:-mt-4 @min-[32rem]/settings:text-end" : ""}`}
        >
          {feedback}
        </div>
      )}
    </fieldset>
  )
}

export interface EmptyStateProps {
  icon?: ReactNode
  title: ReactNode
  description?: ReactNode
  action?: ReactNode
}

export function EmptyState({
  icon,
  title,
  description,
  action,
}: EmptyStateProps) {
  return (
    <div className="flex flex-col items-center justify-center gap-2 p-8 text-center">
      {icon && (
        <span aria-hidden="true" className="text-ink-muted">
          {icon}
        </span>
      )}
      <h2 className="font-medium text-[length:var(--text-subtitle)] text-ink-primary">
        {title}
      </h2>
      {description && (
        <div className="max-w-prose text-[length:var(--text-ui)] text-ink-secondary">
          {description}
        </div>
      )}
      {action && <div className="mt-2">{action}</div>}
    </div>
  )
}

export function Kbd({
  className = "",
  ...props
}: ComponentPropsWithRef<"kbd">) {
  return (
    <kbd
      {...props}
      className={`inline-flex h-4.5 min-w-4.5 items-center justify-center rounded-[var(--r-xs)] bg-surface px-1 font-mono text-[length:var(--text-caption)] text-ink-secondary shadow-hairline ${className}`}
    />
  )
}
