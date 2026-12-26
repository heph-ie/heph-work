import { useEffect, useState } from "react"
import { useApp } from "../app-context.js"

export interface ThinkingSource {
  id: string
  label: string
}

export interface ThinkingStateProps {
  label?: string
  startedAt?: string
  activeStep?: string
  sources?: ReadonlyArray<ThinkingSource>
  thoughtText?: string
  turnId?: string
}

const MATRIX_CELLS = [0, 1, 2, 3, 4, 5, 6, 7, 8] as const
const MAX_VISIBLE_SOURCES = 4

function computeElapsedSeconds(startedAt: string): number {
  const parsed = Date.parse(startedAt)
  if (Number.isNaN(parsed)) {
    return 0
  }
  return Math.max(0, Math.floor((Date.now() - parsed) / 1000))
}

/**
 * ThinkingState: 3×3 Morandi teal pixel matrix loader,
 * shimmer label, live elapsed seconds timer, optional collapsible live
 * reasoning text, and optional nested active step with hairline source pills.
 */
export function ThinkingState({
  label,
  startedAt,
  activeStep,
  sources,
  thoughtText,
  turnId,
}: ThinkingStateProps) {
  const { t } = useApp()
  const [thoughtOpen, setThoughtOpen] = useState(true)
  const [elapsedSec, setElapsedSec] = useState<number | null>(() =>
    startedAt ? computeElapsedSeconds(startedAt) : null,
  )

  useEffect(() => {
    if (!startedAt) {
      setElapsedSec(null)
      return
    }
    setElapsedSec(computeElapsedSeconds(startedAt))
    const timer = setInterval(() => {
      setElapsedSec(computeElapsedSeconds(startedAt))
    }, 1000)
    return () => clearInterval(timer)
  }, [startedAt])

  const trimmedStep = activeStep?.trim() ?? ""
  const trimmedThought = thoughtText?.trim() ?? ""
  const hasThought = trimmedThought.length > 0
  const visibleSources = sources ? sources.slice(0, MAX_VISIBLE_SOURCES) : []
  const overflowCount =
    sources && sources.length > MAX_VISIBLE_SOURCES
      ? sources.length - MAX_VISIBLE_SOURCES
      : 0
  const hasDetails = trimmedStep.length > 0 || visibleSources.length > 0

  const headerContent = (
    <>
      <span
        aria-hidden
        className="inline-grid shrink-0 grid-cols-3 gap-[1.5px]"
      >
        {MATRIX_CELLS.map((idx) => {
          const diag = (idx % 3) + Math.floor(idx / 3)
          return (
            <span
              className="h-[2.5px] w-[2.5px] animate-pulse rounded-[0.5px]"
              key={idx}
              style={{
                background: "var(--m-teal)",
                animationDelay: `${diag * 140}ms`,
                animationDuration: "1.4s",
              }}
            />
          )
        })}
      </span>
      <span className="thinking-shimmer text-[12.5px]">
        {label ?? t.thinking}
      </span>
      {elapsedSec !== null ? (
        <span
          className="text-[12px] tabular-nums text-ink-muted"
          data-testid="thinking-elapsed"
        >
          {elapsedSec}s
        </span>
      ) : null}
      {hasThought ? (
        <span aria-hidden className="text-[11px] text-ink-muted">
          {thoughtOpen ? "▾" : "▸"}
        </span>
      ) : null}
    </>
  )

  return (
    <div className="flex flex-col gap-1.5 py-1" data-testid="thinking-state">
      {hasThought ? (
        <button
          aria-expanded={thoughtOpen}
          className="inline-flex w-fit cursor-pointer items-center gap-2 text-left transition-opacity hover:opacity-85"
          onClick={() => setThoughtOpen((prev) => !prev)}
          type="button"
        >
          {headerContent}
        </button>
      ) : (
        <div className="flex items-center gap-2">{headerContent}</div>
      )}
      {hasThought && thoughtOpen ? (
        <div
          className="max-h-[220px] overflow-y-auto whitespace-pre-wrap rounded-[8px] bg-tray px-3 py-2 text-[12.5px] leading-[1.55] text-ink-secondary shadow-[inset_0_0_0_0.5px_var(--border-hairline)]"
          data-testid={turnId ? `thinking-block-${turnId}` : undefined}
        >
          {trimmedThought}
        </div>
      ) : null}
      {hasDetails ? (
        <div className="flex flex-col gap-1.5 pl-[0.5px]">
          {trimmedStep.length > 0 ? (
            <div className="flex min-w-0 items-center gap-2 text-[12px] text-ink-secondary">
              <svg
                aria-hidden
                className="h-3 w-3 shrink-0 text-ink-muted"
                fill="none"
                stroke="currentColor"
                strokeLinecap="round"
                strokeLinejoin="round"
                strokeWidth={1.5}
                viewBox="0 0 16 16"
              >
                <circle cx="8" cy="8" r="5.5" />
                <path d="M2.8 8h10.4" />
                <path d="M8 2.5a8.5 8.5 0 0 1 0 11" />
                <path d="M8 2.5a8.5 8.5 0 0 0 0 11" />
              </svg>
              <span className="truncate">{trimmedStep}</span>
            </div>
          ) : null}
          {visibleSources.length > 0 ? (
            <div className="flex flex-wrap items-center gap-1.5 pl-5">
              {visibleSources.map((source) => (
                <span
                  className="inline-flex max-w-[210px] items-center rounded-[6px] bg-surface px-2 py-0.5 text-[11.5px] text-ink-secondary shadow-hairline"
                  key={source.id}
                  title={source.label}
                >
                  <span className="truncate">{source.label}</span>
                </span>
              ))}
              {overflowCount > 0 ? (
                <span className="text-[11.5px] text-ink-muted">
                  +{overflowCount} more
                </span>
              ) : null}
            </div>
          ) : null}
        </div>
      ) : null}
    </div>
  )
}
