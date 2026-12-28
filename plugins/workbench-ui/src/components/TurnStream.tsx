import type {
  AgentProfile,
  ArtifactRef,
  DecisionGate,
  DelegatedTask,
  Message,
  Turn,
  TurnEvent,
} from "@heph/protocol"
import { Dialog as Modal, SurfaceCard } from "@heph/ui"
import { ArrowDown, Check, Copy, RotateCcw, Shield } from "lucide-react"
import {
  Component,
  Fragment,
  type ReactNode,
  useCallback,
  useEffect,
  useRef,
  useState,
} from "react"
import {
  STREAM_WIDTH_DEFAULT,
  STREAM_WIDTH_MAX,
  STREAM_WIDTH_MIN,
  useApp,
} from "../app-context.js"
import type { MessageRendererSpec } from "../client-kernel.js"
import { useStore, useUiSlots } from "../hooks.js"
import { computeTurnDurationMs, formatDurationMs } from "../lib/format.js"
import {
  MarkdownImage,
  type MarkdownOptions,
  renderMarkdown,
  resolveImageSrc,
} from "../lib/markdown.js"
import { formatClockTime } from "../lib/preferences.js"
import {
  extractThinkingText,
  shortenPath,
  summarizeToolTrace,
} from "../lib/turn-event-format.js"
import {
  type ScrollAnchorState,
  type ScrollEvent,
  scrollAnchorReducer,
} from "../lib/ui-lifecycles.js"
import { AgentAvatar } from "../primitives/AgentAvatar.js"
import { Button } from "../primitives/Button.js"
import { ResizeGrip } from "../primitives/ResizeGrip.js"
import { StatusBadge, type StatusKind } from "../primitives/StatusBadge.js"
import type { CommandResultMessage, MessageCard } from "../stores.js"
import { ChildWorktreeCards } from "./ChildWorktreeCards.js"
import { DelegatedTaskRows } from "./DelegatedTaskRows.js"
import { HandoffStrip } from "./HandoffStrip.js"
import { SlotMount } from "./SlotMount.js"
import { type ThinkingSource, ThinkingState } from "./ThinkingState.js"

