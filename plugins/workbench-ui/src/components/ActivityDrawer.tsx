import type { Turn, TurnEvent } from "@heph/protocol"
import { useMemo, useState } from "react"
import { useApp } from "../app-context.js"
import { useStore } from "../hooks.js"
import {
  computeTurnDurationMs,
  formatDurationMs,
  readEventDurationMs,
} from "../lib/format.js"
import { isImeCompositionKey } from "../lib/ime.js"
import { summarizeActivityEvent } from "../lib/turn-event-format.js"
import { AgentAvatar } from "../primitives/AgentAvatar.js"
import { Button } from "../primitives/Button.js"
import {
  SegmentedControl,
  type SegmentedOption,
} from "../primitives/SegmentedControl.js"
import { StatusBadge, type StatusKind } from "../primitives/StatusBadge.js"

type StructuredEventKind = Exclude<TurnEvent["kind"], "text_delta">
type ActivityFilter = "all" | "tools" | "diffs" | "errors"

function statusOfTurn(turn: Turn): StatusKind {
  switch (turn.status) {
    case "running":
      return "running"
    case "waiting_gate":
      return "needs-you"
    case "completed":
      return "done"
    case "failed":
      return "failed"
    case "queued":
    case "cancelled":
      return "queued"
    default:
      return "idle"
  }
}

const EVENT_DOT_COLOR: Record<StructuredEventKind, string> = {
  thinking: "var(--status-idle-dot)",
  tool_call: "var(--status-run-dot)",
  tool_result: "var(--status-done-dot)",
  diff: "var(--m-violet)",
  plan_step: "var(--m-steel)",
  error: "var(--status-fail-dot)",
}

function matchesFilter(
  kind: StructuredEventKind,
  filter: ActivityFilter,
): boolean {
  if (filter === "all") {
    return true
  }
  if (filter === "tools") {
    return kind === "tool_call" || kind === "tool_result"
  }
  if (filter === "diffs") {
    return kind === "diff"
  }
  return kind === "error"
}

function formatHourMinute(iso: string): string {
  const parsed = Date.parse(iso)
  if (!Number.isFinite(parsed)) {
    return "--:--"
  }
  const d = new Date(parsed)
  const hh = String(d.getHours()).padStart(2, "0")
  const mm = String(d.getMinutes()).padStart(2, "0")
  return `${hh}:${mm}`
}

function localDayKey(iso: string): string {
  const parsed = Date.parse(iso)
  if (!Number.isFinite(parsed)) {
    return "unknown"
  }
  const d = new Date(parsed)
  const yyyy = d.getFullYear()
  const mm = String(d.getMonth() + 1).padStart(2, "0")
  const dd = String(d.getDate()).padStart(2, "0")
  return `${yyyy}-${mm}-${dd}`
}

function formatDayHeader(
  dayKey: string,
  isoSample: string,
  locale: "en" | "zh-CN",
  labels: { today: string; yesterday: string },
): string {
  const now = new Date()
  const todayKey = localDayKey(now.toISOString())
  if (dayKey === todayKey) {
    return labels.today
  }
  const yesterday = new Date(now)
  yesterday.setDate(now.getDate() - 1)
  if (dayKey === localDayKey(yesterday.toISOString())) {
    return labels.yesterday
  }
  const parsed = Date.parse(isoSample)
  if (!Number.isFinite(parsed)) {
    return dayKey
  }
  try {
    return new Intl.DateTimeFormat(locale, {
      weekday: "long",
      month: "short",
      day: "numeric",
    }).format(new Date(parsed))
  } catch {
    return dayKey
  }
}

function formatPayloadJson(payload: unknown): string | null {
  if (payload === null || payload === undefined) {
    return null
  }
  if (typeof payload === "string") {
    return payload.trim().length > 0 ? payload : null
  }
  if (typeof payload === "object") {
    const keys = Object.keys(payload as Record<string, unknown>)
    if (keys.length === 0) {
      return null
    }
    try {
      const json = JSON.stringify(payload, null, 2)
      return json.length > 2400 ? `${json.slice(0, 2399)}…` : json
    } catch {
      return null
    }
  }
  return String(payload)
}

