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
import { useEffect, useRef, useState } from "react"
import { useApp } from "../app-context.js"
import { classifyToolIcon, type ToolIconKind } from "../lib/turn-segments.js"
import { useNow } from "../lib/useNow.js"

export const toolIcons = {
  file: FileText,
  edit: FilePenLine,
  terminal: Terminal,
  search: Search,
  web: Globe,
  mcp: Plug,
  tool: Wrench,
} satisfies Record<ToolIconKind, typeof Globe>

export interface ThinkingStateProps {
  paused?: boolean
  label?: string
  startedAt?: string
  activeStep?: string
  iconKind?: ToolIconKind
  expanded?: boolean
  onToggle?: () => void
}

const MATRIX_CELLS = [0, 1, 2, 3, 4, 5, 6, 7, 8] as const

function useElapsedSeconds(startedAt: string | undefined, paused: boolean) {
  const now = useNow(!!startedAt && !paused)
  const pausedAt = useRef<number | null>(null)
  const [waitedMs, setWaitedMs] = useState(0)
  useEffect(() => {
    if (paused) {
      pausedAt.current = Date.now()
    } else if (pausedAt.current !== null) {
      const wait = Date.now() - pausedAt.current
      pausedAt.current = null
      setWaitedMs((total) => total + wait)
    }
  }, [paused])
  if (!startedAt) return null
  const duration = now - Date.parse(startedAt) - waitedMs
  return Math.max(0, Math.floor(duration / 1000) || 0)
}

export function ThinkingState(props: ThinkingStateProps) {
  const immediate = Boolean(
    props.paused || props.activeStep?.trim() || props.onToggle,
  )
  // Delay only the initial empty frame. Gaps between steps stay visible.
  const [visible, setVisible] = useState(immediate)
  useEffect(() => {
    if (visible) return
    if (immediate) {
      setVisible(true)
      return
    }
    const timer = setTimeout(() => setVisible(true), 200)
    return () => clearTimeout(timer)
  }, [immediate, visible])

  return visible || immediate ? (
    <ThinkingHeader key={props.startedAt} {...props} />
  ) : null
}

function ThinkingHeader({
  paused = false,
  label,
  startedAt,
  activeStep,
  iconKind,
  expanded = false,
  onToggle,
}: ThinkingStateProps) {
  const { t } = useApp()
  const seconds = useElapsedSeconds(startedAt, paused)
  const trimmedStep = activeStep?.trim() ?? ""
  const Icon = toolIcons[iconKind ?? classifyToolIcon(trimmedStep)]
  const Chevron = expanded ? ChevronDown : ChevronRight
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
      {seconds !== null ? (
        <span
          className="shrink-0 text-[12px] tabular-nums text-ink-muted"
          data-testid="thinking-elapsed"
        >
          {t.elapsedSeconds(seconds)}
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
      {onToggle ? (
        <Chevron aria-hidden className="shrink-0 text-ink-muted" size={13} />
      ) : null}
    </>
  )

  return (
    <div
      className="flex min-h-6 flex-col gap-1 py-0.5"
      data-testid="thinking-state"
    >
      {onToggle ? (
        <button
          aria-expanded={expanded}
          className="inline-flex w-fit max-w-full cursor-pointer items-center gap-2 text-left motion-safe:transition-opacity hover:opacity-85"
          onClick={onToggle}
          type="button"
        >
          {headerContent}
        </button>
      ) : (
        <div className="flex items-center gap-2">{headerContent}</div>
      )}
    </div>
  )
}