function statusOfTurn(turn: Turn | undefined): StatusKind | null {
  if (!turn) {
    return null
  }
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

function firstNonEmpty(...values: unknown[]): string | undefined {
  for (const value of values) {
    if (typeof value === "string") {
      const trimmed = value.trim()
      if (trimmed.length > 0) {
        return trimmed
      }
    }
  }
  return undefined
}

function firstLineCompact(value: unknown, maxLen = 72): string | undefined {
  if (typeof value !== "string") {
    return undefined
  }
  const line = value
    .split(/\r?\n/)
    .map((part) => part.trim())
    .find((part) => part.length > 0)
  if (!line) {
    return undefined
  }
  return line.length > maxLen ? `${line.slice(0, maxLen - 1)}…` : line
}

function extractLiveThinkingActivity(events: readonly TurnEvent[]): {
  activeStep?: string
  sources: ThinkingSource[]
} {
  const ordered = [...events]
    .filter((event) => event.kind === "tool_call")
    .sort((a, b) => a.sequence - b.sequence)
  let activeStep: string | undefined
  const seen = new Set<string>()
  const collected: ThinkingSource[] = []

  for (const event of ordered) {
    const payload =
      event.payload &&
      typeof event.payload === "object" &&
      !Array.isArray(event.payload)
        ? (event.payload as Record<string, unknown>)
        : undefined
    if (!payload) {
      continue
    }
    const title = firstNonEmpty(
      payload.title,
      payload.tool,
      payload.name,
      payload.kind,
    )
    if (title) {
      activeStep = title
    }

    const locations = Array.isArray(payload.locations) ? payload.locations : []
    const firstLoc = locations.find(
      (item): item is Record<string, unknown> =>
        typeof item === "object" && item !== null && !Array.isArray(item),
    )
    const rawInput =
      payload.rawInput &&
      typeof payload.rawInput === "object" &&
      !Array.isArray(payload.rawInput)
        ? (payload.rawInput as Record<string, unknown>)
        : undefined
    const rawPath = firstNonEmpty(
      firstLoc?.path,
      payload.path,
      payload.file,
      rawInput?.path,
      rawInput?.file_path,
    )
    const sourceLabel =
      (rawPath ? shortenPath(rawPath) : undefined) ??
      firstLineCompact(
        firstNonEmpty(
          rawInput?.query,
          rawInput?.pattern,
          rawInput?.ToolName,
          payload.summary,
        ),
      ) ??
      title
    if (!sourceLabel) {
      continue
    }
    const key = sourceLabel.toLowerCase()
    if (seen.has(key)) {
      continue
    }
    seen.add(key)
    collected.push({ id: event.id, label: sourceLabel })
  }

  return {
    activeStep,
    sources: collected.slice(-6),
  }
}

interface DiffChipItem {
  id: string
  label: string
  isDiff: boolean
  checkpointId?: string
}

function artifactChip(artifact: ArtifactRef): DiffChipItem {
  const lowerKind = artifact.kind.toLowerCase()
  return {
    id: `artifact-${artifact.id}`,
    label: artifact.label,
    isDiff: lowerKind.includes("diff") || lowerKind.includes("patch"),
    // The worktree plugin stores the checkpoint ID in the label and the SHA in the URI.
    checkpointId:
      artifact.kind === "git-checkpoint"
        ? firstNonEmpty(record(artifact.metadata).checkpointId, artifact.label)
        : undefined,
  }
}

function collectTurnChips(
  events: readonly TurnEvent[],
  artifacts: readonly ArtifactRef[],
  message: Message | undefined,
  turn: Turn | undefined,
  fallbackDiffLabel: string,
): DiffChipItem[] {
  const chips: DiffChipItem[] = []
  const seen = new Set<string>()
  const referencedIds = new Set<string>([
    ...(message?.artifactIds ?? []),
    ...(turn?.artifactIds ?? []),
  ])

  for (const artifact of artifacts) {
    const matches =
      referencedIds.has(artifact.id) ||
      (turn !== undefined && artifact.turnId === turn.id)
    if (!matches || seen.has(`artifact:${artifact.id}`)) {
      continue
    }
    seen.add(`artifact:${artifact.id}`)
    chips.push(artifactChip(artifact))
  }

  for (const event of events) {
    if (event.kind !== "diff") {
      continue
    }
    const payload =
      event.payload && typeof event.payload === "object"
        ? (event.payload as { path?: unknown; file?: unknown })
        : undefined
    const label =
      typeof payload?.path === "string"
        ? payload.path
        : typeof payload?.file === "string"
          ? payload.file
          : fallbackDiffLabel
    const dedupeKey = `diff:${label}`
    if (seen.has(dedupeKey)) {
      continue
    }
    seen.add(dedupeKey)
    chips.push({
      id: `diff-${event.id}`,
      label,
      isDiff: true,
    })
  }

  return chips
}

function CheckpointRevert({
  worktreePath,
  checkpointId,
}: {
  worktreePath: string
  checkpointId: string
}) {
  const { client, toast, t } = useApp()
  const git = t.gitDelivery
  const [open, setOpen] = useState(false)
  const [pending, setPending] = useState(false)

  async function revert() {
    setPending(true)
    try {
      const { safetyCheckpointId } = await client.worktreeRevertCheckpoint({
        worktreePath,
        checkpointId,
      })
      toast.show({
        tone: "done",
        title: git.revertedWithSafety(safetyCheckpointId),
      })
      setOpen(false)
    } catch (error) {
      toast.show({
        tone: "fail",
        title: git.revertCheckpoint,
        description: error instanceof Error ? error.message : String(error),
      })
    } finally {
      setPending(false)
    }
  }

  return (
    <>
      <Button
        aria-label={git.revertCheckpoint}
        title={git.revertCheckpoint}
        data-testid="checkpoint-revert-button"
        disabled={pending}
        onClick={() => setOpen(true)}
        size="icon-sm"
        variant="ghost"
      >
        <RotateCcw aria-hidden size={13} />
      </Button>
      {open && (
        <Modal
          closeLabel={t.cancel}
          description={git.revertConfirmBody}
          footer={
            <>
              <Button
                onClick={() => setOpen(false)}
                variant="secondary"
                disabled={pending}
              >
                {t.cancel}
              </Button>
              <Button
                data-testid="checkpoint-revert-confirm"
                disabled={pending}
                onClick={revert}
                variant="destructive"
              >
                {git.revertCheckpoint}
              </Button>
            </>
          }
          onClose={() => {
            if (!pending) setOpen(false)
          }}
          open
          size="sm"
          title={git.revertConfirmTitle}
        >
          <code className="break-all text-xs">{checkpointId}</code>
        </Modal>
      )}
    </>
  )
}

function ArtifactDiffChips({
  chips,
  worktreePath,
  threadId,
  workspaceId,
  channelId,
}: {
  chips: readonly DiffChipItem[]
  worktreePath?: string
  threadId: string
  workspaceId?: string
  channelId?: string
}) {
  const { t, setInspector } = useApp()
  if (chips.length === 0) {
    return null
  }
  return (
    <div className="flex flex-wrap items-center gap-1.5 pt-0.5">
      {chips.map((chip) => {
        const baseClass =
          "inline-flex h-6 items-center gap-1.5 rounded-[6px] bg-subtle px-2 font-mono text-[11.5px] text-ink-secondary shadow-[inset_0_0_0_0.5px_var(--border-hairline)]"
        if (!worktreePath || chip.checkpointId) {
          return (
            <Fragment key={chip.id}>
              <span
                className={baseClass}
                data-testid={`artifact-chip-${chip.id}`}
              >
                <span aria-hidden className="text-accent-text">
                  {chip.isDiff ? "±" : "◇"}
                </span>
                <span className="max-w-[220px] truncate">{chip.label}</span>
              </span>
              {worktreePath && chip.checkpointId && (
                <CheckpointRevert
                  key={worktreePath}
                  worktreePath={worktreePath}
                  checkpointId={chip.checkpointId}
                />
              )}
            </Fragment>
          )
        }
        return (
          <button
            className={`${baseClass} cursor-pointer transition-colors hover:bg-hover hover:text-ink-primary`}
            data-testid={`artifact-chip-${chip.id}`}
            key={chip.id}
            onClick={() =>
              setInspector({
                kind: "diff",
                worktreePath,
                title: chip.label || t.diff,
                threadId,
                workspaceId,
                channelId,
              })
            }
            type="button"
          >
            <span aria-hidden className="text-accent-text">
              {chip.isDiff ? "±" : "◇"}
            </span>
            <span className="max-w-[220px] truncate">{chip.label}</span>
          </button>
        )
      })}
    </div>
  )
}

function authCommandForProvider(providerId: string | undefined): string | null {
  switch (providerId) {
    case "claude-code":
      return "claude login"
    case "codex":
      return "codex login"
    case "opencode":
      return "opencode auth"
    case "antigravity":
      return "agy login"
    default:
      return null
  }
}

function ThinkingBlock({
  turnId,
  events,
  isRunning,
}: {
  turnId: string
  events: readonly TurnEvent[]
  isRunning: boolean
}) {
  const { t, preferences } = useApp()
  const text = extractThinkingText(events)
  const [open, setOpen] = useState(
    () => isRunning || preferences.toolTraceDefault === "expanded",
  )
  const prevRunningRef = useRef(isRunning)
  useEffect(() => {
    if (prevRunningRef.current && !isRunning) {
      setOpen(preferences.toolTraceDefault === "expanded")
    }
    prevRunningRef.current = isRunning
  }, [isRunning, preferences.toolTraceDefault])

  if (!text.trim()) {
    return null
  }

  return (
    <div>
      <button
        aria-expanded={open}
        className="inline-flex cursor-pointer items-center gap-1.5 py-0.5 text-[13px] text-ink-secondary transition-colors hover:text-ink-primary"
        onClick={() => setOpen((prev) => !prev)}
        type="button"
      >
        {isRunning ? (
          <>
            <span
              aria-hidden
              className="h-1.5 w-1.5 shrink-0 animate-[heph-pulse_1.6s_ease-in-out_infinite] rounded-full"
              style={{ background: "var(--status-run-dot)" }}
            />
            <span>{t.thinking}</span>
          </>
        ) : (
          <>
            <span aria-hidden>{open ? "▾" : "▸"}</span>
            <span>{t.thought}</span>
          </>
        )}
      </button>
      {open ? (
        <div
          className="mt-1 max-h-[220px] overflow-y-auto whitespace-pre-wrap rounded-[8px] bg-tray px-3 py-2 text-[12.5px] leading-[1.55] text-ink-secondary shadow-[inset_0_0_0_0.5px_var(--border-hairline)]"
          data-testid={`thinking-block-${turnId}`}
        >
          {text}
        </div>
      ) : null}
    </div>
  )
}

class TailBoundary extends Component<{ children: ReactNode }> {
  state = { failed: false }
  static getDerivedStateFromError() {
    return { failed: true }
  }
  render() {
    return this.state.failed ? null : this.props.children
  }
}

function TurnTails({
  turn,
  events,
}: {
  turn: Turn
  events: readonly TurnEvent[]
}) {
  const { ui } = useApp()
  const tails = useUiSlots(ui, "turnTail")
  if (!tails.length) return null
  const { id, threadId, status, triggerSequence, agentProfileId } = turn
  const snapshot = Object.freeze({
    id,
    threadId,
    status,
    triggerSequence,
    agentProfileId,
  })
  const ordered = events
    .filter((event) => event.turnId === id)
    .sort((a, b) => a.sequence - b.sequence)
  return tails.map(({ id, component: Tail }) => (
    <TailBoundary key={id}>
      <Tail turn={snapshot} events={structuredClone(ordered)} />
    </TailBoundary>
  ))
}

function TokenUsageChip({ turn }: { turn: Turn | undefined }) {
  const { t } = useApp()
  if (
    !turn?.tokenUsage ||
    (turn.tokenUsage.inputTokens <= 0 && turn.tokenUsage.outputTokens <= 0)
  ) {
    return null
  }
  return (
    <span
      className="rounded-[5px] bg-subtle px-1.5 py-[1px] font-mono text-[11px] tabular-nums text-ink-muted"
      data-testid={`turn-tokens-${turn.id}`}
    >
      {t.tokensShort(turn.tokenUsage.inputTokens, turn.tokenUsage.outputTokens)}
    </span>
  )
}

function record(value: unknown): Record<string, unknown> {
  return value && typeof value === "object"
    ? (value as Record<string, unknown>)
    : {}
}

function approvalToolId(gate: DecisionGate) {
  const payload = record(gate.payload)
  const request = record(payload.request)
  const tool = record(record(request.raw).toolCall)
  return firstNonEmpty(
    payload.toolCallId,
    payload.tool_call_id,
    tool.toolCallId,
    tool.id,
  )
}

function ApprovalChip({ gate }: { gate: DecisionGate }) {
  const { t, preferences } = useApp()
  const outcome = record(gate.resolution).outcome ?? gate.resolution
  const [label, color] =
    gate.status === "cancelled" || outcome === "cancelled"
      ? [t.cancelled, "text-ink-muted"]
      : outcome === "approved" ||
          outcome === "allow_once" ||
          outcome === "allow_always"
        ? [t.approved, "text-m-eucalyptus"]
        : outcome === "rejected" ||
            outcome === "denied" ||
            outcome === "reject_once" ||
            outcome === "reject_always"
          ? [t.denied, "text-m-rose"]
          : [t.resolved, "text-ink-muted"]
  const time = formatClockTime(
    gate.resolvedAt ?? gate.createdAt,
    preferences.timeFormat,
  )
  return (
    <span
      className={`ml-auto inline-flex shrink-0 items-center gap-1 text-[11px] ${color}`}
      data-testid={`tool-approval-chip-${gate.id}`}
      title={`${gate.title} · ${time}`}
    >
      <Shield aria-hidden className="shrink-0" size={12} strokeWidth={1.75} />
      {label}
    </span>
  )
}

function ToolTraceRow({
  gates,
  turn,
  events,
}: {
  gates: readonly DecisionGate[]
  turn: Turn | undefined
  events: readonly TurnEvent[]
}) {
  const { t, preferences } = useApp()
  const [open, setOpen] = useState(
    () => preferences.toolTraceDefault === "expanded",
  )
  const [expandedIds, setExpandedIds] = useState<Set<string>>(() => new Set())
  const ordered = [...events].sort((a, b) => a.sequence - b.sequence)
  const toolEvents = ordered.filter(
    (e) => e.kind === "tool_call" || e.kind === "tool_result",
  )
  if (toolEvents.length === 0) {
    return null
  }
  const summarized = summarizeToolTrace(toolEvents)
  const byTool = new Map(
    summarized.map((entry) => [entry.id, [] as DecisionGate[]]),
  )
  const unmatched: DecisionGate[] = []
  for (const gate of gates) {
    if (
      !turn ||
      gate.turnId !== turn.id ||
      gate.kind !== "permission" ||
      gate.status === "pending"
    )
      continue
    const matches = byTool.get(approvalToolId(gate) ?? "") ?? unmatched
    matches.push(gate)
  }
  const toolCount = summarized.length
  const durationMs = computeTurnDurationMs(turn, toolEvents)
  const durationLabel =
    durationMs !== null && durationMs > 0 ? formatDurationMs(durationMs) : null
  const glyph =
    turn?.status === "failed"
      ? "×"
      : turn?.status === "completed" || turn === undefined
        ? "✓"
        : null
  const summaryText = durationLabel
    ? `${t.ranTools(toolCount)} · ${durationLabel}`
    : t.ranTools(toolCount)

  function toggleItem(id: string) {
    setExpandedIds((prev) => {
      const next = new Set(prev)
      if (next.has(id)) {
        next.delete(id)
      } else {
        next.add(id)
      }
      return next
    })
  }

  return (
    <div
      data-testid={`tool-trace-${turn?.id ?? ordered[0]?.turnId ?? "unknown"}`}
    >
      <button
        aria-expanded={open}
        className="inline-flex cursor-pointer items-center gap-1.5 py-0.5 text-[13px] text-ink-secondary transition-colors hover:text-ink-primary"
        onClick={() => setOpen((prev) => !prev)}
        type="button"
      >
        <span aria-hidden>{open ? "▾" : "▸"}</span>
        {glyph ? (
          <span
            aria-hidden
            className={
              turn?.status === "failed"
                ? "text-status-fail-fg"
                : "text-status-done-fg"
            }
          >
            {glyph}
          </span>
        ) : null}
        <span className="font-mono tabular-nums">{summaryText}</span>
      </button>
      {open ? (
        <div className="mt-1 space-y-0.5 border-l border-hairline pl-3">
          {summarized.map((entry) => {
            const statusGlyph =
              entry.status === "failed"
                ? "×"
                : entry.status === "completed"
                  ? "✓"
                  : entry.status === "in_progress"
                    ? "…"
                    : "·"
            const statusClass =
              entry.status === "failed"
                ? "text-status-fail-fg"
                : entry.status === "completed"
                  ? "text-status-done-fg"
                  : entry.status === "in_progress"
                    ? "text-status-run-fg"
                    : "text-ink-muted"
            const hasDetail =
              entry.rawInputPreview !== null || entry.resultDetail !== null
            const isExpanded = hasDetail && expandedIds.has(entry.id)
            const inner = (
              <>
                {hasDetail ? (
                  <span aria-hidden className="shrink-0 text-ink-muted">
                    {isExpanded ? "▾" : "▸"}
                  </span>
                ) : null}
                <span aria-hidden className={`shrink-0 ${statusClass}`}>
                  {statusGlyph}
                </span>
                <span className="shrink-0 font-mono text-ink-secondary">
                  {entry.name}
                </span>
                {entry.target ? (
                  <span className="truncate font-mono text-ink-muted">
                    {entry.target}
                  </span>
                ) : null}
                {byTool.get(entry.id)?.map((gate) => (
                  <ApprovalChip key={gate.id} gate={gate} />
                ))}
              </>
            )
            return (
              <div
                className="flex min-w-0 flex-col"
                data-testid={`tool-trace-item-${entry.id}`}
                key={entry.id}
              >
                {hasDetail ? (
                  <button
                    aria-expanded={isExpanded}
                    className="flex min-w-0 cursor-pointer items-center gap-1.5 rounded-[4px] py-0.5 text-left text-[12px] leading-5 transition-colors hover:bg-hover"
                    onClick={() => toggleItem(entry.id)}
                    type="button"
                  >
                    {inner}
                  </button>
                ) : (
                  <div className="flex min-w-0 items-center gap-1.5 text-[12px] leading-5">
                    {inner}
                  </div>
                )}
                {isExpanded ? (
                  <div className="mb-1.5 ml-4 mt-1 flex flex-col gap-1.5">
                    {entry.rawInputPreview !== null ? (
                      <div className="flex flex-col gap-0.5">
                        <span className="text-[10.5px] font-medium text-ink-muted">
                          {t.input}
                        </span>
                        <pre className="max-h-[220px] overflow-auto whitespace-pre-wrap break-all rounded-[6px] bg-tray p-2 font-mono text-[11px] leading-[1.5] text-ink-secondary shadow-[inset_0_0_0_0.5px_var(--border-hairline)]">
                          {entry.rawInputPreview}
                        </pre>
                      </div>
                    ) : null}
                    {entry.resultDetail !== null ? (
                      <div className="flex flex-col gap-0.5">
                        <span className="text-[10.5px] font-medium text-ink-muted">
                          {t.output}
                        </span>
                        <pre className="max-h-[220px] overflow-auto whitespace-pre-wrap break-all rounded-[6px] bg-tray p-2 font-mono text-[11px] leading-[1.5] text-ink-secondary shadow-[inset_0_0_0_0.5px_var(--border-hairline)]">
                          {entry.resultDetail}
                        </pre>
                      </div>
                    ) : null}
                  </div>
                ) : null}
              </div>
            )
          })}
          {unmatched.map((gate) => (
            <div
              className="flex items-center gap-2 text-[11px] text-ink-muted"
              key={gate.id}
            >
              <span className="truncate">{gate.title}</span>
              <ApprovalChip gate={gate} />
            </div>
          ))}
        </div>
      ) : null}
    </div>
  )
}

function isImageArtifact(artifact: ArtifactRef) {
  return (
    artifact.kind.toLowerCase() === "image" ||
    /\.(png|jpe?g|gif|webp|avif|svg)$/i.test(artifact.uri.split(/[?#]/)[0])
  )
}

function renderContent(
  body: string,
  agents: readonly AgentProfile[],
  key: string,
  options: MarkdownOptions,
  artifacts: readonly ArtifactRef[],
  message?: Message,
  turn?: Turn,
) {
  const seen = new Set<string>()
  const blocks = renderMarkdown(body, agents, key, {
    ...options,
    onLocalImage: (path) => seen.add(path),
  })
  const ids = new Set([
    ...(message?.artifactIds ?? []),
    ...(turn?.artifactIds ?? []),
  ])
  for (const artifact of artifacts) {
    if (!ids.has(artifact.id) && !(turn && artifact.turnId === turn.id))
      continue
    if (!isImageArtifact(artifact)) continue
    const path = resolveImageSrc(artifact.uri, options.basePath)?.localPath
    if (path && seen.has(path)) continue
    if (path) seen.add(path)
    blocks.push(
      <MarkdownImage
        key={artifact.id}
        src={`/api/artifacts/${encodeURIComponent(artifact.id)}/content`}
        localPath={path ?? artifact.uri}
        alt={artifact.label}
        compact={message?.authorType === "human"}
        onOpenImage={options.onOpenImage}
      />,
    )
  }
  return blocks
}

function ImageLightbox({
  image,
  close,
}: {
  image: { src: string; alt: string }
  close: () => void
}) {
  const { t } = useApp()
  const ref = useRef<HTMLDialogElement>(null)
  useEffect(() => {
    const dialog = ref.current
    if (dialog?.showModal) dialog.showModal()
    else dialog?.setAttribute("open", "")
  }, [])
  return (
    <dialog
      ref={ref}
      aria-label={t.imagePreview}
      className="fixed m-auto rounded-[12px] bg-surface p-2 text-ink-primary shadow-sheet backdrop:bg-black/50"
      onKeyDown={(event) => {
        if (event.key === "Escape") close()
      }}
      onCancel={close}
      onClick={(event) => {
        if (event.target === event.currentTarget) close()
      }}
    >
      <img
        src={image.src}
        alt={image.alt}
        className="max-h-[85vh] max-w-[90vw] rounded-[8px] object-contain"
      />
      <div className="flex items-center justify-between gap-3 px-1 pt-2 text-xs">
        <span className="truncate">{image.alt}</span>
        <button
          type="button"
          className="cursor-pointer"
          aria-label={t.cancel}
          title={t.cancel}
          onClick={close}
        >
          ×
        </button>
      </div>
    </dialog>
  )
}

function matchCard(
  renderers: readonly MessageRendererSpec[],
  kind: MessageCard["kind"],
  name: string,
) {
  return renderers.find(
    ({ match }) =>
      match && "kind" in match && match.kind === kind && match.name === name,
  )
}

function RenderedMessage({
  renderer,
  message,
  card,
}: {
  renderer: MessageRendererSpec
  message: Message
  card?: MessageCard
}) {
  const mount = useCallback(
    (node: HTMLElement) =>
      renderer.render(node, card ? { ...message, card } : message),
    [renderer, message, card],
  )
  return <SlotMount mount={mount} />
}

function ResultCards({
  turn,
  message,
  events,
  artifacts,
}: {
  turn?: Turn
  message?: Message
  events: readonly TurnEvent[]
  artifacts: readonly ArtifactRef[]
}) {
  const { ui } = useApp()
  const renderers = useUiSlots(ui, "messageRenderer")
  if (
    !renderers.some(
      ({ match }) => match && "kind" in match && match.kind !== "command",
    )
  )
    return null
  const parent =
    message ??
    (turn && {
      id: turn.id,
      threadId: turn.threadId,
      sequence: turn.triggerSequence,
      authorType: "agent" as const,
      authorLabel: turn.agentProfileId,
      agentProfileId: turn.agentProfileId,
      body: turn.completedReply ?? "",
      hopCount: 0,
      createdAt: turn.createdAt,
    })
  if (!parent) return null
  return (
    <>
      {summarizeToolTrace(events).map((tool) => {
        const renderer = matchCard(renderers, "tool", tool.name)
        return (
          renderer && (
            <RenderedMessage
              key={tool.id}
              renderer={renderer}
              message={parent}
              card={{ kind: "tool", name: tool.name, payload: tool }}
            />
          )
        )
      })}
      {artifacts.map((artifact) => {
        if (
          !message?.artifactIds?.includes(artifact.id) &&
          !turn?.artifactIds?.includes(artifact.id) &&
          !(turn && turn.id === artifact.turnId)
        )
          return null
        const renderer = matchCard(renderers, "artifact", artifact.kind)
        return (
          renderer && (
            <RenderedMessage
              key={artifact.id}
              renderer={renderer}
              message={parent}
              card={{
                kind: "artifact",
                name: artifact.kind,
                payload: artifact,
              }}
            />
          )
        )
      })}
    </>
  )
}

function AgentMessageRow({
  gates,
  markdownOptions,
  message,
  turn,
  turnEvents,
  artifacts,
  agents,
  leadAgentId,
  isSubagent = false,
  worktreePath,
  workspaceId,
  channelId,
}: {
  gates: readonly DecisionGate[]
  markdownOptions: MarkdownOptions

  message: Message
  turn: Turn | undefined
  turnEvents: readonly TurnEvent[]
  artifacts: readonly ArtifactRef[]
  agents: readonly AgentProfile[]
  leadAgentId?: string
  isSubagent?: boolean
  worktreePath?: string
  workspaceId?: string
  channelId?: string
}) {
  const { t, preferences, ui } = useApp()
  const renderers = useUiSlots(ui, "messageRenderer")
  const renderer = renderers.find(({ agentId, match }) => {
    const id = match
      ? "agentId" in match
        ? match.agentId
        : undefined
      : agentId
    return (
      id &&
      (id === "*" ||
        id === message.agentProfileId ||
        id === message.authorLabel)
    )
  })
  const [copied, setCopied] = useState(false)
  const copyTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null)

  useEffect(() => {
    return () => {
      if (copyTimerRef.current !== null) {
        clearTimeout(copyTimerRef.current)
      }
    }
  }, [])

  // Historical archived agents remain in `agents` (hydrated with includeArchived: true).
  const agent = agents.find((a) => a.id === message.agentProfileId)
  const status = statusOfTurn(turn)
  const statusLabel =
    turn?.status === "cancelled"
      ? t.stopped
      : {
          running: t.running,
          "needs-you": t.waitingGate,
          done: t.done,
          failed: t.failed,
          queued: t.queued,
          idle: t.idle,
        }[status ?? "idle"]
  const thinking = turn?.status === "running"
  const roleLabel = isSubagent
    ? t.subagent
    : leadAgentId && agent?.id === leadAgentId
      ? t.lead
      : agent?.permissionPolicy === "readonly"
        ? t.accessReadonly
        : undefined
  const time = formatClockTime(message.createdAt, preferences.timeFormat)
  const displayName = agent?.name ?? message.authorLabel
  const chips = collectTurnChips(turnEvents, artifacts, message, turn, t.diff)
  const liveActivity = thinking
    ? extractLiveThinkingActivity(turnEvents)
    : undefined

  return (
    <article
      className="flex flex-col gap-2"
      data-testid={turn ? `turn-${turn.id}` : `agent-msg-${message.id}`}
    >
      <div className="flex items-center justify-between gap-2 text-[12px]">
        <div className="flex min-w-0 items-center gap-2">
          <AgentAvatar
            avatar={agent?.avatar}
            name={displayName}
            providerId={agent?.providerId ?? message.agentProfileId ?? "codex"}
            size="md"
          />
          <div className="flex min-w-0 flex-wrap items-center gap-[7px]">
            <span className="text-[14px] font-semibold text-ink-primary">
              {displayName}
            </span>
            {roleLabel || time ? (
              <span className="text-ink-muted">
                {[roleLabel, time].filter(Boolean).join(" · ")}
              </span>
            ) : null}
            {status === "failed" ||
            status === "queued" ||
            status === "needs-you" ? (
              <StatusBadge kind={status} label={statusLabel} />
            ) : null}
            {!thinking ? <TokenUsageChip turn={turn} /> : null}
          </div>
        </div>
        <button
          aria-label={copied ? t.copied : t.copy}
          title={copied ? t.copied : t.copy}
          className="inline-flex size-7 shrink-0 cursor-pointer items-center justify-center rounded-[5px] text-ink-muted transition-colors hover:bg-hover hover:text-ink-primary"
          data-testid={`copy-msg-${message.id}`}
          onClick={() => {
            const write = navigator.clipboard?.writeText(message.body)
            if (!write) {
              return
            }
            void write
              .then(() => {
                setCopied(true)
                if (copyTimerRef.current !== null) {
                  clearTimeout(copyTimerRef.current)
                }
                copyTimerRef.current = setTimeout(() => {
                  setCopied(false)
                  copyTimerRef.current = null
                }, 1500)
              })
              .catch(() => {})
          }}
          type="button"
        >
          {copied ? (
            <Check aria-hidden size={14} />
          ) : (
            <Copy aria-hidden size={14} />
          )}
        </button>
      </div>
      {!thinking ? (
        <ThinkingBlock
          events={turnEvents}
          isRunning={false}
          turnId={turn?.id ?? message.id}
        />
      ) : null}
      <ToolTraceRow gates={gates} events={turnEvents} turn={turn} />
      <ResultCards
        events={turnEvents}
        turn={turn}
        message={message}
        artifacts={artifacts}
      />
      <div className="flex flex-col gap-2 text-ink-primary">
        {renderer ? (
          <RenderedMessage renderer={renderer} message={message} />
        ) : (
          renderContent(
            message.body,
            agents,
            message.id,
            markdownOptions,
            artifacts,
            message,
            turn,
          )
        )}
      </div>
      <ArtifactDiffChips
        channelId={channelId}
        chips={chips}
        threadId={message.threadId}
        workspaceId={workspaceId}
        worktreePath={worktreePath}
      />
      {thinking ? (
        <ThinkingState
          activeStep={liveActivity?.activeStep}
          sources={liveActivity?.sources}
          startedAt={turn?.createdAt}
          thoughtText={extractThinkingText(turnEvents)}
          turnId={turn?.id ?? message.id}
        />
      ) : null}
    </article>
  )
}

function LiveTurnRow({
  gates,
  markdownOptions,
  turn,
  turnEvents,
  messages,
  artifacts,
  agents,
  leadAgentId,
  isSubagent = false,
  worktreePath,
  workspaceId,
  channelId,
}: {
  gates: readonly DecisionGate[]
  markdownOptions: MarkdownOptions

  turn: Turn
  turnEvents: readonly TurnEvent[]
  messages: readonly Message[]
  artifacts: readonly ArtifactRef[]
  agents: readonly AgentProfile[]
  leadAgentId?: string
  isSubagent?: boolean
  worktreePath?: string
  workspaceId?: string
  channelId?: string
}) {
  const { client, t, preferences } = useApp()
  const [retrying, setRetrying] = useState(false)
  const retryingRef = useRef(false)
  const [retryError, setRetryError] = useState<string | null>(null)
  const agent = agents.find((a) => a.id === turn.agentProfileId)
  const status = statusOfTurn(turn)
  const statusLabel =
    turn?.status === "cancelled"
      ? t.stopped
      : {
          running: t.running,
          "needs-you": t.waitingGate,
          done: t.done,
          failed: t.failed,
          queued: t.queued,
          idle: t.idle,
        }[status ?? "idle"]
  const ordered = [...turnEvents].sort((a, b) => a.sequence - b.sequence)
  const streamedText = ordered
    .filter((event) => event.kind === "text_delta")
    .map((event) => {
      const payload = event.payload as { text?: string } | undefined
      return typeof payload?.text === "string" ? payload.text : ""
    })
    .join("")
  const errors = ordered
    .filter((event) => event.kind === "error")
    .map((event) => {
      const payload = event.payload as { message?: string } | undefined
      return {
        id: event.id,
        message:
          typeof payload?.message === "string"
            ? payload.message
            : "Turn failed",
      }
    })
  const thinking = turn.status === "running"
  const roleLabel = isSubagent
    ? t.subagent
    : leadAgentId && agent?.id === leadAgentId
      ? t.lead
      : agent?.permissionPolicy === "readonly"
        ? t.accessReadonly
        : undefined
  const time = formatClockTime(turn.createdAt, preferences.timeFormat)
  const displayName = agent?.name ?? turn.agentProfileId
  const chips = collectTurnChips(ordered, artifacts, undefined, turn, t.diff)
  const liveActivity = thinking
    ? extractLiveThinkingActivity(ordered)
    : undefined
  const authCmd =
    turn.status === "failed" &&
    errors.some((err) =>
      /\b(auth(entication|orization)?|login|unauthorized|unauthenticated|api[_\s-]?key)\b/i.test(
        err.message,
      ),
    )
      ? authCommandForProvider(agent?.providerId)
      : null
  const triggerMessage =
    turn.status === "failed" && turn.triggerMessageId
      ? messages.find(
          (m) => m.id === turn.triggerMessageId && m.authorType === "human",
        )
      : undefined

  return (
    <article className="flex flex-col gap-2" data-testid={`turn-${turn.id}`}>
      <div className="flex items-center gap-2 text-[12px]">
        <AgentAvatar
          avatar={agent?.avatar}
          name={displayName}
          providerId={agent?.providerId ?? turn.agentProfileId}
          size="md"
        />
        <div className="flex min-w-0 flex-wrap items-center gap-[7px]">
          <span className="text-[14px] font-semibold text-ink-primary">
            {displayName}
          </span>
          {roleLabel || time ? (
            <span className="text-ink-muted">
              {[roleLabel, time].filter(Boolean).join(" · ")}
            </span>
          ) : null}
          {status && !thinking ? (
            <StatusBadge kind={status} label={statusLabel} />
          ) : null}
          {!thinking ? <TokenUsageChip turn={turn} /> : null}
        </div>
      </div>
      {!thinking ? (
        <ThinkingBlock events={ordered} isRunning={false} turnId={turn.id} />
      ) : null}
      <ToolTraceRow gates={gates} events={ordered} turn={turn} />
      <ResultCards events={ordered} turn={turn} artifacts={artifacts} />
      <div className="flex flex-col gap-2 text-ink-primary empty:hidden">
        {renderContent(
          streamedText,
          agents,
          turn.id,
          markdownOptions,
          artifacts,
          undefined,
          turn,
        )}
      </div>
      {errors.map((err) => (
        <div
          className="rounded-[8px] bg-status-fail px-3 py-2 text-[13px] text-status-fail-fg"
          data-testid={`turn-error-${turn.id}`}
          key={err.id}
        >
          {err.message}
        </div>
      ))}
      {authCmd !== null ? (
        <div className="flex flex-wrap items-center gap-1.5 rounded-[8px] bg-tray px-3 py-1.5 text-[12px] text-ink-secondary shadow-[inset_0_0_0_0.5px_var(--border-hairline)]">
          <span>{t.authHint}</span>
          <code className="font-mono text-ink-primary">{authCmd}</code>
        </div>
      ) : null}
      {triggerMessage ? (
        <div className="flex flex-col gap-1.5">
          <div>
            <Button
              data-testid={`turn-retry-${turn.id}`}
              loading={retrying}
              onClick={() => {
                if (retryingRef.current) {
                  return
                }
                retryingRef.current = true
                setRetrying(true)
                setRetryError(null)
                void client
                  .call("channels.postHumanMessage", {
                    threadId: turn.threadId,
                    body: triggerMessage.body,
                    mode: "queue",
                    ...(triggerMessage.artifactIds?.length
                      ? { attachmentArtifactIds: triggerMessage.artifactIds }
                      : {}),
                  })
                  .catch((cause: unknown) => {
                    setRetryError(
                      cause instanceof Error && cause.message.trim().length > 0
                        ? cause.message
                        : t.requestFailed,
                    )
                  })
                  .finally(() => {
                    retryingRef.current = false
                    setRetrying(false)
                  })
              }}
              size="sm"
              variant="secondary"
            >
              {t.retry}
            </Button>
          </div>
          {retryError !== null ? (
            <div
              className="rounded-[8px] bg-status-fail px-3 py-1.5 text-[12px] text-status-fail-fg"
              data-testid={`turn-retry-error-${turn.id}`}
              role="alert"
            >
              {retryError}
            </div>
          ) : null}
        </div>
      ) : null}
      <ArtifactDiffChips
        channelId={channelId}
        chips={chips}
        threadId={turn.threadId}
        workspaceId={workspaceId}
        worktreePath={worktreePath}
      />
      {thinking ? (
        <ThinkingState
          activeStep={liveActivity?.activeStep}
          sources={liveActivity?.sources}
          startedAt={turn.createdAt}
          thoughtText={extractThinkingText(ordered)}
          turnId={turn.id}
        />
      ) : null}
    </article>
  )
}

function gateDecision(message: Message) {
  if (
    message.authorType !== "gate_resolution" &&
    message.authorType !== "system"
  )
    return null
  const body = message.body
  const match = /^Gate\s+[0-9a-f-]{8,}\s+\(([^)]+)\)\s+resolved:\s*(.*)$/i.exec(
    body,
  )
  if (!match) return null
  if (match[1]?.toLowerCase() === "permission") return "permission"
  let outcome: unknown = match[2]?.trim()
  try {
    const payload = JSON.parse(match[2] ?? "")
    outcome = typeof payload === "string" ? payload : payload?.outcome
  } catch {
    // Plain-text decisions already contain the outcome.
  }
  return outcome === "approved" ||
    outcome === "rejected" ||
    outcome === "cancelled"
    ? outcome
    : "resolved"
}

function HumanMessageRow({
  markdownOptions,
  artifacts,
  message,
  agents,
}: {
  markdownOptions: MarkdownOptions
  artifacts: readonly ArtifactRef[]

  message: Message
  agents: readonly AgentProfile[]
}) {
  return (
    <div className="flex justify-end" data-testid={`human-msg-${message.id}`}>
      <div className="max-w-[78%] whitespace-pre-wrap break-words rounded-[14px] bg-bubble px-[15px] py-[10px] text-[14.5px] leading-[1.6] text-ink-primary">
        {renderContent(
          message.body,
          agents,
          message.id,
          markdownOptions,
          artifacts,
          message,
        )}
      </div>
    </div>
  )
}

function parseHandoffHeader(body: string): {
  version: string
  preview: string
} | null {
  const match = /^\[handoff\s+([^\]]+)\]/i.exec(body.trimStart())
  if (!match) {
    return null
  }
  const taskMatch = /task:\s*([^\n<]+)/i.exec(body)
  const preview =
    taskMatch?.[1]?.trim() ??
    body
      .slice(match[0].length)
      .replace(/<[^>]+>/g, " ")
      .replace(/\s+/g, " ")
      .trim()
      .slice(0, 90)
  return { version: match[1].trim(), preview }
}

function statusDotForDelegation(status: string): string {
  switch (status.toLowerCase()) {
    case "completed":
    case "done":
      return "var(--status-done-dot)"
    case "failed":
    case "error":
      return "var(--status-fail-dot)"
    case "cancelled":
    case "canceled":
      return "var(--status-idle-dot)"
    case "waiting":
    case "waiting_question":
      return "var(--status-warn-dot)"
    default:
      return "var(--status-run-dot)"
  }
}

function parseDelegationSystemNotice(body: string): {
  taskId: string
  text: string
  dotColor: string
} | null {
  const match = /^Delegated task ([0-9a-f-]{8,}) (.+)$/is.exec(body.trim())
  if (!match) return null
  const [, taskId, detail] = match
  const startedMatch =
    /^to (@\S+) in child thread [0-9a-f-]{8,} \((.+)\)\.?$/i.exec(detail)
  if (startedMatch) {
    const agent = startedMatch[1]
    const rawLocation = startedMatch[2].trim()
    const location = /^worktree\s+[0-9a-f-]{8,}$/i.test(rawLocation)
      ? "isolated worktree"
      : rawLocation
    return {
      taskId,
      text: `Delegated to ${agent} · ${location}`,
      dotColor: "var(--m-violet)",
    }
  }
  const settledMatch = /^\("([^"]+)"\) (\w+)\./i.exec(detail)
  if (settledMatch) {
    const title = settledMatch[1]
    const status = settledMatch[2]
    return {
      taskId,
      text: `${title} · ${status}`,
      dotColor: statusDotForDelegation(status),
    }
  }
  const waitingMatch = /^\("([^"]+)"\) is waiting on a question/i.exec(detail)
  if (waitingMatch) {
    return {
      taskId,
      text: `${waitingMatch[1]} · waiting on question`,
      dotColor: "var(--status-warn-dot)",
    }
  }
  return null
}

