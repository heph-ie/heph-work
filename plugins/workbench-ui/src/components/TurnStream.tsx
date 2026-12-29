import type {
  AgentProfile,
  ArtifactRef,
  DecisionGate,
  Message,
  Thread,
  Turn,
  TurnEvent,
} from "@heph/protocol"
import { Dialog as Modal, SurfaceCard, Tooltip } from "@heph/ui"
import { ArrowDown, Coins, GitFork, RotateCcw } from "lucide-react"
import {
  Component,
  Fragment,
  memo,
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
import { providerSubagents } from "../lib/provider-subagents.js"
import { providerText } from "../lib/provider-text.js"
import { projectTimeline, type StreamEntry } from "../lib/stream-entries.js"
import { type StreamBlock, streamSpacing } from "../lib/stream-spacing.js"
import { projectTurnSegments } from "../lib/turn-segments.js"
import { useStreamScroll } from "../lib/useStreamScroll.js"
import { AgentAvatar } from "../primitives/AgentAvatar.js"
import { Button } from "../primitives/Button.js"
import { ResizeGrip } from "../primitives/ResizeGrip.js"
import { StatusBadge, type StatusKind } from "../primitives/StatusBadge.js"
import { type MessageCard, readIndexedGroup } from "../stores.js"
import { DelegationRoster } from "./DelegationRoster.js"
import { HandoffStrip } from "./HandoffStrip.js"
import {
  CopyMessage,
  CreateTask,
  FillComposer,
  MessageActions,
  RetryMessage,
} from "./MessageActions.js"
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

const TurnTails = memo(function TurnTails({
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
})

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

function ArtifactCards({
  turn,
  message,
  renderers,
  artifacts,
}: {
  turn?: Turn
  message: Message
  renderers: readonly MessageRendererSpec[]
  artifacts: readonly ArtifactRef[]
}) {
  if (
    !renderers.some(
      ({ match }) => match && "kind" in match && match.kind === "artifact",
    )
  )
    return null
  return (
    <>
      {artifacts.map((artifact) => {
        if (
          !message.artifactIds?.includes(artifact.id) &&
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
              message={message}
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

const AssistantRow = memo(function AssistantRow({
  entry,
  showIdentity,
  channelRole,
  boundaries,
  gates,
  markdownOptions,
  turnEvents,
  artifacts,
  agents,
  leadAgentId,
  isSubagent,
  worktreePath,
  workspaceId,
  channelId,
  latest,
  latestCompleted = false,
}: {
  entry: Extract<StreamEntry, { kind: "assistant" }>
  showIdentity: boolean
  channelRole: boolean
  boundaries: readonly string[]
  gates: readonly DecisionGate[]
  markdownOptions: MarkdownOptions
  turnEvents: readonly TurnEvent[]
  artifacts: readonly ArtifactRef[]
  agents: readonly AgentProfile[]
  leadAgentId?: string
  isSubagent: boolean
  worktreePath?: string
  workspaceId?: string
  channelId?: string
  latest: boolean
  latestCompleted?: boolean
}) {
  const { message, turn, trigger } = entry
  const { t, preferences, ui, stores } = useApp()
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
        : channelRole
          ? t.streamMember
          : undefined
  const status = turn?.status === "cancelled" ? null : statusOfTurn(turn)
  const running = turn?.status === "running" || turn?.status === "waiting_gate"
  const showFooter =
    !!message ||
    turn?.status === "completed" ||
    turn?.status === "failed" ||
    turn?.status === "cancelled"
  const chips = collectTurnChips(turnEvents, artifacts, message, turn, t.diff)
  const pluginToolNames = new Set(
    renderers.flatMap(({ match }) =>
      match && "kind" in match && match.kind === "tool" ? [match.name] : [],
    ),
  )
  const parent: Message = message ?? {
    id: turn.id,
    threadId: turn.threadId,
    sequence: turn.triggerSequence,
    authorType: "agent",
    authorLabel: turn.agentProfileId,
    agentProfileId: turn.agentProfileId,
    body: turn.completedReply ?? "",
    hopCount: 0,
    createdAt: turn.createdAt,
  }
  let segments = projectTurnSegments(turnEvents, {
    threadId: parent.threadId,
    gates,
    pluginToolNames,
    boundaries: cutsWithin(turnEvents, boundaries),
  })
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
  if (
    running &&
    !segments.length &&
    !turnEvents.some((e) => e.kind === "tool_call" || e.kind === "tool_result")
  ) {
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
    if (segment.kind === "plugin") {
      const { tool } = segment
      const renderer = matchCard(renderers, "tool", tool.name)
      return (
        renderer && (
          <RenderedMessage
            key={segment.id}
            renderer={renderer}
            message={parent}
            card={{ kind: "tool", name: tool.name, payload: tool }}
          />
        )
      )
    }
    if (segment.kind === "error")
      return (
        <div
          key={segment.id}
          className="rounded-[8px] bg-status-fail px-3 py-2 text-[13px] text-status-fail-fg"
          data-testid={`turn-error-${turn?.id}`}
        >
          {segment.message || t.failed}
        </div>
      )
    if (segment.kind === "activity")
      return (
        turn && (
          <WorkLog
            key={segment.id}
            turn={turn}
            segment={segment}
            workspaceId={workspaceId}
            channelId={channelId}
            worktreePath={worktreePath}
            gates={gates}
            allTools={segment === firstToolLog ? allTools : undefined}
            disclosure={stores.workLogDisclosure}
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
  const fullTurn = () => {
    const prompt = trigger?.authorType === "human" ? [trigger.body] : []
    const blocks = segments.flatMap((segment) => {
      if (segment.kind === "prose") return [segment.text]
      if (segment.kind === "error") return [segment.message || t.failed]
      if (segment.kind === "plugin") {
        const { name, target, status, resultExcerpt } = segment.tool
        return [
          [name, target, status, resultExcerpt].filter(Boolean).join(" · "),
        ]
      }
      return [
        segment.thinkingText,
        ...segment.tools.map((tool) =>
          providerText(
            [
              tool.name,
              tool.command ?? tool.target,
              tool.status,
              tool.resultExcerpt,
            ]
              .filter(Boolean)
              .join(" · "),
          ),
        ),
      ]
    })
    return [...prompt, displayName, ...blocks].filter(Boolean).join("\n\n")
  }
  const triggerMessage =
    turn?.status === "failed" && trigger?.authorType === "human"
      ? trigger
      : undefined

  const showStatus =
    status === "failed" || status === "needs-you" || status === "queued"
  const hasHeader = showIdentity || showStatus
  const persistent = latest || !!triggerMessage || turn?.status === "cancelled"
  const actions = showFooter && (
    <MessageActions persistent={persistent}>
      {body && <CopyMessage id={id} kind="answer" text={body} />}
      {body && <CopyMessage id={id} kind="turn" text={fullTurn} />}
      {turn?.status === "completed" && (
        <ForkTurnButton
          channelId={channelId}
          latestCompleted={latestCompleted}
          turn={turn}
        />
      )}
      <CreateTask
        body={body}
        workspaceId={workspaceId}
        channelId={channelId}
        threadId={message ? message.threadId : turn.threadId}
      />
      <time dateTime={createdAt}>
        {formatClockTime(createdAt, preferences.timeFormat)}
      </time>
      {turn?.status === "cancelled" && <span>{t.stopped}</span>}
      <TokenUsage turn={turn} />
      {turn && triggerMessage && (
        <RetryMessage message={triggerMessage} failedTurnId={turn.id} />
      )}
    </MessageActions>
  )
  const segmentBlocks: StreamBlock[] = segments.map((s) =>
    s.kind === "prose" ? entry.block : { kind: "work" },
  )
  return (
    <article
      aria-label={[displayName, roleLabel].filter(Boolean).join(" · ")}
      className="group/message @container flex min-w-0 flex-col gap-2"
      data-testid={turn ? `turn-${turn.id}` : `agent-msg-${id}`}
    >
      {hasHeader && (
        <div className="flex min-w-0 items-center gap-2 text-[12px]">
          {showIdentity && (
            <>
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
            </>
          )}
          {showStatus && (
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
          {!persistent && actions && (
            <div className="ml-auto shrink-0">{actions}</div>
          )}
        </div>
      )}
      <div className="flex min-w-0 items-start gap-2">
        <div className="flex min-w-0 flex-1 flex-col">
          {segments.map((segment, i) => (
            <div
              key={segment.id}
              style={{
                marginTop: streamSpacing(
                  segmentBlocks[i - 1] ?? null,
                  segmentBlocks[i],
                ),
              }}
            >
              {content[i]}
              {segment === activities.at(-1) && images.length > 0 && (
                <div className="flex flex-wrap gap-2">{images}</div>
              )}
            </div>
          ))}
        </div>
        {!hasHeader && !persistent && actions}
      </div>
      {!activities.length && images}
      <ArtifactCards
        renderers={renderers}
        turn={turn}
        message={parent}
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
      {persistent && actions}
    </article>
  )
})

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

const HumanMessageRow = memo(function HumanMessageRow({
  workspaceId,
  channelId,
  markdownOptions,
  artifacts,
  message,
  agents,
}: {
  workspaceId?: string
  channelId?: string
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
    <div
      className="group/message @container flex flex-row-reverse items-center gap-2 [@media(hover:none)]:flex-col [@media(hover:none)]:items-end [@media(hover:none)]:gap-1"
      data-testid={`human-msg-${message.id}`}
    >
      <div className="min-w-0 max-w-[78%] rounded-[14px] bg-bubble px-[15px] py-[10px] text-[14.5px] leading-[1.6] text-ink-primary">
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
      <MessageActions>
        <CopyMessage id={message.id} text={message.body} />
        {message.body.trim() && <FillComposer message={message} />}
        <RetryMessage message={message} />
        <CreateTask
          body={message.body}
          workspaceId={workspaceId}
          channelId={channelId}
          threadId={message.threadId}
        />
        <time dateTime={message.createdAt}>
          {formatClockTime(message.createdAt, preferences.timeFormat)}
        </time>
      </MessageActions>
    </div>
  )
})

// Only timestamps inside the turn can split its work groups. Binary search
// keeps a long settled history out of the per-row rendering path.
function cutsWithin(events: readonly TurnEvent[], times: readonly string[]) {
  if (events.length < 2 || !times.length) return []
  const start = events[0].createdAt
  const end = events[events.length - 1].createdAt
  let lo = 0,
    hi = times.length
  while (lo < hi) {
    const mid = (lo + hi) >>> 1
    if (times[mid] <= start) lo = mid + 1
    else hi = mid
  }
  const cuts: string[] = []
  while (lo < times.length && times[lo] <= end) cuts.push(times[lo++])
  return cuts
}

const noEvents: readonly never[] = []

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
  const { stores, t, streamWidth, setStreamWidth, ui, client } = useApp()
  const renderers = useUiSlots(ui, "messageRenderer")
  const commands = useStore(stores.commandResult)
  const storedGates = useStore(stores.gate)
  const gates = suppliedGates ?? storedGates
  const workspaces = useStore(stores.workspace)
  const [lightboxImage, setLightboxImage] = useState<{
    src: string
    alt: string
  } | null>(null)
  const markdownOptions = useMemo<MarkdownOptions>(
    () => ({
      labels: { copy: t.copy, copied: t.copied },
      basePath:
        worktreePath ?? workspaces.find((w) => w.id === workspaceId)?.rootPath,
      onOpenImage: (src, alt) => setLightboxImage({ src, alt }),
    }),
    [t, worktreePath, workspaces, workspaceId],
  )
  const dragWidthRef = useRef<number | null>(null)
  const widthPillRef = useRef<HTMLDivElement>(null)
  const [draggingWidth, setDraggingWidth] = useState(false)
  const streamContainerRef = useRef<HTMLDivElement>(null)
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
  const thread = threads.find((th) => th.id === threadId)
  channelId ??= thread?.channelId
  workspaceId ??= thread?.workspaceId
  const channel = useStore(stores.channel).find((c) => c.id === channelId)
  const channelRole = channel?.kind === "channel"
  const visibleLead = channelRole
    ? (leadAgentId ?? thread?.activeAgentProfileId ?? channel.leadAgentId)
    : undefined
  const worktrees = useStore(stores.worktree)
  const artifacts = useStore(stores.artifact)
  const allDelegatedTasks = useStore(stores.delegatedTask)
  const allDelegatedQuestions = useStore(stores.delegatedQuestion)
  const daemon = useStore(stores.daemon)
  const threadMessages = useMemo(
    () => readIndexedGroup(messages, threadId, (m) => m.threadId),
    [messages, threadId],
  )
  const threadTurns = useMemo(
    () => readIndexedGroup(turns, threadId, (tr) => tr.threadId),
    [turns, threadId],
  )
  const commandResults = useMemo(
    () => commands.filter((m) => m.threadId === threadId),
    [commands, threadId],
  )
  const {
    entries: timeline,
    latestAssistantId,
    latestCompletedTurnId,
  } = useMemo(
    () => projectTimeline(threadMessages, threadTurns, commandResults),
    [threadMessages, threadTurns, commandResults],
  )
  const interruptions = useMemo(
    () =>
      [
        ...threadMessages.map((m) => m.createdAt),
        ...commandResults.map((m) => m.createdAt),
        ...allDelegatedQuestions
          .filter(
            (q) =>
              q.parentThreadId === threadId || q.childThreadId === threadId,
          )
          .map((q) => q.createdAt),
      ].sort(),
    [threadMessages, commandResults, allDelegatedQuestions, threadId],
  )
  const gatesByTurn = useMemo(
    () => Map.groupBy(gates, (g) => g.turnId),
    [gates],
  )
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
  const delegatedTasks = useMemo(
    () =>
      allDelegatedTasks
        .filter((task) => task.parentThreadId === threadId && !task.detachedAt)
        .sort((a, b) => a.createdAt.localeCompare(b.createdAt)),
    [allDelegatedTasks, threadId],
  )
  const represented = new Set(delegatedTasks.map((task) => task.childThreadId))
  const legacyChildThreads = threads.filter(
    (th) =>
      th.parentThreadId === threadId &&
      !represented.has(th.id) &&
      !th.relationshipToParent,
  )
  const childCards = legacyChildThreads.map((child) => {
    const worktree = worktrees.find((wt) => wt.id === child.worktreeId)
    const childTurn = readIndexedGroup(turns, child.id, (tr) => tr.threadId).at(
      -1,
    )
    const childAgent = agents.find(
      (a) => a.id === (childTurn?.agentProfileId ?? child.activeAgentProfileId),
    )
    return {
      threadId: child.id,
      title: child.title ?? childAgent?.name ?? t.subagent,
      agentId: childAgent?.providerId ?? "?",
      agentLabel: childAgent?.name ?? "",
      avatar: childAgent?.avatar,
      workspaceId: child.workspaceId,
      channelId: child.channelId,
      status: statusOfTurn(childTurn) ?? "queued",
      worktreePath: worktree?.path,
    }
  })

  const eventSnapshot = useStore(stores.turnEvent)
  const providers = useMemo(
    () => providerSubagents(eventSnapshot, threadId),
    [eventSnapshot, threadId],
  )
  const eventCount = useMemo(
    () =>
      threadTurns.reduce(
        (count, turn) =>
          count + readIndexedGroup(turnEvents, turn.id, (e) => e.turnId).length,
        0,
      ),
    [threadTurns, turnEvents],
  )
  const [visibleTaskIds, setVisibleTaskIds] = useState<readonly string[]>([])
  const entries = useMemo(() => {
    const visible = new Set(visibleTaskIds)
    return timeline.filter(
      ({ message }) =>
        message?.notice?.kind !== "delegation_started" ||
        !visible.has(message.notice.taskId),
    )
  }, [timeline, visibleTaskIds])
  const { detached, newReplies, jumpToBottom, startIndex, loadEarlier } =
    useStreamScroll({
      contentRef: streamContainerRef,
      daemonId: daemon.endpoint?.url ?? client?.url ?? "local",
      workspaceId: workspaceId ?? "",
      threadId,
      entries,
      activityKey: `${eventCount}:${delegatedTasks.length}:${providers.length}`,
    })
  const visibleEntries = entries.slice(startIndex)
  const assigned = new Set(
    [...delegatedTasks, ...providers].map((task) => task.parentTurnId),
  )
  const rosterIndex = visibleEntries.findLastIndex(
    (row) => row.kind === "assistant" && row.turn && assigned.has(row.turn.id),
  )
  const roster =
    delegatedTasks.length || childCards.length || providers.length ? (
      <DelegationRoster
        tasks={delegatedTasks}
        cards={childCards}
        providers={providers}
        workspaceId={workspaceId}
        channelId={channelId}
        onVisibleTaskIdsChange={setVisibleTaskIds}
      />
    ) : null

  function renderEntry(entry: StreamEntry, showIdentity: boolean) {
    switch (entry.kind) {
      case "command": {
        const { message } = entry
        const renderer = matchCard(renderers, "command", message.card.name)
        return renderer ? (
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
        )
      }
      case "notice": {
        const { message } = entry
        return message.notice ? (
          <SystemNoticeRow
            messageId={message.id}
            threadId={message.threadId}
            notice={message.notice}
            agents={agents}
            threads={threads}
            tasks={allDelegatedTasks}
            channelId={channelId}
          />
        ) : (
          <div className={noticeClass}>
            <span className="max-w-[85%] whitespace-pre-wrap break-words">
              {message.authorType === "gate_resolution"
                ? t.resolved
                : message.body}
            </span>
          </div>
        )
      }
      case "human":
        return (
          <HumanMessageRow
            message={entry.message}
            agents={agents}
            artifacts={artifacts}
            markdownOptions={markdownOptions}
            workspaceId={workspaceId}
            channelId={channelId}
          />
        )
      case "assistant": {
        const { turn, source, message } = entry
        const events = turn
          ? readIndexedGroup(turnEvents, turn.id, (e) => e.turnId)
          : noEvents
        return (
          <>
            {source && message && (
              <HandoffStrip
                chain={[
                  {
                    fromAgentId:
                      agents.find((a) => a.id === source.agentProfileId)
                        ?.providerId ??
                      source.agentProfileId ??
                      "?",
                    fromLabel: source.authorLabel,
                    toAgentId: message.agentProfileId ?? "?",
                    toLabel: message.authorLabel,
                  },
                ]}
              />
            )}
            <AssistantRow
              entry={entry}
              showIdentity={showIdentity}
              channelRole={channelRole}
              latest={entry.id === latestAssistantId}
              latestCompleted={!!turn && turn.id === latestCompletedTurnId}
              gates={gatesByTurn.get(turn?.id) ?? noEvents}
              markdownOptions={markdownOptions}
              agents={agents}
              artifacts={artifacts}
              channelId={channelId}
              isSubagent={isSubagent}
              leadAgentId={visibleLead}
              turnEvents={events}
              boundaries={interruptions}
              workspaceId={workspaceId}
              worktreePath={worktreePath}
            />
            {turn && <TurnTails turn={turn} events={events} />}
          </>
        )
      }
    }
  }

  // The roster can move when a new parent turn delegates. Keep its React
  // identity independent of that turn so manual expansion survives.
  const rows = visibleEntries.map((entry, i) => {
    const previous = visibleEntries[i - 1]?.block ?? null
    const sameSpeaker =
      previous?.kind === "prose" &&
      entry.block.kind === "prose" &&
      previous.speaker === entry.block.speaker &&
      !(entry.kind === "assistant" && entry.source)
    return (
      <div
        key={entry.id}
        data-entry-key={entry.id}
        className="flex min-w-0 flex-col gap-2"
        style={{ marginTop: streamSpacing(previous, entry.block) }}
      >
        {renderEntry(entry, !sameSpeaker)}
      </div>
    )
  })
  if (roster)
    rows.splice(
      rosterIndex < 0 ? rows.length : rosterIndex + 1,
      0,
      <div className="mt-1" key={`roster:${threadId}`}>
        {roster}
      </div>,
    )

  return (
    <div className={compact ? "" : "w-full px-8"}>
      <div
        className={`relative mx-auto flex w-full flex-col ${
          compact ? "max-w-[820px] px-4 pb-4 pt-4" : "pb-6 pt-6"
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
                className="pointer-events-none sticky top-2 z-20 -mb-[22px] h-[22px] shrink-0 self-center rounded-[6px] border border-hairline bg-surface px-2 py-0.5 font-mono text-[11px] text-ink-secondary shadow-[var(--shadow-popover)]"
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
        {startIndex > 0 && (
          <button
            className="mb-4 self-center rounded-full px-3 py-1 text-[12px] text-ink-secondary shadow-hairline hover:bg-subtle"
            type="button"
            onClick={loadEarlier}
          >
            {t.loadEarlier}
          </button>
        )}
        {rows}
        <ArtifactDiffChips
          chips={threadCheckpoints}
          worktreePath={worktreePath}
          threadId={threadId}
          workspaceId={workspaceId}
          channelId={channelId}
        />
        {detached ? (
          <div className="pointer-events-none sticky bottom-3 z-20 -mt-8 flex justify-end">
            <button
              aria-label={`${t.jumpToBottom} · ${newReplies ? t.newReplies(newReplies) : t.newActivity}`}
              title={t.jumpToBottom}
              className="pointer-events-auto inline-flex h-8 cursor-pointer items-center justify-center gap-1.5 rounded-full bg-surface/95 px-3 text-[12px] text-ink-secondary shadow-[var(--shadow-popover)] backdrop-blur-xs motion-safe:transition-colors hover:bg-hover hover:text-ink-primary"
              data-testid="jump-to-bottom"
              onClick={jumpToBottom}
              type="button"
            >
              <ArrowDown aria-hidden size={14} />
              {newReplies ? t.newReplies(newReplies) : t.newActivity}
            </button>
          </div>
        ) : null}
      </div>
    </div>
  )
}
