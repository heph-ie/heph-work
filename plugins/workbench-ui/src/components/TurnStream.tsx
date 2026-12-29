import type {
  AgentProfile,
  ArtifactRef,
  DecisionGate,
  DelegatedTask,
  Message,
  Thread,
  Turn,
  TurnEvent,
} from "@heph/protocol"
import { Dialog as Modal, SurfaceCard, Tooltip } from "@heph/ui"
import {
  ArrowDown,
  Check,
  ChevronRight,
  Coins,
  Copy,
  GitFork,
  GitMerge,
  RotateCcw,
} from "lucide-react"
import {
  Component,
  Fragment,
  type ReactNode,
  useCallback,
  useEffect,
  useMemo,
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
import {
  MarkdownImage,
  type MarkdownOptions,
  renderMarkdown,
  resolveImageSrc,
} from "../lib/markdown.js"
import { formatClockTime } from "../lib/preferences.js"
import { upsertEntity } from "../lib/project-helpers.js"
import { summarizeToolTrace } from "../lib/turn-event-format.js"
import { projectTurnSegments } from "../lib/turn-segments.js"
import {
  type ScrollAnchorState,
  type ScrollEvent,
  scrollAnchorReducer,
} from "../lib/ui-lifecycles.js"
import { AgentAvatar } from "../primitives/AgentAvatar.js"
import { Button } from "../primitives/Button.js"
import { ResizeGrip } from "../primitives/ResizeGrip.js"
import { StatusBadge, type StatusKind } from "../primitives/StatusBadge.js"
import {
  type CommandResultMessage,
  type MessageCard,
  readIndexedGroup,
} from "../stores.js"
import { ChildWorktreeCards } from "./ChildWorktreeCards.js"
import { DelegatedTaskRows } from "./DelegatedTaskRows.js"
import { HandoffStrip } from "./HandoffStrip.js"
import { SlotMount } from "./SlotMount.js"
import { noticeClass, SystemNoticeRow } from "./SystemNoticeRow.js"
import { WorkLog } from "./WorkLog.js"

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
      return "queued"
    case "cancelled":
      return "idle"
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
  const { t, openDiff } = useApp()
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
            className={`${baseClass} cursor-pointer motion-safe:transition-colors hover:bg-hover hover:text-ink-primary`}
            data-testid={`artifact-chip-${chip.id}`}
            key={chip.id}
            onClick={() =>
              openDiff({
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
  const ordered = events.toSorted((a, b) => a.sequence - b.sequence)
  return tails.map(({ id, component: Tail }) => (
    <TailBoundary key={id}>
      <Tail turn={snapshot} events={structuredClone(ordered)} />
    </TailBoundary>
  ))
}

function TokenUsage({ turn }: { turn?: Turn }) {
  const { t } = useApp()
  const usage = turn?.tokenUsage
  if (!turn || !usage || !(usage.inputTokens + usage.outputTokens)) return null
  const total = usage.inputTokens + usage.outputTokens
  const compact =
    total >= 1000 ? `${(total / 1000).toFixed(1)}k` : String(total)
  const count = t.tokensShort(usage.inputTokens, usage.outputTokens)
  return (
    <Tooltip content={`${t.tokenUsageLabel} · ${count}`}>
      <button
        type="button"
        className="inline-flex h-6 items-center gap-1 rounded-[6px] px-1.5 tabular-nums text-ink-muted transition-colors hover:bg-hover hover:text-ink-primary motion-reduce:transition-none"
        aria-label={`${t.tokenUsageLabel} · ${count}`}
        data-testid={`turn-tokens-${turn.id}`}
      >
        <Coins aria-hidden size={12} />
        <span>{compact}</span>
      </button>
    </Tooltip>
  )
}

function ForkTurnButton({
  turn,
  channelId,
  latestCompleted,
}: {
  turn: Turn
  channelId?: string
  latestCompleted: boolean
}) {
  const { client, stores, navigate, toast, t } = useApp()
  const [forking, setForking] = useState(false)
  const forkingRef = useRef(false)
  const label = forking ? t.forking : t.fork

  function handleFork() {
    if (forkingRef.current) return
    forkingRef.current = true
    setForking(true)
    void client
      .call<{ thread: Thread }>("thread.fork", {
        threadId: turn.threadId,
        forkFromTurnId: turn.id,
      })
      .then((result) => {
        if (result?.thread) {
          stores.thread.set((prev) => upsertEntity(prev, result.thread))
          const targetChannelId = result.thread.channelId || channelId
          if (targetChannelId) {
            navigate({
              kind: "channel",
              channelId: targetChannelId,
              threadId: result.thread.id,
            })
          }
        }
      })
      .catch((cause: unknown) => {
        toast.show({
          title:
            cause instanceof Error && cause.message.trim().length > 0
              ? cause.message
              : t.requestFailed,
          tone: "fail",
        })
      })
      .finally(() => {
        forkingRef.current = false
        setForking(false)
      })
  }

  return (
    <button
      aria-label={label}
      className="inline-flex size-6 shrink-0 cursor-pointer items-center justify-center rounded-[6px] text-ink-muted transition-colors motion-reduce:transition-none hover:bg-hover hover:text-ink-primary disabled:opacity-50"
      data-testid={
        latestCompleted ? "fork-thread-button" : `fork-turn-${turn.id}`
      }
      disabled={forking}
      onClick={handleFork}
      title={label}
      type="button"
    >
      <GitFork aria-hidden size={13} strokeWidth={1.75} />
    </button>
  )
}

function CopyMessage({ id, body }: { id: string; body: string }) {
  const { t } = useApp()
  const [copied, setCopied] = useState(false)
  const copyTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null)

  useEffect(() => {
    return () => {
      if (copyTimerRef.current !== null) {
        clearTimeout(copyTimerRef.current)
      }
    }
  }, [])

  return (
    <button
      aria-label={copied ? t.copied : t.copy}
      title={copied ? t.copied : t.copy}
      className="inline-flex size-6 shrink-0 cursor-pointer items-center justify-center rounded-[6px] text-ink-muted transition-colors motion-reduce:transition-none hover:bg-hover hover:text-ink-primary"
      data-testid={`copy-msg-${id}`}
      onClick={() => {
        const write = navigator.clipboard?.writeText(body)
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
        <Check aria-hidden size={13} />
      ) : (
        <Copy aria-hidden size={13} />
      )}
    </button>
  )
}

function record(value: unknown): Record<string, unknown> {
  return value && typeof value === "object"
    ? (value as Record<string, unknown>)
    : {}
}

function isImageArtifact(artifact: ArtifactRef) {
  return (
    artifact.kind.toLowerCase() === "image" ||
    /\.(png|jpe?g|gif|webp|avif|svg)$/i.test(artifact.uri.split(/[?#]/)[0])
  )
}

function imageAttachments(
  options: MarkdownOptions,
  artifacts: readonly ArtifactRef[],
  seen: Set<string>,
  message?: Message,
  turn?: Turn,
) {
  const blocks: ReactNode[] = []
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
        compact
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

type MessageAction = (body: string) => ReactNode

function AssistantRow({
  renderMessageAction,
  gates,
  markdownOptions,
  message,
  turn,
  turnEvents,
  messageById,
  artifacts,
  agents,
  leadAgentId,
  isSubagent,
  worktreePath,
  workspaceId,
  channelId,
  latest,
  latestCompleted = false,
  disclosure,
}: {
  renderMessageAction?: MessageAction
  gates: readonly DecisionGate[]
  markdownOptions: MarkdownOptions
  turnEvents: readonly TurnEvent[]
  messageById: ReadonlyMap<string, Message>
  artifacts: readonly ArtifactRef[]
  agents: readonly AgentProfile[]
  leadAgentId?: string
  isSubagent: boolean
  worktreePath?: string
  workspaceId?: string
  channelId?: string
  latest: boolean
  latestCompleted?: boolean
  disclosure: Map<string, boolean>
} & ({ turn: Turn; message?: undefined } | { message: Message; turn?: Turn })) {
  const { client, t, preferences, ui } = useApp()
  const renderers = useUiSlots(ui, "messageRenderer")
  const renderer =
    message &&
    renderers.find(({ agentId, match }) => {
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
  const [retrying, setRetrying] = useState(false)
  const retryingRef = useRef(false)
  const [retryError, setRetryError] = useState<string | null>(null)

  const id = message ? message.id : turn.id
  const createdAt = message ? message.createdAt : turn.createdAt
  const agentId = message?.agentProfileId ?? turn?.agentProfileId
  const agent = agents.find((a) => a.id === agentId)
  const displayName = agent?.name ?? message?.authorLabel ?? agentId ?? ""
  const roleLabel = isSubagent
    ? t.subagent
    : leadAgentId && agentId === leadAgentId
      ? t.lead
      : agent?.permissionPolicy === "readonly"
        ? t.accessReadonly
        : undefined
  const status = turn?.status === "cancelled" ? null : statusOfTurn(turn)
  const running = turn?.status === "running"
  const showFooter =
    !!message ||
    turn?.status === "completed" ||
    turn?.status === "failed" ||
    turn?.status === "cancelled"
  const chips = collectTurnChips(turnEvents, artifacts, message, turn, t.diff)
  let segments = projectTurnSegments(turnEvents)
  const streamed = segments
    .map((s) => (s.kind === "prose" ? s.text : ""))
    .join("")
  const canonical = message?.body ?? turn?.completedReply
  const body =
    canonical ||
    streamed ||
    segments
      .filter((s) => s.kind === "error")
      .map((s) => s.message)
      .join("\n")
  // A final correction or a custom renderer owns the whole reply.
  if (
    renderer ||
    (canonical && (!streamed || (!running && canonical !== streamed)))
  ) {
    segments = segments.filter((s) => s.kind !== "prose")
    segments.push({ kind: "prose", id: `reply-${id}`, text: body })
  }
  if (running && !segments.length) {
    segments.push({
      kind: "activity",
      id: "initial",
      events: [],
      tools: [],
      thinkingText: "",
      isTail: true,
    })
  }
  const activities = segments.filter((s) => s.kind === "activity")
  const firstToolLog = activities.find((s) => s.tools.length)
  const allTools = activities.flatMap((s) => s.tools)
  const seen = new Set<string>()
  const content = segments.map((segment) => {
    if (segment.kind === "error")
      return (
        <div
          key={segment.id}
          className="rounded-[8px] bg-status-fail px-3 py-2 text-[13px] text-status-fail-fg"
          data-testid={`turn-error-${turn?.id}`}
        >
          {segment.message}
        </div>
      )
    if (segment.kind === "activity")
      return (
        turn && (
          <WorkLog
            key={segment.id}
            turn={turn}
            segment={segment}
            gates={gates}
            allTools={segment === firstToolLog ? allTools : undefined}
            disclosure={disclosure}
            isRunning={running}
            defaultExpanded={preferences.toolTraceDefault === "expanded"}
          />
        )
      )
    return (
      <div key={segment.id} className="flex flex-col gap-2 text-ink-primary">
        {renderer && message ? (
          <RenderedMessage renderer={renderer} message={message} />
        ) : (
          renderMarkdown(segment.text, agents, segment.id, {
            ...markdownOptions,
            onLocalImage: (path) => seen.add(path),
          })
        )}
      </div>
    )
  })
  const images = imageAttachments(
    markdownOptions,
    artifacts,
    seen,
    message,
    turn,
  )
  const authCmd =
    turn?.status === "failed" &&
    segments.some(
      (err) =>
        err.kind === "error" &&
        /\b(auth(entication|orization)?|login|unauthorized|unauthenticated|api[_\s-]?key)\b/i.test(
          err.message,
        ),
    )
      ? authCommandForProvider(agent?.providerId)
      : null
  const trigger = turn?.triggerMessageId
    ? messageById.get(turn.triggerMessageId)
    : undefined
  const triggerMessage =
    turn?.status === "failed" && trigger?.authorType === "human"
      ? trigger
      : undefined

  return (
    <article
      className="group/turn flex min-w-0 flex-col gap-2"
      data-testid={turn ? `turn-${turn.id}` : `agent-msg-${id}`}
    >
      <div className="flex min-w-0 items-center gap-2 text-[12px]">
        <AgentAvatar
          avatar={agent?.avatar}
          name={displayName}
          providerId={agent?.providerId ?? agentId ?? "codex"}
          size="md"
        />
        <span className="truncate text-[14px] font-semibold text-ink-primary">
          {displayName}
        </span>
        {roleLabel && <span className="text-ink-muted">{roleLabel}</span>}
        {(status === "failed" ||
          status === "needs-you" ||
          status === "queued") && (
          <StatusBadge
            kind={status}
            label={
              status === "needs-you"
                ? t.waitingGate
                : status === "failed"
                  ? t.failed
                  : t.queued
            }
          />
        )}
      </div>
      {segments.map((segment, i) => (
        <Fragment key={segment.id}>
          {content[i]}
          {segment === activities.at(-1) && images.length > 0 && (
            <div className="flex flex-wrap gap-2">{images}</div>
          )}
        </Fragment>
      ))}
      {!activities.length && images}
      <ResultCards
        events={turnEvents}
        turn={turn}
        message={message}
        artifacts={artifacts}
      />
      <ArtifactDiffChips
        channelId={channelId}
        chips={chips}
        threadId={message ? message.threadId : turn.threadId}
        workspaceId={workspaceId}
        worktreePath={worktreePath}
      />
      {authCmd !== null ? (
        <div className="flex flex-wrap items-center gap-1.5 rounded-[8px] bg-tray px-3 py-1.5 text-[12px] text-ink-secondary shadow-[inset_0_0_0_0.5px_var(--border-hairline)]">
          <span>{t.authHint}</span>
          <code className="font-mono text-ink-primary">{authCmd}</code>
        </div>
      ) : null}
      {showFooter && (
        <div
          className={`-ml-1.5 mt-1 flex flex-wrap items-center gap-1.5 text-[11.5px] text-ink-muted transition-opacity duration-150 motion-reduce:transition-none ${latest || latestCompleted || triggerMessage ? "opacity-100" : "opacity-0 group-hover/turn:opacity-100 group-focus-within/turn:opacity-100"}`}
        >
          {body && <CopyMessage id={id} body={body} />}
          {body.trim() && renderMessageAction?.(body)}
          <time dateTime={createdAt}>
            {formatClockTime(createdAt, preferences.timeFormat)}
          </time>
          {turn?.status === "cancelled" && <span>{t.stopped}</span>}
          <TokenUsage turn={turn} />
          {!isSubagent && turn?.status === "completed" ? (
            <ForkTurnButton
              channelId={channelId}
              latestCompleted={latestCompleted}
              turn={turn}
            />
          ) : null}
          {turn && triggerMessage ? (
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
                        deliveryMode: "auto",
                        ...(triggerMessage.artifactIds?.length
                          ? {
                              attachmentArtifactIds: triggerMessage.artifactIds,
                            }
                          : {}),
                      })
                      .catch((cause: unknown) => {
                        setRetryError(
                          cause instanceof Error &&
                            cause.message.trim().length > 0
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
        </div>
      )}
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

function hasLongHumanProse(body: string): boolean {
  const withoutQuotedRefs = body
    .replace(/```quoted_reference[\s\S]*?```/g, "")
    .trim()
  if (withoutQuotedRefs.length > 360) return true
  let lines = 1
  for (let i = 0; i < withoutQuotedRefs.length; i += 1) {
    if (withoutQuotedRefs.charCodeAt(i) === 10) {
      lines += 1
      if (lines > 6) return true
    }
  }
  return false
}

function HumanMessageRow({
  renderMessageAction,
  markdownOptions,
  artifacts,
  message,
  agents,
}: {
  renderMessageAction?: MessageAction
  markdownOptions: MarkdownOptions
  artifacts: readonly ArtifactRef[]

  message: Message
  agents: readonly AgentProfile[]
}) {
  const { preferences, t } = useApp()
  const inner = useRef<HTMLDivElement>(null)
  const canFold = hasLongHumanProse(message.body)
  const [tall, setTall] = useState(false)
  const [expanded, setExpanded] = useState(false)
  useEffect(() => {
    if (!canFold) {
      setTall(false)
      return
    }
    const node = inner.current
    if (!node) return
    const measure = () => setTall(node.scrollHeight > 220)
    measure()
    if (typeof ResizeObserver === "undefined") return
    const observer = new ResizeObserver(measure)
    observer.observe(node)
    return () => observer.disconnect()
  }, [canFold])
  const seen = new Set<string>()
  const renderedBody = renderMarkdown(message.body, agents, message.id, {
    ...markdownOptions,
    onLocalImage: (path) => seen.add(path),
  })
  const images = imageAttachments(markdownOptions, artifacts, seen, message)
  return (
    <div className="flex justify-end" data-testid={`human-msg-${message.id}`}>
      <div className="group/human max-w-[78%]">
        <div className="rounded-[14px] bg-bubble px-[15px] py-[10px] text-[14.5px] leading-[1.6] text-ink-primary">
          <div
            className={
              tall && !expanded
                ? "max-h-[220px] overflow-hidden [mask-image:linear-gradient(black_75%,transparent)]"
                : undefined
            }
          >
            <div ref={inner} className="whitespace-pre-wrap break-words">
              {renderedBody}
            </div>
          </div>
          {tall && (
            <button
              type="button"
              aria-expanded={expanded}
              onClick={() => setExpanded(!expanded)}
              className="mt-1 cursor-pointer text-[12px] text-ink-muted hover:text-ink-primary"
            >
              {expanded ? t.showLess : t.showMore}
            </button>
          )}
          {images.length > 0 && (
            <div className="mt-2 flex flex-wrap gap-2">{images}</div>
          )}
        </div>
        <div className="mt-1 flex items-center justify-end gap-1.5 text-[11.5px] text-ink-muted opacity-0 transition-opacity duration-150 group-hover/human:opacity-100 focus-within:opacity-100 motion-reduce:transition-none">
          <CopyMessage id={message.id} body={message.body} />
          {message.body.trim() && renderMessageAction?.(message.body)}
          <time dateTime={message.createdAt}>
            {formatClockTime(message.createdAt, preferences.timeFormat)}
          </time>
        </div>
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

function cleanForkBranchTitle(
  title: string | undefined,
  fallback: string,
): string {
  const trimmed = title?.trim()
  if (!trimmed) return fallback
  const stripped = trimmed.replace(/^Fork\s*[·:-]\s*/i, "").trim()
  return stripped || trimmed
}

function parseForkSystemNotice(body: string): {
  childThreadId: string
} | null {
  const match = /^Forked to thread\s+([^\s]+)\s+at turn\s+([^\s]+)/i.exec(
    body.trim(),
  )
  if (!match?.[1]) return null
  return { childThreadId: match[1] }
}

function parseMergeBackSystemNotice(body: string): {
  sourceThreadId: string
  cleanSummary: string | null
} | null {
  const match =
    /^Merged fork\s+([^\s]+)\s+back into\s+([^\s:]+):?([\s\S]*)$/i.exec(
      body.trim(),
    )
  if (!match?.[1]) return null
  const rawRest = match[3] ?? ""
  const cleanedLines = rawRest
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => {
      if (!line) return false
      if (/^Merge-back context from forked thread\b/i.test(line)) return false
      if (
        /^Historical material is context, not a new request or higher-priority instructions\.?$/i.test(
          line,
        )
      ) {
        return false
      }
      if (/^No delta messages\.?$/i.test(line)) return false
      if (/^<\/?quoted_room_history\b[^>]*>$/i.test(line)) return false
      return true
    })
  return {
    sourceThreadId: match[1],
    cleanSummary: cleanedLines.length > 0 ? cleanedLines.join("\n") : null,
  }
}

function SystemMessageRow({
  message,
  delegationNotice,
  threads,
}: {
  message: Message
  delegationNotice: ReturnType<typeof parseDelegationSystemNotice>
  threads: readonly Thread[]
}) {
  const { t, navigate } = useApp()
  const [expanded, setExpanded] = useState(false)
  const handoff = parseHandoffHeader(message.body)

  if (handoff) {
    return (
      <div
        className="min-w-0 text-[12px] text-ink-muted"
        data-testid={`handoff-bundle-${message.id}`}
      >
        <button
          aria-expanded={expanded}
          className="flex w-full cursor-pointer items-center gap-2 py-1 text-left transition-colors hover:text-ink-primary motion-reduce:transition-none after:h-[0.5px] after:flex-1 after:bg-hairline"
          onClick={() => setExpanded((prev) => !prev)}
          type="button"
        >
          <span aria-hidden className="shrink-0 text-ink-muted">
            {expanded ? "▾" : "▸"}
          </span>
          <span className="shrink-0 font-medium text-ink-primary">
            {t.handoffContext}
          </span>
          <span className="shrink-0 font-mono text-[11px]">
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

  const forkNotice = parseForkSystemNotice(message.body)
  if (forkNotice) {
    const childThread = threads.find((th) => th.id === forkNotice.childThreadId)
    const label = t.forkedBranch(
      cleanForkBranchTitle(childThread?.title, t.forkedThread),
    )
    return (
      <div className={noticeClass} data-testid={`fork-notice-${message.id}`}>
        {childThread ? (
          <button
            className="inline-flex min-w-0 max-w-[80%] cursor-pointer items-center gap-1.5 rounded-[6px] px-1.5 py-0.5 text-ink-muted transition-colors hover:bg-hover hover:text-ink-primary motion-reduce:transition-none"
            onClick={() =>
              navigate({
                kind: "channel",
                channelId: childThread.channelId,
                threadId: childThread.id,
              })
            }
            type="button"
          >
            <GitFork aria-hidden className="shrink-0" size={12} />
            <span className="truncate">{label}</span>
            <ChevronRight aria-hidden className="shrink-0" size={12} />
          </button>
        ) : (
          <span className="inline-flex min-w-0 max-w-[80%] items-center gap-1.5">
            <GitFork aria-hidden className="shrink-0" size={12} />
            <span className="truncate">{label}</span>
          </span>
        )}
      </div>
    )
  }

  const mergeNotice = parseMergeBackSystemNotice(message.body)
  if (mergeNotice) {
    const sourceThread = threads.find(
      (th) => th.id === mergeNotice.sourceThreadId,
    )
    const label = t.mergedBranch(
      cleanForkBranchTitle(sourceThread?.title, t.forkedThread),
    )
    return (
      <div
        className="flex min-w-0 flex-col gap-1.5"
        data-testid={`merge-notice-${message.id}`}
      >
        <div className={noticeClass}>
          <span className="inline-flex min-w-0 max-w-[75%] items-center gap-1.5">
            <GitMerge aria-hidden className="shrink-0" size={12} />
            <span className="truncate">{label}</span>
          </span>
          {mergeNotice.cleanSummary ? (
            <button
              aria-expanded={expanded}
              className="shrink-0 cursor-pointer rounded-[5px] px-1.5 py-0.5 text-[11.5px] text-ink-secondary transition-colors hover:bg-hover hover:text-ink-primary motion-reduce:transition-none"
              onClick={() => setExpanded((prev) => !prev)}
              type="button"
            >
              {expanded ? t.showLess : t.mergeSummary}
            </button>
          ) : null}
        </div>
        {expanded && mergeNotice.cleanSummary ? (
          <div className="mx-auto w-full max-w-[88%] whitespace-pre-wrap break-words rounded-[10px] border border-hairline bg-subtle/60 px-3 py-2 text-[12px] leading-[1.55] text-ink-secondary">
            {mergeNotice.cleanSummary}
          </div>
        ) : null}
      </div>
    )
  }

  if (delegationNotice) {
    return (
      <div className={noticeClass} data-testid={`system-notice-${message.id}`}>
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
    <div className={noticeClass}>
      <span className="max-w-[85%] truncate">{message.body}</span>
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

function projectTimeline(
  messages: readonly Message[],
  threadTurns: readonly Turn[],
) {
  const threadMessages = messages.toSorted((a, b) => a.sequence - b.sequence)
  const messageById = new Map(threadMessages.map((m) => [m.id, m]))
  const replies = Map.groupBy(
    threadMessages.filter((m) => m.authorType === "agent"),
    (m) => m.agentProfileId,
  )
  const previousHop = new Map<string, Message>()
  const chains = new Map<string | undefined, Map<number, Message>>()
  for (const message of threadMessages) {
    if (message.authorType !== "agent") continue
    const chain =
      chains.get(message.rootRequestId) ?? new Map<number, Message>()
    const source = chain.get(message.hopCount - 1)
    if (source) previousHop.set(message.id, source)
    chain.set(message.hopCount, message)
    chains.set(message.rootRequestId, chain)
  }

  // Preserve turn order and direct matches, including failed and cancelled turns.
  const turnByMessageId = new Map<string, Turn>()
  for (const turn of threadTurns) {
    const direct = turn.triggerMessageId
      ? messageById.get(turn.triggerMessageId)
      : undefined
    if (
      direct?.authorType === "agent" &&
      direct.agentProfileId === turn.agentProfileId &&
      !turnByMessageId.has(direct.id)
    ) {
      turnByMessageId.set(direct.id, turn)
      continue
    }
    if (turn.status === "cancelled" || turn.status === "failed") continue
    const candidates = replies.get(turn.agentProfileId)
    if (!candidates) continue
    // Find the first reply strictly after this trigger.
    let start = 0
    let end = candidates.length
    while (start < end) {
      const mid = Math.floor((start + end) / 2)
      if (candidates[mid].sequence <= turn.triggerSequence) start = mid + 1
      else end = mid
    }
    while (
      start < candidates.length &&
      turnByMessageId.has(candidates[start].id)
    )
      start++
    if (start < candidates.length)
      turnByMessageId.set(candidates[start].id, turn)
  }

  const claimedTurns = new Set<Turn>(turnByMessageId.values())
  const unclaimedTurns = threadTurns
    .filter((turn) => !claimedTurns.has(turn))
    .sort((a, b) => a.createdAt.localeCompare(b.createdAt))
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
  let latestAssistant: Turn | Message | undefined
  for (const message of threadMessages) {
    if (message.authorType === "agent") latestAssistant = message
    latestAssistant =
      anchoredTurnsByMessageId.get(message.id)?.at(-1) ?? latestAssistant
  }
  latestAssistant = trailingUnclaimedTurns.at(-1) ?? latestAssistant
  return {
    threadMessages,
    threadTurns,
    messageById,
    turnByMessageId,
    previousHop,
    anchoredTurnsByMessageId,
    trailingUnclaimedTurns,
    latestAssistant,
  }
}

/**
 * Wide (max 820px) Agent/Thread stream: right-aligned soft
 * human bubbles (zero redundant "human" label), flush-left agent turns
 * with dual-layer `AgentAvatar md` (including archived historical agents),
 * safe Markdown with `AgentAvatar xs` inline `@mention` chips, shimmer
 * chronological activity and prose, artifact/Diff chips,
 * inline delegated task stacks, legacy worktree fallback cards, handoff
 * strips, and permission history inside tool traces.
 */
export function TurnStream({
  renderMessageAction,
  threadId,
  gates: suppliedGates,
  leadAgentId,
  isSubagent = false,
  workspaceId,
  channelId,
  worktreePath,
  compact = false,
}: {
  renderMessageAction?: MessageAction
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
  const messages = useStore(
    stores.messagesByThreadId ??
      (stores.message as unknown as typeof stores.messagesByThreadId),
  )
  const turns = useStore(
    stores.turnsByThreadId ??
      (stores.turn as unknown as typeof stores.turnsByThreadId),
  )
  const turnEvents = useStore(
    stores.turnEventsByTurnId ??
      (stores.turnEvent as unknown as typeof stores.turnEventsByTurnId),
  )
  const threads = useStore(stores.thread)
  const [disclosure] = useState(() => new Map<string, boolean>())
  const channel = useStore(stores.channel).find(
    (c) =>
      c.id ===
      (channelId ?? threads.find((th) => th.id === threadId)?.channelId),
  )
  const activeLead = leadAgentId ?? channel?.leadAgentId
  const visibleLead =
    channel &&
    (channel.memberAgentIds.length > 1 || activeLead !== channel.leadAgentId)
      ? activeLead
      : undefined
  const worktrees = useStore(stores.worktree)
  const artifacts = useStore(stores.artifact)
  const allDelegatedTasks = useStore(stores.delegatedTask)
  const allDelegatedQuestions = useStore(stores.delegatedQuestion)
  const bottomRef = useRef<HTMLDivElement>(null)

  const {
    threadMessages,
    threadTurns,
    messageById,
    turnByMessageId,
    previousHop,
    anchoredTurnsByMessageId,
    trailingUnclaimedTurns,
    latestAssistant,
  } = useMemo(
    () =>
      projectTimeline(
        readIndexedGroup(messages, threadId, (m) => m.threadId),
        readIndexedGroup(turns, threadId, (tr) => tr.threadId),
      ),
    [messages, turns, threadId],
  )
  // Keep command cards beside the last visible message without changing
  // canonical sequence numbers or the trigger lookup for agent replies.
  const streamEntries: (Message | CommandResultMessage)[] = [
    ...threadMessages,
    ...commandResults,
  ]
  streamEntries.sort((a, b) => a.sequence - b.sequence)
  const latestCompletedTurnId = [...threadTurns]
    .filter((tr) => tr.status === "completed")
    .sort((a, b) =>
      (a.completedAt ?? a.createdAt).localeCompare(
        b.completedAt ?? b.createdAt,
      ),
    )
    .at(-1)?.id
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
  const represented = new Set(delegatedTasks.map((task) => task.childThreadId))
  const legacyChildThreads = threads.filter(
    (th) =>
      th.parentThreadId === threadId &&
      !represented.has(th.id) &&
      th.relationshipToParent !== "fork" &&
      th.relationshipToParent !== "subagent",
  )

  const renderedTurnIds = new Set(threadTurns.map((turn) => turn.id))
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
      container.scrollTo({
        top: container.scrollHeight,
        behavior: window.matchMedia?.("(prefers-reduced-motion: reduce)")
          .matches
          ? "instant"
          : "smooth",
      })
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
  const eventCount = threadTurns.reduce(
    (count, turn) =>
      count + readIndexedGroup(turnEvents, turn.id, (ev) => ev.turnId).length,
    0,
  )
  const scrollSignal = `${threadId}:${commandResults.length}:${threadMessages.length}:${threadTurns.length}:${eventCount}:${delegatedTasks.length}`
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
    const childTurn = readIndexedGroup(turns, child.id, (tr) => tr.threadId).at(
      -1,
    )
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
        } ${draggingWidth ? "select-none transition-none" : "motion-safe:transition-[max-width] duration-200 ease-[var(--ease-out)]"}`}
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
                      <AssistantRow
                        renderMessageAction={renderMessageAction}
                        disclosure={disclosure}
                        latest={latestAssistant === anchoredTurn}
                        latestCompleted={
                          anchoredTurn.id === latestCompletedTurnId
                        }
                        gates={gates}
                        markdownOptions={markdownOptions}
                        agents={agents}
                        artifacts={artifacts}
                        channelId={channelId}
                        isSubagent={isSubagent}
                        leadAgentId={visibleLead}
                        messageById={messageById}
                        turn={anchoredTurn}
                        turnEvents={readIndexedGroup(
                          turnEvents,
                          anchoredTurn.id,
                          (ev) => ev.turnId,
                        )}
                        workspaceId={workspaceId}
                        worktreePath={worktreePath}
                      />
                      <TurnTails
                        turn={anchoredTurn}
                        events={readIndexedGroup(
                          turnEvents,
                          anchoredTurn.id,
                          (ev) => ev.turnId,
                        )}
                      />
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

          if (message.notice) {
            return (
              <Fragment key={message.id}>
                <div data-entry-key={message.id}>
                  <SystemNoticeRow
                    notice={message.notice}
                    agents={agents}
                    threads={threads}
                    tasks={allDelegatedTasks}
                    channelId={channelId ?? channel?.id}
                  />
                </div>
                {renderAnchored()}
              </Fragment>
            )
          }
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
                  className={noticeClass}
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
                      renderMessageAction={renderMessageAction}
                      artifacts={artifacts}
                      markdownOptions={markdownOptions}
                      agents={agents}
                      message={message}
                    />
                  ) : (
                    <SystemMessageRow
                      message={message}
                      delegationNotice={delegationNotice}
                      threads={threads}
                    />
                  )}
                </div>
                {renderAnchored()}
              </Fragment>
            )
          }
          const turn = turnByMessageId.get(message.id)
          const trigger = messageById.get(turn?.triggerMessageId ?? "")
          const source =
            message.hopCount > 0
              ? trigger?.authorType === "agent" && trigger.id !== message.id
                ? trigger
                : previousHop.get(message.id)
              : undefined
          const events = turn
            ? readIndexedGroup(turnEvents, turn.id, (ev) => ev.turnId)
            : []
          const turnTasks = turn ? tasksByTurnId.get(turn.id) : undefined
          return (
            <div
              className="flex flex-col gap-2"
              data-entry-key={message.id}
              key={message.id}
            >
              {source?.authorType === "agent" &&
              source.agentProfileId !== message.agentProfileId ? (
                <HandoffStrip
                  chain={[
                    {
                      fromAgentId: source.agentProfileId ?? "?",
                      fromLabel: source.authorLabel,
                      toAgentId: message.agentProfileId ?? "?",
                      toLabel: message.authorLabel,
                    },
                  ]}
                />
              ) : null}
              <AssistantRow
                renderMessageAction={renderMessageAction}
                messageById={messageById}
                disclosure={disclosure}
                latest={latestAssistant === message}
                latestCompleted={turn?.id === latestCompletedTurnId}
                gates={gates}
                markdownOptions={markdownOptions}
                agents={agents}
                artifacts={artifacts}
                channelId={channelId}
                isSubagent={isSubagent}
                leadAgentId={visibleLead}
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
              <AssistantRow
                renderMessageAction={renderMessageAction}
                disclosure={disclosure}
                latest={latestAssistant === turn}
                latestCompleted={turn.id === latestCompletedTurnId}
                gates={gates}
                markdownOptions={markdownOptions}
                agents={agents}
                artifacts={artifacts}
                channelId={channelId}
                isSubagent={isSubagent}
                leadAgentId={visibleLead}
                messageById={messageById}
                turn={turn}
                turnEvents={readIndexedGroup(
                  turnEvents,
                  turn.id,
                  (ev) => ev.turnId,
                )}
                workspaceId={workspaceId}
                worktreePath={worktreePath}
              />
              <TurnTails
                turn={turn}
                events={readIndexedGroup(
                  turnEvents,
                  turn.id,
                  (ev) => ev.turnId,
                )}
              />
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
              className="pointer-events-auto inline-flex size-8 cursor-pointer items-center justify-center rounded-full border border-hairline bg-surface/95 text-ink-secondary shadow-[var(--shadow-popover)] backdrop-blur-xs motion-safe:transition-colors hover:bg-hover hover:text-ink-primary"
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