function EventKindBadge({ kind }: { kind: StructuredEventKind }) {
  const color = EVENT_DOT_COLOR[kind]
  return (
    <span
      aria-hidden="true"
      className="inline-flex h-5 w-5 shrink-0 items-center justify-center rounded-[5px] bg-subtle shadow-hairline"
    >
      <span
        className="h-1.5 w-1.5 rounded-full"
        style={{ background: color }}
      />
    </span>
  )
}

/**
 * `Agent / Activity` timeline inspector:
 * minimal filter bar (`All | Tools | Diffs | Errors`), inline CJK-safe
 * search, day grouping (`Today` / `Yesterday` / date), chronological
 * `HH:MM` rows with expandable payload details and zero fabricated metrics.
 */
export function ActivityDrawer({
  threadId,
  title,
  embedded = false,
  onClose,
  onOpenDiff,
}: {
  threadId: string
  title?: string
  embedded?: boolean
  onClose?: () => void
  onOpenDiff?: () => void
}) {
  const { stores, t, locale } = useApp()
  const agents = useStore(stores.agent)
  const turns = useStore(stores.turn)
  const turnEvents = useStore(stores.turnEvent)

  const [filter, setFilter] = useState<ActivityFilter>("all")
  const [query, setQuery] = useState("")
  const [expandedIds, setExpandedIds] = useState<ReadonlySet<string>>(
    () => new Set(),
  )

  const threadTurns = useMemo(
    () =>
      turns
        .filter((turn) => turn.threadId === threadId)
        .sort((a, b) => {
          const cmp = a.createdAt.localeCompare(b.createdAt)
          return cmp !== 0 ? cmp : a.id.localeCompare(b.id)
        }),
    [turns, threadId],
  )

  const eventLabel: Record<StructuredEventKind, string> = {
    thinking: t.eventThinking,
    tool_call: t.eventToolCall,
    tool_result: t.eventToolResult,
    diff: t.eventDiff,
    plan_step: t.eventPlanStep,
    error: t.eventError,
  }

  const turnBlocks = useMemo(() => {
    return threadTurns.map((turn) => {
      const orderedEvents = turnEvents
        .filter(
          (event) => event.turnId === turn.id && event.kind !== "text_delta",
        )
        .sort((a, b) => a.sequence - b.sequence)
      const allTurnEvents = turnEvents
        .filter((event) => event.turnId === turn.id)
        .sort((a, b) => a.sequence - b.sequence)
      return {
        turn,
        agent: agents.find((a) => a.id === turn.agentProfileId),
        events: orderedEvents,
        durationLabel: formatDurationMs(
          computeTurnDurationMs(turn, allTurnEvents),
        ),
      }
    })
  }, [agents, threadTurns, turnEvents])

  const counts = useMemo(() => {
    let all = 0
    let tools = 0
    let diffs = 0
    let errors = 0
    for (const block of turnBlocks) {
      for (const event of block.events) {
        const kind = event.kind as StructuredEventKind
        all += 1
        if (kind === "tool_call" || kind === "tool_result") {
          tools += 1
        } else if (kind === "diff") {
          diffs += 1
        } else if (kind === "error") {
          errors += 1
        }
      }
    }
    return { all, tools, diffs, errors }
  }, [turnBlocks])

  const normalizedQuery = query.trim().toLowerCase()

  const dayGroups = useMemo(() => {
    const groups = new Map<
      string,
      {
        dayKey: string
        label: string
        eventCount: number
        blocks: Array<{
          turn: Turn
          agent: (typeof agents)[number] | undefined
          durationLabel: string | null
          items: Array<{
            event: TurnEvent
            kind: StructuredEventKind
            deltaLabel: string | null
            itemTitle: string
            detail: string | null
            timeLabel: string
          }>
        }>
      }
    >()

    for (const block of turnBlocks) {
      if (block.events.length === 0) {
        continue
      }
      let prevMs: number | null = Number.isFinite(
        Date.parse(block.turn.createdAt),
      )
        ? Date.parse(block.turn.createdAt)
        : null

      const matchedItems: Array<{
        event: TurnEvent
        kind: StructuredEventKind
        deltaLabel: string | null
        itemTitle: string
        detail: string | null
        timeLabel: string
      }> = []

      const agentName = block.agent?.name ?? block.turn.agentProfileId

      for (const event of block.events) {
        const kind = event.kind as StructuredEventKind
        const deltaMs = readEventDurationMs(event, prevMs)
        const parsed = Date.parse(event.createdAt)
        if (Number.isFinite(parsed)) {
          prevMs = parsed
        }
        if (!matchesFilter(kind, filter)) {
          continue
        }
        const { title: itemTitle, detail } = summarizeActivityEvent(event)
        if (normalizedQuery.length > 0) {
          const haystack = [itemTitle, detail ?? "", agentName, event.kind]
            .join(" ")
            .toLowerCase()
          if (!haystack.includes(normalizedQuery)) {
            continue
          }
        }
        matchedItems.push({
          event,
          kind,
          deltaLabel:
            deltaMs !== null && deltaMs > 0 ? formatDurationMs(deltaMs) : null,
          itemTitle,
          detail,
          timeLabel: formatHourMinute(event.createdAt || block.turn.createdAt),
        })
      }

      if (matchedItems.length === 0) {
        continue
      }

      const sampleIso = matchedItems[0]?.event.createdAt || block.turn.createdAt
      const key = localDayKey(sampleIso)
      let group = groups.get(key)
      if (!group) {
        group = {
          dayKey: key,
          label: formatDayHeader(key, sampleIso, locale, {
            today: t.today,
            yesterday: t.yesterday,
          }),
          eventCount: 0,
          blocks: [],
        }
        groups.set(key, group)
      }
      group.eventCount += matchedItems.length
      group.blocks.push({
        turn: block.turn,
        agent: block.agent,
        durationLabel: block.durationLabel,
        items: matchedItems,
      })
    }

    return [...groups.values()]
  }, [filter, locale, normalizedQuery, t.today, t.yesterday, turnBlocks])

  const filterOptions: SegmentedOption<ActivityFilter>[] = [
    { value: "all", label: t.allEvents, count: counts.all },
    { value: "tools", label: t.toolsFilter, count: counts.tools },
    { value: "diffs", label: t.diffsFilter, count: counts.diffs },
    { value: "errors", label: t.errorsFilter, count: counts.errors },
  ]

  function toggleExpanded(eventId: string) {
    setExpandedIds((prev) => {
      const next = new Set(prev)
      if (next.has(eventId)) {
        next.delete(eventId)
      } else {
        next.add(eventId)
      }
      return next
    })
  }

  const body = (
    <>
      {/* Compact Activity Filter + Inline Search Bar */}
      <div className="flex shrink-0 flex-col gap-2 border-b border-hairline px-3.5 py-2.5">
        <div className="flex items-center justify-between gap-2 overflow-x-auto">
          <SegmentedControl
            ariaLabel={title ?? t.activity}
            onChange={setFilter}
            options={filterOptions}
            value={filter}
            variant="minimal"
          />
        </div>

        <div className="relative flex items-center">
          <svg
            aria-hidden="true"
            className="pointer-events-none absolute left-2.5 h-3.5 w-3.5 text-ink-muted"
            fill="none"
            stroke="currentColor"
            strokeLinecap="round"
            strokeWidth="1.5"
            viewBox="0 0 16 16"
          >
            <circle cx="7" cy="7" r="4.5" />
            <path d="M10.5 10.5L13.5 13.5" />
          </svg>
          <input
            aria-label={t.searchActivity}
            className="h-7 w-full rounded-[var(--r-sm)] bg-tray pl-7 pr-6 text-[12px] text-ink-primary placeholder:text-ink-placeholder shadow-hairline outline-none"
            data-testid="activity-search"
            onChange={(event) => setQuery(event.target.value)}
            onKeyDown={(event) => {
              if (isImeCompositionKey(event)) {
                return
              }
              if (event.key === "Escape" && query.length > 0) {
                event.preventDefault()
                setQuery("")
              }
            }}
            placeholder={t.searchActivity}
            type="text"
            value={query}
          />
          {query.length > 0 ? (
            <button
              aria-label={t.close}
              className="absolute right-1.5 inline-flex h-4 w-4 cursor-pointer items-center justify-center rounded-[4px] text-[11px] text-ink-muted hover:bg-hover hover:text-ink-primary"
              onClick={() => setQuery("")}
              type="button"
            >
              ×
            </button>
          ) : null}
        </div>
      </div>

      <div className="min-h-0 flex-1 overflow-y-auto px-3.5 py-3">
        {turnBlocks.length === 0 || counts.all === 0 ? (
          <div
            className="flex h-full min-h-[120px] items-center justify-center text-[12.5px] text-ink-muted"
            data-testid="activity-empty"
          >
            {t.noActivity}
          </div>
        ) : dayGroups.length === 0 ? (
          <div className="flex h-full min-h-[120px] items-center justify-center text-[12.5px] text-ink-muted">
            {t.noMatches}
          </div>
        ) : (
          <div className="space-y-5">
            {dayGroups.map((group) => (
              <div className="space-y-3" key={group.dayKey}>
                <div className="flex items-center gap-2 border-b border-hairline pb-1.5">
                  <span className="text-[11.5px] font-semibold tracking-[-0.01em] text-ink-primary">
                    {group.label}
                  </span>
                  <span className="inline-flex h-[18px] min-w-[18px] items-center justify-center rounded-[5px] bg-subtle px-1.5 text-[10.5px] font-medium text-ink-muted tabular-nums">
                    {group.eventCount}
                  </span>
                </div>

                <div className="space-y-3.5">
                  {group.blocks.map(({ turn, agent, durationLabel, items }) => {
                    const status = statusOfTurn(turn)
                    const statusLabel =
                      turn.status === "cancelled"
                        ? t.stopped
                        : {
                            running: t.running,
                            "needs-you": t.waitingGate,
                            done: t.done,
                            failed: t.failed,
                            queued: t.queued,
                            idle: t.idle,
                          }[status]
                    const agentName = agent?.name ?? turn.agentProfileId

                    return (
                      <section
                        className="space-y-1.5"
                        data-testid={`activity-turn-${turn.id}`}
                        key={turn.id}
                      >
                        <div className="flex items-center justify-between gap-2 px-1">
                          <div className="flex min-w-0 items-center gap-1.5">
                            <AgentAvatar
                              avatar={agent?.avatar}
                              name={agentName}
                              providerId={
                                agent?.providerId ?? turn.agentProfileId
                              }
                              size="xs"
                            />
                            <span className="truncate text-[12px] font-semibold text-ink-primary">
                              {agentName}
                            </span>
                            <StatusBadge kind={status} label={statusLabel} />
                          </div>
                          {durationLabel ? (
                            <span className="shrink-0 font-mono text-[11px] text-ink-muted tabular-nums">
                              {durationLabel}
                            </span>
                          ) : null}
                        </div>

                        <ol className="divide-y divide-hairline/60">
                          {items.map(
                            ({
                              event,
                              kind,
                              deltaLabel,
                              itemTitle,
                              detail,
                              timeLabel,
                            }) => {
                              const isError = kind === "error"
                              const isDiff = kind === "diff"
                              const expanded = expandedIds.has(event.id)
                              const payloadJson = expanded
                                ? formatPayloadJson(event.payload)
                                : null

                              return (
                                <li
                                  className="py-1"
                                  data-kind={kind}
                                  data-sequence={event.sequence}
                                  data-testid={`activity-event-${event.id}`}
                                  key={event.id}
                                >
                                  <div className="group flex items-start gap-2 rounded-[var(--r-sm)] px-1.5 py-1.5 transition-colors hover:bg-hover/70">
                                    <span className="w-[34px] shrink-0 pt-0.5 font-mono text-[10.5px] text-ink-muted tabular-nums">
                                      {timeLabel}
                                    </span>

                                    <div className="pt-0.5">
                                      <EventKindBadge kind={kind} />
                                    </div>

                                    <div className="min-w-0 flex-1">
                                      <div className="flex items-baseline justify-between gap-2">
                                        <div className="flex min-w-0 flex-wrap items-baseline gap-x-1.5 gap-y-0.5 text-[12px]">
                                          <button
                                            aria-expanded={expanded}
                                            className={`inline-flex min-w-0 cursor-pointer items-baseline gap-1.5 text-left font-medium ${
                                              isError
                                                ? "text-status-fail-fg"
                                                : "text-ink-secondary hover:text-ink-primary"
                                            }`}
                                            onClick={() =>
                                              toggleExpanded(event.id)
                                            }
                                            type="button"
                                          >
                                            <span className="shrink-0">
                                              {eventLabel[kind]}
                                            </span>
                                            {itemTitle !== kind &&
                                            !(isDiff && onOpenDiff) ? (
                                              <span className="truncate font-mono text-[11.5px] font-medium text-ink-primary">
                                                {itemTitle}
                                              </span>
                                            ) : null}
                                          </button>
                                          {itemTitle !== kind &&
                                          isDiff &&
                                          onOpenDiff ? (
                                            <button
                                              className="cursor-pointer truncate font-mono text-[11.5px] font-medium text-accent-text hover:underline"
                                              onClick={onOpenDiff}
                                              type="button"
                                            >
                                              {itemTitle}
                                            </button>
                                          ) : null}
                                        </div>

                                        {deltaLabel ? (
                                          <span className="shrink-0 font-mono text-[10.5px] text-ink-muted tabular-nums">
                                            {deltaLabel}
                                          </span>
                                        ) : null}
                                      </div>

                                      {detail ? (
                                        <p
                                          className={`mt-0.5 line-clamp-2 break-words text-[11.5px] leading-[1.45] ${
                                            isError
                                              ? "text-status-fail-fg"
                                              : "text-ink-muted"
                                          }`}
                                        >
                                          {detail}
                                        </p>
                                      ) : null}

                                      <div className="mt-0.5 flex items-center gap-1.5 text-[10.5px] text-ink-muted">
                                        <span
                                          aria-hidden="true"
                                          className="h-1 w-1 rounded-full"
                                          style={{
                                            background: EVENT_DOT_COLOR[kind],
                                          }}
                                        />
                                        <span className="truncate">
                                          {agentName}
                                        </span>
                                        <span>·</span>
                                        <span className="font-mono tabular-nums">
                                          #{event.sequence}
                                        </span>
                                      </div>
                                    </div>
                                  </div>

                                  {expanded && payloadJson ? (
                                    <div className="ml-[62px] mt-1 mb-1 rounded-[var(--r-sm)] bg-tray p-2.5 shadow-hairline">
                                      <pre className="max-h-[200px] overflow-auto whitespace-pre-wrap break-all font-mono text-[10.5px] leading-[1.5] text-ink-secondary">
                                        {payloadJson}
                                      </pre>
                                    </div>
                                  ) : null}
                                </li>
                              )
                            },
                          )}
                        </ol>
                      </section>
                    )
                  })}
                </div>
              </div>
            ))}
          </div>
        )}
      </div>
    </>
  )

  if (embedded) {
    return (
      <div
        className="flex min-h-0 flex-1 flex-col bg-surface"
        data-testid="activity-drawer"
      >
        {body}
      </div>
    )
  }

  return (
    <aside
      className="flex h-full w-[380px] shrink-0 flex-col overflow-hidden rounded-[var(--r-sheet)] bg-surface shadow-sheet"
      data-testid="activity-drawer"
    >
      <div className="flex h-[46px] shrink-0 items-center justify-between border-b border-hairline px-3.5">
        <span className="text-[13px] font-semibold text-ink-primary">
          {t.activity}
        </span>
        {onClose ? (
          <Button
            aria-label={t.close}
            data-testid="inspector-close"
            onClick={onClose}
            size="icon-sm"
            variant="ghost"
          >
            ✕
          </Button>
        ) : null}
      </div>
      {body}
    </aside>
  )
}