function SystemMessageRow({
  message,
  delegationNotice,
}: {
  message: Message
  delegationNotice: ReturnType<typeof parseDelegationSystemNotice>
}) {
  const { t } = useApp()
  const [expanded, setExpanded] = useState(false)
  const handoff = parseHandoffHeader(message.body)

  if (handoff) {
    return (
      <div
        className="overflow-hidden rounded-[8px] bg-tray text-[12px] text-ink-secondary shadow-[inset_0_0_0_0.5px_var(--border-hairline)]"
        data-testid={`handoff-bundle-${message.id}`}
      >
        <button
          aria-expanded={expanded}
          className="flex w-full cursor-pointer items-center gap-2 px-3 py-2 text-left transition-colors hover:bg-hover"
          onClick={() => setExpanded((prev) => !prev)}
          type="button"
        >
          <span aria-hidden className="shrink-0 text-ink-muted">
            {expanded ? "▾" : "▸"}
          </span>
          <span className="shrink-0 font-medium text-ink-primary">
            {t.handoffContext}
          </span>
          <span className="shrink-0 rounded-[4px] bg-subtle px-1.5 py-[0.5px] font-mono text-[10.5px] text-ink-muted shadow-[inset_0_0_0_0.5px_var(--border-hairline)]">
            {handoff.version}
          </span>
          {!expanded && handoff.preview ? (
            <span className="min-w-0 truncate text-ink-muted">
              {handoff.preview}
            </span>
          ) : null}
        </button>
        {expanded ? (
          <pre className="max-h-[260px] overflow-auto whitespace-pre-wrap break-words border-t border-hairline px-3 py-2 font-mono text-[11px] leading-[1.55] text-ink-secondary">
            {message.body}
          </pre>
        ) : null}
      </div>
    )
  }

  if (delegationNotice) {
    return (
      <div
        className="inline-flex w-fit max-w-full items-center gap-2 rounded-full bg-tray px-3 py-1 text-[12px] text-ink-secondary shadow-[inset_0_0_0_0.5px_var(--border-hairline)]"
        data-testid={`system-notice-${message.id}`}
      >
        <span
          aria-hidden
          className="h-1.5 w-1.5 shrink-0 rounded-full"
          style={{ background: delegationNotice.dotColor }}
        />
        <span className="truncate">{delegationNotice.text}</span>
      </div>
    )
  }

  return (
    <div className="rounded-[8px] bg-tray px-3 py-2 text-[12px] text-ink-secondary shadow-[inset_0_0_0_0.5px_var(--border-hairline)]">
      {message.body}
    </div>
  )
}

