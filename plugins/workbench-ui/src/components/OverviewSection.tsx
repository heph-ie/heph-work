import { ChevronDown } from "lucide-react"
import type { ReactNode } from "react"

export const overviewLink =
  "flex min-w-0 w-full cursor-pointer items-center gap-2 rounded-md px-1 py-1.5 text-left hover:bg-hover hover:text-ink-primary"
export function Section({
  title,
  count,
  action,
  children,
}: {
  title: string
  action?: ReactNode
  count?: string | number
  children: ReactNode
}) {
  return (
    <details
      open
      className="group py-3 shadow-[inset_0_0.5px_var(--border-hairline)]"
    >
      <summary className="flex cursor-pointer items-center gap-1 py-1 text-compact font-medium text-ink-primary">
        <ChevronDown
          aria-hidden
          size={14}
          className="-rotate-90 group-open:rotate-0"
        />
        {title}
        <span className="ml-auto text-xs tabular-nums text-ink-muted">
          {count}
        </span>
        {action}
      </summary>
      {children}
    </details>
  )
}
