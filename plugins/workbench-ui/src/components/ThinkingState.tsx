import {
  ChevronDown,
  ChevronRight,
  FilePenLine,
  FileText,
  Globe,
  Plug,
  Search,
  Terminal,
  Wrench,
} from "lucide-react"
import { useEffect, useState } from "react"
import { useApp } from "../app-context.js"
import { classifyToolIcon, type ToolIconKind } from "../lib/turn-segments.js"

export const toolIcons = {
  file: FileText,
  edit: FilePenLine,
  terminal: Terminal,
  search: Search,
  web: Globe,
  mcp: Plug,
  tool: Wrench,
} satisfies Record<ToolIconKind, typeof Globe>

export interface ThinkingSource {
  id: string
  label: string
}

export interface ThinkingStateProps {
  paused?: boolean
  label?: string
  startedAt?: string
  activeStep?: string
  iconKind?: ToolIconKind
  expanded?: boolean
  onToggle?: () => void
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
 * reasoning text, and optional inline active step with hairline source pills.
 */
export function ThinkingState({
  paused = false,
  label,
  startedAt,
  activeStep,
  iconKind,
  expanded,
  onToggle,
  sources,
  thoughtText,
  turnId,
}: ThinkingStateProps) {
  const { t } = useApp()
  const [thoughtOpen, setThoughtOpen] = useState(true)
  const [delayed, setDelayed] = useState(false)
  const empty = !(
    paused ||
    activeStep?.trim() ||
    thoughtText?.trim() ||
    sources?.length ||
    onToggle
  )
  useEffect(() => {
    setDelayed(false)
    if (!empty) return
    const timer = setTimeout(() => setDelayed(true), 200)
    return () => clearTimeout(timer)
  }, [empty])
  const [elapsedSec, setElapsedSec] = useState<number | null>(() =>
    startedAt ? computeElapsedSeconds(startedAt) : null,
  )

  useEffect(() => {
    if (!startedAt || paused) {
      setElapsedSec(null)
      return
    }
    setElapsedSec(computeElapsedSeconds(startedAt))
    const timer = setInterval(() => {
      setElapsedSec(computeElapsedSeconds(startedAt))
    }, 1000)
    return () => clearInterval(timer)
  }, [startedAt, paused])

  if (empty && !delayed) return null

  const trimmedStep = activeStep?.trim() ?? ""
  const trimmedThought = thoughtText?.trim() ?? ""
  const hasThought = trimmedThought.length > 0
  const visibleSources = sources ? sources.slice(0, MAX_VISIBLE_SOURCES) : []
  const overflowCount =
    sources && sources.length > MAX_VISIBLE_SOURCES
      ? sources.length - MAX_VISIBLE_SOURCES
      : 0

  const Icon = toolIcons[iconKind ?? classifyToolIcon(trimmedStep)]
  const open = expanded ?? thoughtOpen
  const Chevron = open ? ChevronDown : ChevronRight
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
              className={`h-[2.5px] w-[2.5px] rounded-[0.5px] ${paused ? "" : "motion-safe:animate-pulse"}`}
              key={idx}
              style={{
                background: paused ? "var(--ink-muted)" : "var(--m-teal)",
                animationDelay: `${diag * 140}ms`,
                animationDuration: "1.4s",
              }}
            />
          )
        })}
      </span>
      <span
        className={`shrink-0 text-[12.5px] ${paused ? "text-ink-secondary" : "thinking-shimmer motion-reduce:animate-none!"}`}
      >
        {paused ? t.waitingForInput : (label ?? t.thinking)}
      </span>
      {!paused && elapsedSec !== null ? (
        <span
          className="shrink-0 text-[12px] tabular-nums text-ink-muted"
          data-testid="thinking-elapsed"
        >
          {elapsedSec}s
        </span>
      ) : null}
      {trimmedStep ? (
        <>
          <Icon
            aria-hidden
            className={`shrink-0 text-ink-muted ${paused ? "" : "motion-safe:animate-pulse"}`}
            size={13}
          />
          <span className="truncate text-[12.5px] text-ink-secondary">
            {trimmedStep}
          </span>
        </>
      ) : null}
      {hasThought || onToggle ? (
        <Chevron aria-hidden className="shrink-0 text-ink-muted" size={13} />
      ) : null}
    </>
  )

  return (
    <div
      className="flex min-h-6 flex-col gap-1 py-0.5"
      data-testid="thinking-state"
    >
      {hasThought || onToggle ? (
        <button
          aria-expanded={open}
          className="inline-flex w-fit max-w-full cursor-pointer items-center gap-2 text-left motion-safe:transition-opacity hover:opacity-85"
          onClick={onToggle ?? (() => setThoughtOpen((prev) => !prev))}
          type="button"
        >
          {headerContent}
        </button>
      ) : (
        <div className="flex items-center gap-2">{headerContent}</div>
      )}
      {hasThought && open ? (
        <div
          className="ml-1.5 max-h-[240px] overflow-y-auto whitespace-pre-wrap border-l border-hairline pl-3 text-[12.5px] leading-[1.55] text-ink-secondary"
          data-testid={turnId ? `thinking-block-${turnId}` : undefined}
        >
          {trimmedThought}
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
              +{overflowCount}
            </span>
          ) : null}
        </div>
      ) : null}
    </div>
  )
}
