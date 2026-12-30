import type { ReactNode } from "react"

export type StatusKind =
  "running" | "needs-you" | "done" | "failed" | "queued" | "idle"

const KIND_CLASS: Record<StatusKind, string> = {
  running: "bg-status-run text-status-run-fg",
  "needs-you": "bg-status-warn text-status-warn-fg",
  done: "bg-status-done text-status-done-fg",
  failed: "bg-status-fail text-status-fail-fg",
  queued: "bg-status-idle text-status-idle-fg",
  idle: "bg-status-idle text-status-idle-fg",
}

const KIND_DOT: Record<StatusKind, string> = {
  running: "var(--status-run-dot)",
  "needs-you": "var(--status-warn-dot)",
  done: "var(--status-done-dot)",
  failed: "var(--status-fail-dot)",
  queued: "var(--status-idle-dot)",
  idle: "var(--status-idle-dot)",
}

/**
 * Morandi soft-background status chip.
 * 5px radius, 20px height, 12px medium text, 6px dot (pulsing when live).
 */
export function StatusBadge({
  kind,
  label,
  count,
}: {
  kind: StatusKind
  label: ReactNode
  /** Optional numeric counter (e.g. pending gate totals). */
  count?: number
}) {
  return (
    <span
      className={`inline-flex h-5 shrink-0 items-center gap-[5px] whitespace-nowrap rounded-[var(--r-sm)] px-[7px] text-label font-medium leading-none tabular-nums ${KIND_CLASS[kind]}`}
    >
      <span
        aria-hidden
        className={`h-1.5 w-1.5 shrink-0 rounded-full ${
          kind === "running"
            ? "animate-[heph-pulse_1.6s_ease-in-out_infinite]"
            : ""
        }`}
        style={{ background: KIND_DOT[kind] }}
      />
      {label}
      {typeof count === "number" && count > 0 ? (
        <span className="font-semibold">{count}</span>
      ) : null}
    </span>
  )
}