const AUTO_SCROLL_THRESHOLD_PX = 48

function findScrollContainer(node: HTMLElement | null): HTMLElement | null {
  let current = node?.parentElement ?? null
  while (current) {
    const overflowY = window.getComputedStyle(current).overflowY
    if (
      overflowY === "auto" ||
      overflowY === "scroll" ||
      overflowY === "overlay" ||
      current.classList.contains("overflow-y-auto") ||
      current.classList.contains("overflow-y-scroll")
    ) {
      return current
    }
    current = current.parentElement
  }
  return null
}

/**
 * Wide (max 820px) Agent/Thread stream: right-aligned soft
 * human bubbles (zero redundant "human" label), flush-left agent turns
 * with dual-layer `AgentAvatar md` (including archived historical agents),
 * safe Markdown with `AgentAvatar xs` inline `@mention` chips, shimmer
 * ThinkingState, `✓ Ran N tools · Xs` trace summary, artifact/Diff chips,
 * inline delegated task stacks, legacy worktree fallback cards, handoff
 * strips, and permission history inside tool traces.
 */
export function TurnStream({
  threadId,
  gates: suppliedGates,
  leadAgentId,
  isSubagent = false,
  workspaceId,
  channelId,
  worktreePath,
  compact = false,
}: {
  threadId: string
  gates?: readonly DecisionGate[]
  leadAgentId?: string
  isSubagent?: boolean
  workspaceId?: string
  channelId?: string
  worktreePath?: string
  compact?: boolean
}) {
  const { stores, t, streamWidth, setStreamWidth, ui } = useApp()
  const renderers = useUiSlots(ui, "messageRenderer")
  const commandResults = useStore(stores.commandResult).filter(
    (m) => m.threadId === threadId,
  )
  const storedGates = useStore(stores.gate)
  const gates = suppliedGates ?? storedGates
  const workspaces = useStore(stores.workspace)
  const [lightboxImage, setLightboxImage] = useState<{
    src: string
    alt: string
  } | null>(null)
  const markdownOptions: MarkdownOptions = {
    labels: { copy: t.copy, copied: t.copied },
    basePath:
      worktreePath ?? workspaces.find((w) => w.id === workspaceId)?.rootPath,
    onOpenImage: (src, alt) => setLightboxImage({ src, alt }),
  }
  const dragWidthRef = useRef<number | null>(null)
  const widthPillRef = useRef<HTMLDivElement>(null)
  const [draggingWidth, setDraggingWidth] = useState(false)
  const streamContainerRef = useRef<HTMLDivElement>(null)
  const anchor = useRef<ScrollAnchorState>({ phase: "anchored" })
  const scroll = useRef({
    frame: null as number | null,
    top: 0,
    threadId,
    humanId: undefined as string | undefined,
  })
  const [showJumpToBottom, setShowJumpToBottom] = useState(false)
  // Native scroll and resize callbacks can run before React renders again.
  function transition(event: ScrollEvent) {
    const previous = anchor.current
    const next = scrollAnchorReducer(previous, event)
    anchor.current = next
    if ((previous.phase === "detached") !== (next.phase === "detached"))
      setShowJumpToBottom(next.phase === "detached")
    return next
  }
  const widthDragCleanupRef = useRef<(() => void) | null>(null)
  useEffect(() => () => widthDragCleanupRef.current?.(), [])

  function availableStreamWidth(el: HTMLDivElement): number {
    const parent = el.parentElement
    if (!parent) {
      return Math.max(STREAM_WIDTH_MIN, Math.round(window.innerWidth))
    }
    const style = window.getComputedStyle(parent)
    const padX =
      (Number.parseFloat(style.paddingLeft) || 0) +
      (Number.parseFloat(style.paddingRight) || 0)
    return Math.max(STREAM_WIDTH_MIN, Math.round(parent.clientWidth - padX))
  }

  function startStreamWidthDrag(
    side: "left" | "right",
    event: React.MouseEvent<HTMLDivElement>,
  ) {
    event.preventDefault()
    const el = streamContainerRef.current
    const startX = event.clientX
    if (!el) return
    widthDragCleanupRef.current?.()
    const rect = el.getBoundingClientRect()
    const maxAvailable = availableStreamWidth(el)
    const startWidth = Math.round(rect.width)
    dragWidthRef.current = null
    let frame: number | null = null
    function paint() {
      frame = null
      const width = dragWidthRef.current
      const container = streamContainerRef.current
      if (width === null || !container) return
      container.style.maxWidth = `${width}px`
      container.dataset.streamWidth = String(width)
      if (widthPillRef.current) widthPillRef.current.textContent = `${width}px`
    }
    setDraggingWidth(true)
    const onMove = (moveEvent: MouseEvent) => {
      // Centered column: moving either edge by dx changes total width by 2*dx.
      const delta =
        side === "right"
          ? moveEvent.clientX - startX
          : startX - moveEvent.clientX
      dragWidthRef.current = Math.min(
        STREAM_WIDTH_MAX,
        maxAvailable,
        Math.max(STREAM_WIDTH_MIN, Math.round(startWidth + delta * 2)),
      )
      if (frame === null) frame = requestAnimationFrame(paint)
    }
    const cleanup = () => {
      if (frame !== null) cancelAnimationFrame(frame)
      window.removeEventListener("mousemove", onMove)
      window.removeEventListener("mouseup", onUp)
      if (widthDragCleanupRef.current === cleanup) {
        widthDragCleanupRef.current = null
      }
    }
    const onUp = () => {
      cleanup()
      if (dragWidthRef.current !== null) {
        paint()
        setStreamWidth(dragWidthRef.current)
        dragWidthRef.current = null
      }
      setDraggingWidth(false)
    }
    widthDragCleanupRef.current = cleanup
    window.addEventListener("mousemove", onMove)
    window.addEventListener("mouseup", onUp)
  }

  function onStreamWidthKeyDown(
    side: "left" | "right",
    event: React.KeyboardEvent<HTMLDivElement>,
  ) {
    if (event.key !== "ArrowLeft" && event.key !== "ArrowRight") {
      return
    }
    event.preventDefault()
    const el = streamContainerRef.current
    if (!el) return
    const maxAvailable = availableStreamWidth(el)
    const current =
      streamWidth === "full"
        ? Math.round(el.getBoundingClientRect().width)
        : Math.min(maxAvailable, streamWidth)
    const dir =
      side === "right"
        ? event.key === "ArrowRight"
          ? 1
          : -1
        : event.key === "ArrowLeft"
          ? 1
          : -1
    const next = current + dir * 40
    setStreamWidth(Math.min(maxAvailable, Math.max(STREAM_WIDTH_MIN, next)))
  }
  const agents = useStore(stores.agent)
  const messages = useStore(stores.message)
  const turns = useStore(stores.turn)
  const turnEvents = useStore(stores.turnEvent)
  const threads = useStore(stores.thread)
  const worktrees = useStore(stores.worktree)
  const artifacts = useStore(stores.artifact)
  const allDelegatedTasks = useStore(stores.delegatedTask)
  const allDelegatedQuestions = useStore(stores.delegatedQuestion)
  const bottomRef = useRef<HTMLDivElement>(null)

  const threadMessages = messages
    .filter((m) => m.threadId === threadId)
    .sort((a, b) => a.sequence - b.sequence)
  // Keep command cards beside the last visible message without changing
  // canonical sequence numbers or the trigger lookup for agent replies.
  const streamEntries: (Message | CommandResultMessage)[] = [
    ...threadMessages,
    ...commandResults,
  ]
  streamEntries.sort((a, b) => a.sequence - b.sequence)
  const threadTurns = turns.filter((turn) => turn.threadId === threadId)
  // Checkpoints created outside a turn are attached directly to the thread.
  const linkedArtifacts = new Set([
    ...threadTurns.flatMap((turn) => turn.artifactIds ?? []),
    ...threadMessages.flatMap((message) =>
      message.authorType === "agent" ? (message.artifactIds ?? []) : [],
    ),
  ])
  const threadCheckpoints = artifacts
    .filter(
      (artifact) =>
        artifact.threadId === threadId &&
        artifact.kind === "git-checkpoint" &&
        !artifact.turnId &&
        !linkedArtifacts.has(artifact.id),
    )
    .map(artifactChip)
  const delegatedTasks = allDelegatedTasks
    .filter((task) => task.parentThreadId === threadId)
    .sort((a, b) => a.createdAt.localeCompare(b.createdAt))
  const delegatedTaskIds = new Set(delegatedTasks.map((task) => task.id))
  const pendingQuestionTaskIds = new Set(
    allDelegatedQuestions
      .filter((q) => q.parentThreadId === threadId && q.status === "pending")
      .map((q) => q.taskId),
  )
  const legacyChildThreads =
    delegatedTasks.length > 0
      ? []
      : threads.filter(
          (th) =>
            th.parentThreadId === threadId &&
            th.relationshipToParent !== "subagent" &&
            th.relationshipToParent !== "fork",
        )

  // Associate each turn with the agent reply it produced.
  const claimed = new Set<string>()
  const turnByMessageId = new Map<string, Turn>()
  for (const turn of threadTurns) {
    const direct = threadMessages.find(
      (m) => m.authorType === "agent" && m.id === turn.triggerMessageId,
    )
    if (direct) {
      claimed.add(direct.id)
      turnByMessageId.set(direct.id, turn)
      continue
    }
    if (turn.status === "cancelled" || turn.status === "failed") {
      continue
    }
    const reply = threadMessages.find(
      (m) =>
        m.authorType === "agent" &&
        !claimed.has(m.id) &&
        m.agentProfileId === turn.agentProfileId &&
        m.sequence > turn.triggerSequence,
    )
    if (reply) {
      claimed.add(reply.id)
      turnByMessageId.set(reply.id, turn)
    }
  }

  const claimedTurns = new Set<Turn>(turnByMessageId.values())
  const unclaimedTurns = threadTurns
    .filter((turn) => !claimedTurns.has(turn))
    .sort((a, b) => a.createdAt.localeCompare(b.createdAt))
  const messageById = new Map<string, Message>(
    threadMessages.map((m) => [m.id, m]),
  )
  const messageBySeq = new Map<number, Message>(
    threadMessages.map((m) => [m.sequence, m]),
  )
  const anchoredTurnsByMessageId = new Map<string, Turn[]>()
  const trailingUnclaimedTurns: Turn[] = []
  for (const turn of unclaimedTurns) {
    const anchor =
      (turn.triggerMessageId
        ? messageById.get(turn.triggerMessageId)
        : undefined) ??
      (turn.triggerSequence > 0
        ? messageBySeq.get(turn.triggerSequence)
        : undefined)
    if (anchor) {
      const bucket = anchoredTurnsByMessageId.get(anchor.id)
      if (bucket) {
        bucket.push(turn)
      } else {
        anchoredTurnsByMessageId.set(anchor.id, [turn])
      }
    } else {
      trailingUnclaimedTurns.push(turn)
    }
  }
  const renderedTurnIds = new Set<string>([
    ...[...claimedTurns].map((turn) => turn.id),
    ...unclaimedTurns.map((turn) => turn.id),
  ])
  const tasksByTurnId = new Map<string, DelegatedTask[]>()
  const orphanDelegatedTasks: DelegatedTask[] = []
  for (const task of delegatedTasks) {
    if (task.parentTurnId && renderedTurnIds.has(task.parentTurnId)) {
      const bucket = tasksByTurnId.get(task.parentTurnId)
      if (bucket) {
        bucket.push(task)
      } else {
        tasksByTurnId.set(task.parentTurnId, [task])
      }
    } else {
      orphanDelegatedTasks.push(task)
    }
  }

  const lastHumanMsgId = [...threadMessages]
    .reverse()
    .find((m) => m.authorType === "human")?.id

  function scrollToBottom(
    type: "content_changed" | "jump_clicked" | "thread_switched" | "human_sent",
  ) {
    if (transition({ type }).phase === "detached") return
    const container = findScrollContainer(streamContainerRef.current)
    if (!container) {
      bottomRef.current?.scrollIntoView?.({ block: "end" })
      transition({ type: "programmatic_settled" })
      return
    }

    if (scroll.current.frame !== null) {
      window.cancelAnimationFrame(scroll.current.frame)
      scroll.current.frame = null
    }
    if (type === "jump_clicked" && typeof container.scrollTo === "function") {
      container.scrollTo({ top: container.scrollHeight, behavior: "smooth" })
    } else {
      container.scrollTop = container.scrollHeight
    }
    scroll.current.top = container.scrollTop
    scroll.current.frame = window.requestAnimationFrame(() => {
      transition({ type: "programmatic_settled" })
      scroll.current.frame = null
    })
  }

  function jumpToBottom() {
    scrollToBottom("jump_clicked")
  }

  // Track user scroll/wheel intent on the nearest scrollable ancestor so
  // streaming updates never steal the viewport while reading history.
  // biome-ignore lint/correctness/useExhaustiveDependencies: rebind scroll listeners when switching threads
  useEffect(() => {
    const container = findScrollContainer(streamContainerRef.current)
    if (!container) return
    scroll.current.top = container.scrollTop

    const contentEl = streamContainerRef.current
    if (!contentEl) return
    let viewportWidth = container.clientWidth
    let contentWidth = contentEl.getBoundingClientRect().width
    let reading: { node: HTMLElement; offset: number } | undefined

    const rememberPosition = () => {
      reading = undefined
      if (anchor.current.phase !== "detached") return
      const top = container.getBoundingClientRect().top
      const entries =
        contentEl.querySelectorAll<HTMLElement>("[data-entry-key]")
      // Entries are in document order. Avoid measuring the entire history.
      let low = 0
      let high = entries.length
      while (low < high) {
        const mid = Math.floor((low + high) / 2)
        if (entries[mid].getBoundingClientRect().bottom <= top) low = mid + 1
        else high = mid
      }
      const node = entries[low]
      if (node)
        reading = { node, offset: node.getBoundingClientRect().top - top }
    }

    // A browser may dispatch a scroll from layout before ResizeObserver runs.
    // Use the previous user intent and geometry in either callback.
    const restoreWidthChange = () => {
      const width = contentEl.getBoundingClientRect().width
      if (viewportWidth === container.clientWidth && contentWidth === width)
        return false
      viewportWidth = container.clientWidth
      contentWidth = width
      if (anchor.current.phase !== "detached") {
        scrollToBottom("content_changed")
      } else if (reading?.node.isConnected) {
        const offset =
          reading.node.getBoundingClientRect().top -
          container.getBoundingClientRect().top
        container.scrollTop += offset - reading.offset
        scroll.current.top = container.scrollTop
      }
      return true
    }

    const handleWheel = (event: WheelEvent) => {
      if (
        event.deltaY < 0 &&
        container.scrollHeight > container.clientHeight + 2
      ) {
        transition({ type: "wheel_up" })
        rememberPosition()
      }
    }

    const handleScroll = () => {
      if (restoreWidthChange()) return
      const currentTop = container.scrollTop
      const scrolledUp = currentTop < scroll.current.top - 2
      scroll.current.top = currentTop
      const distanceFromBottom =
        container.scrollHeight - currentTop - container.clientHeight
      transition({
        type: "scroll_moved",
        up: scrolledUp,
        nearBottom: distanceFromBottom <= AUTO_SCROLL_THRESHOLD_PX,
      })
      rememberPosition()
    }
    container.addEventListener("wheel", handleWheel, { passive: true })
    container.addEventListener("scroll", handleScroll, { passive: true })

    let resizeObserver: ResizeObserver | null = null
    if (typeof ResizeObserver !== "undefined") {
      resizeObserver = new ResizeObserver(() => {
        if (!restoreWidthChange()) {
          scrollToBottom("content_changed")
          rememberPosition()
        }
      })
      resizeObserver.observe(container)
      resizeObserver.observe(contentEl)
    }

    return () => {
      container.removeEventListener("wheel", handleWheel)
      container.removeEventListener("scroll", handleScroll)
      resizeObserver?.disconnect()
      if (scroll.current.frame !== null) {
        window.cancelAnimationFrame(scroll.current.frame)
        scroll.current.frame = null
      }
    }
  }, [threadId])

  // Auto-scroll on thread switch, new human message, or streaming updates
  // ONLY when the user is still anchored at the bottom.
  const scrollSignal = `${threadId}:${commandResults.length}:${threadMessages.length}:${threadTurns.length}:${turnEvents.length}:${delegatedTasks.length}`
  // biome-ignore lint/correctness/useExhaustiveDependencies: scrollToBottom reads refs directly
  useEffect(() => {
    void scrollSignal
    const switchedThread = scroll.current.threadId !== threadId
    const sentHumanMessage =
      !switchedThread &&
      lastHumanMsgId !== undefined &&
      lastHumanMsgId !== scroll.current.humanId &&
      threadMessages.at(-1)?.id === lastHumanMsgId
    scroll.current.threadId = threadId
    scroll.current.humanId = lastHumanMsgId

    scrollToBottom(
      switchedThread
        ? "thread_switched"
        : sentHumanMessage
          ? "human_sent"
          : "content_changed",
    )
  }, [scrollSignal, threadId, lastHumanMsgId])

  const childCards = legacyChildThreads.map((child) => {
    const worktree = worktrees.find((wt) => wt.id === child.worktreeId)
    const childTurn = turns.filter((tr) => tr.threadId === child.id).at(-1)
    const childAgent = childTurn
      ? agents.find((a) => a.id === childTurn.agentProfileId)
      : undefined
    return {
      threadId: child.id,
      title: child.title ?? `thread ${child.id.slice(0, 8)}`,
      agentId: childAgent?.providerId ?? "?",
      agentLabel: childAgent?.name ?? "",
      avatar: childAgent?.avatar,
      workspaceId: child.workspaceId,
      channelId: child.channelId,
      status: statusOfTurn(childTurn) ?? "queued",
      worktreePath: worktree?.path,
    }
  })

  return (
    <div className={compact ? "" : "w-full px-8"}>
      <div
        className={`relative mx-auto flex w-full flex-col ${
          compact
            ? "max-w-[820px] gap-[16px] px-4 pb-4 pt-4"
            : "gap-[22px] pb-6 pt-6"
        } ${draggingWidth ? "select-none transition-none" : "transition-[max-width] duration-200 ease-[var(--ease-out)]"}`}
        data-stream-width={streamWidth}
        ref={streamContainerRef}
        style={
          compact
            ? undefined
            : {
                maxWidth: streamWidth === "full" ? "100%" : `${streamWidth}px`,
              }
        }
      >
        {!compact ? (
          <>
            <ResizeGrip
              dragging={draggingWidth}
              sticky
              aria-label={t.readingWidth}
              orientation="vertical"
              aria-valuemax={STREAM_WIDTH_MAX}
              aria-valuemin={STREAM_WIDTH_MIN}
              aria-valuenow={
                streamWidth === "full" ? STREAM_WIDTH_MAX : streamWidth
              }
              className="bottom-4 -left-4 top-4 z-10"
              data-testid="stream-width-handle-left"
              onDoubleClick={() => setStreamWidth(STREAM_WIDTH_DEFAULT)}
              onKeyDown={(e) => onStreamWidthKeyDown("left", e)}
              onMouseDown={(e) => startStreamWidthDrag("left", e)}
              tabIndex={0}
            />
            <ResizeGrip
              dragging={draggingWidth}
              sticky
              aria-label={t.readingWidth}
              orientation="vertical"
              aria-valuemax={STREAM_WIDTH_MAX}
              aria-valuemin={STREAM_WIDTH_MIN}
              aria-valuenow={
                streamWidth === "full" ? STREAM_WIDTH_MAX : streamWidth
              }
              className="bottom-4 -right-4 top-4 z-10"
              data-testid="stream-width-handle-right"
              onDoubleClick={() => setStreamWidth(STREAM_WIDTH_DEFAULT)}
              onKeyDown={(e) => onStreamWidthKeyDown("right", e)}
              onMouseDown={(e) => startStreamWidthDrag("right", e)}
              tabIndex={0}
            />
            {draggingWidth ? (
              <div
                ref={widthPillRef}
                className="pointer-events-none sticky top-2 z-20 -mb-[44px] h-[22px] shrink-0 self-center rounded-[6px] border border-hairline bg-surface px-2 py-0.5 font-mono text-[11px] text-ink-secondary shadow-[var(--shadow-popover)]"
              >
                {streamWidth === "full" ? t.widthFull : `${streamWidth}px`}
              </div>
            ) : null}
          </>
        ) : null}
        {lightboxImage && (
          <ImageLightbox
            image={lightboxImage}
            close={() => setLightboxImage(null)}
          />
        )}
        {streamEntries.map((message) => {
          if ("card" in message) {
            const renderer = matchCard(renderers, "command", message.card.name)
            return (
              <div key={message.id} data-entry-key={message.id}>
                {renderer ? (
                  <RenderedMessage renderer={renderer} message={message} />
                ) : (
                  <SurfaceCard className="space-y-2 p-3">
                    <div className="font-mono text-xs text-ink-secondary">
                      {message.authorLabel}
                    </div>
                    <pre className="whitespace-pre-wrap break-words font-mono text-sm">
                      {message.body}
                    </pre>
                  </SurfaceCard>
                )}
              </div>
            )
          }
          const anchored = anchoredTurnsByMessageId.get(message.id)
          const renderAnchored = () =>
            anchored && anchored.length > 0
              ? anchored.map((anchoredTurn) => {
                  const anchoredTasks = tasksByTurnId.get(anchoredTurn.id)
                  return (
                    <div
                      className="flex flex-col gap-2"
                      data-entry-key={anchoredTurn.id}
                      key={anchoredTurn.id}
                    >
                      <LiveTurnRow
                        gates={gates}
                        markdownOptions={markdownOptions}
                        agents={agents}
                        artifacts={artifacts}
                        channelId={channelId}
                        isSubagent={isSubagent}
                        leadAgentId={leadAgentId}
                        messages={threadMessages}
                        turn={anchoredTurn}
                        turnEvents={turnEvents.filter(
                          (event) => event.turnId === anchoredTurn.id,
                        )}
                        workspaceId={workspaceId}
                        worktreePath={worktreePath}
                      />
                      <TurnTails turn={anchoredTurn} events={turnEvents} />
                      {anchoredTasks && anchoredTasks.length > 0 ? (
                        <DelegatedTaskRows
                          agents={agents}
                          channelId={channelId}
                          pendingQuestionTaskIds={pendingQuestionTaskIds}
                          tasks={anchoredTasks}
                          worktrees={worktrees}
                        />
                      ) : null}
                    </div>
                  )
                })
              : null

          const decision = gateDecision(message)
          if (decision === "permission") {
            const anchored = renderAnchored()
            return anchored ? (
              <Fragment key={message.id}>{anchored}</Fragment>
            ) : null
          }
          if (decision) {
            return (
              <Fragment key={message.id}>
                <div
                  className="inline-flex items-center gap-1.5 self-center whitespace-nowrap rounded-full bg-tray px-2.5 py-1 text-[11.5px] text-ink-muted"
                  data-entry-key={message.id}
                  data-testid="gate-resolved-notice"
                >
                  <span
                    className={`size-1.5 rounded-full ${decision === "approved" ? "bg-m-eucalyptus" : decision === "resolved" ? "bg-m-pewter" : "bg-m-rose"}`}
                  />
                  {t.gateResolvedNotice(
                    t[decision].replace(/^已/, "").toLowerCase(),
                  )}
                </div>
                {renderAnchored()}
              </Fragment>
            )
          }
          const delegationNotice =
            message.authorType === "system"
              ? parseDelegationSystemNotice(message.body)
              : null
          if (
            delegationNotice &&
            delegatedTaskIds.has(delegationNotice.taskId)
          ) {
            return <Fragment key={message.id}>{renderAnchored()}</Fragment>
          }
          if (
            message.authorType === "human" ||
            message.authorType === "system"
          ) {
            return (
              <Fragment key={message.id}>
                <div data-entry-key={message.id}>
                  {message.authorType === "human" ? (
                    <HumanMessageRow
                      artifacts={artifacts}
                      markdownOptions={markdownOptions}
                      agents={agents}
                      message={message}
                    />
                  ) : (
                    <SystemMessageRow
                      message={message}
                      delegationNotice={delegationNotice}
                    />
                  )}
                </div>
                {renderAnchored()}
              </Fragment>
            )
          }
          const turn = turnByMessageId.get(message.id)
          const events = turn
            ? turnEvents.filter((event) => event.turnId === turn.id)
            : []
          const turnTasks = turn ? tasksByTurnId.get(turn.id) : undefined
          return (
            <div
              className="flex flex-col gap-2"
              data-entry-key={message.id}
              key={message.id}
            >
              <AgentMessageRow
                gates={gates}
                markdownOptions={markdownOptions}
                agents={agents}
                artifacts={artifacts}
                channelId={channelId}
                isSubagent={isSubagent}
                leadAgentId={leadAgentId}
                message={message}
                turn={turn}
                turnEvents={events}
                workspaceId={workspaceId}
                worktreePath={worktreePath}
              />
              {turn && <TurnTails turn={turn} events={events} />}
              {turnTasks && turnTasks.length > 0 ? (
                <DelegatedTaskRows
                  agents={agents}
                  channelId={channelId}
                  pendingQuestionTaskIds={pendingQuestionTaskIds}
                  tasks={turnTasks}
                  worktrees={worktrees}
                />
              ) : null}
              {message.hopCount > 0 ? (
                <HandoffStrip
                  chain={[
                    {
                      fromAgentId: message.agentProfileId ?? "?",
                      fromLabel: message.authorLabel,
                      toAgentId: message.agentProfileId ?? "?",
                      toLabel: `hop ${message.hopCount}`,
                    },
                  ]}
                />
              ) : null}
              {renderAnchored()}
            </div>
          )
        })}
        {trailingUnclaimedTurns.map((turn) => {
          const turnTasks = tasksByTurnId.get(turn.id)
          return (
            <div
              className="flex flex-col gap-2"
              data-entry-key={turn.id}
              key={turn.id}
            >
              <LiveTurnRow
                gates={gates}
                markdownOptions={markdownOptions}
                agents={agents}
                artifacts={artifacts}
                channelId={channelId}
                isSubagent={isSubagent}
                leadAgentId={leadAgentId}
                messages={threadMessages}
                turn={turn}
                turnEvents={turnEvents.filter(
                  (event) => event.turnId === turn.id,
                )}
                workspaceId={workspaceId}
                worktreePath={worktreePath}
              />
              <TurnTails turn={turn} events={turnEvents} />
              {turnTasks && turnTasks.length > 0 ? (
                <DelegatedTaskRows
                  agents={agents}
                  channelId={channelId}
                  pendingQuestionTaskIds={pendingQuestionTaskIds}
                  tasks={turnTasks}
                  worktrees={worktrees}
                />
              ) : null}
            </div>
          )
        })}
        {orphanDelegatedTasks.length > 0 ? (
          <DelegatedTaskRows
            agents={agents}
            channelId={channelId}
            pendingQuestionTaskIds={pendingQuestionTaskIds}
            tasks={orphanDelegatedTasks}
            worktrees={worktrees}
          />
        ) : null}
        <ArtifactDiffChips
          chips={threadCheckpoints}
          worktreePath={worktreePath}
          threadId={threadId}
          workspaceId={workspaceId}
          channelId={channelId}
        />
        <ChildWorktreeCards cards={childCards} />
        {showJumpToBottom ? (
          <div className="pointer-events-none sticky bottom-3 z-20 -mt-9 flex justify-center">
            <button
              aria-label={t.jumpToBottom}
              title={t.jumpToBottom}
              className="pointer-events-auto inline-flex size-8 cursor-pointer items-center justify-center rounded-full border border-hairline bg-surface/95 text-ink-secondary shadow-[var(--shadow-popover)] backdrop-blur-xs transition-colors hover:bg-hover hover:text-ink-primary"
              data-testid="jump-to-bottom"
              onClick={jumpToBottom}
              type="button"
            >
              <ArrowDown aria-hidden size={16} />
            </button>
          </div>
        ) : null}
        <div aria-hidden className="h-px" ref={bottomRef} />
      </div>
    </div>
  )
}
