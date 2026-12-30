import type {
  AgentProfile,
  ArtifactRef,
  DecisionGate,
  Message,
  Thread,
  Turn,
  TurnEvent,
} from "@heph/protocol"
import { SurfaceCard, Tooltip } from "@heph/ui"
import { ArrowDown, Coins, GitFork, Info } from "lucide-react"
import {
  Component,
  memo,
  type ReactNode,
  type RefObject,
  useCallback,
  useEffect,
  useImperativeHandle,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from "react"
import { createPortal } from "react-dom"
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
import { providerText } from "../lib/provider-text.js"
import { projectTimeline, type StreamEntry } from "../lib/stream-entries.js"
import { type StreamBlock, streamSpacing } from "../lib/stream-spacing.js"
import { projectTurnSegments } from "../lib/turn-segments.js"
import { useAgentLabels } from "../lib/useAgentLabels.js"
import { useProviderSubagents } from "../lib/useProviderSubagents.js"
import { type StreamCommands, useStreamScroll } from "../lib/useStreamScroll.js"
import { AgentAvatar } from "../primitives/AgentAvatar.js"
import { ResizeGrip, useWidthResize } from "../primitives/ResizeGrip.js"
import type { SlashSource } from "../primitives/SlashCommandPill.js"
import { StatusBadge, type StatusKind } from "../primitives/StatusBadge.js"
import { type MessageCard, readIndexedGroup } from "../stores.js"
import { DelegationRoster, useDelegationRosters } from "./DelegationRoster.js"
import { HandoffStrip } from "./HandoffStrip.js"
import {
  CopyMessage,
  CreateTask,
  FillComposer,
  MessageActions,
  RetryMessage,
} from "./MessageActions.js"
import { SlotMount } from "./SlotMount.js"
import {
  CompactingContextRow,
  compactTokenCount,
  noticeClass,
  SystemNoticeRow,
} from "./SystemNoticeRow.js"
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
  const compact = compactTokenCount(total)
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
  hasPendingGate,
  gates,
  markdownOptions,
  turnEvents,
  artifacts,
  agents,
  agent,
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
  hasPendingGate: boolean
  boundaries: readonly string[]
  gates: readonly DecisionGate[]
  markdownOptions: MarkdownOptions
  turnEvents: readonly TurnEvent[]
  artifacts: readonly ArtifactRef[]
  agents: readonly AgentProfile[]
  agent?: AgentProfile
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
  const segments = projectTurnSegments(turnEvents, {
    threadId: parent.threadId,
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
  // Keep the same prose keys and interleaving when the ledger reply arrives.
  if (!streamed && (renderer || canonical)) {
    segments.push({ kind: "prose", id: `reply-${id}`, text: body })
  }
  const initial =
    running &&
    !segments.length &&
    !turnEvents.some((e) => e.kind === "tool_call" || e.kind === "tool_result")
  if (
    initial &&
    !message &&
    turn?.status === "running" &&
    !turn.artifactIds?.length &&
    !gates.length &&
    !isSubagent &&
    trigger?.authorType === "human" &&
    !trigger.artifactIds?.length &&
    !trigger.attachments?.length &&
    !trigger.delegationTargets?.length &&
    /^\s*\/compact(?:\s|$)/i.test(trigger.body)
  )
    return <CompactingContextRow />
  // Providers can request permission without emitting a tool call.
  const needsReceipts =
    turn &&
    gates.some((g) => g.status !== "pending") &&
    !segments.some((s) => s.kind === "activity")
  if (initial || needsReceipts) {
    segments.unshift({
      kind: "activity",
      id: "initial",
      events: [],
      tools: [],
      thinkingText: "",
      isTail: initial,
    })
  }
  const activities = segments.filter((s) => s.kind === "activity")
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
            hasPendingGate={hasPendingGate}
            allTools={allTools}
            showUnmatched={segment === activities.at(-1)}
            disclosure={stores.workLogDisclosure}
            isRunning={running}
            defaultExpanded={preferences.toolTraceDefault === "expanded"}
          />
        )
      )
    return (
      <div key={segment.id} className="flex flex-col gap-2 text-ink-primary">
        {renderer && message && !streamed ? (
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
                kind={agent?.kind}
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

const HumanMessageRow = memo(function HumanMessageRow({
  slashName,
  slashSource,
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
  slashName?: string
  slashSource?: SlashSource
  message: Message
  agents: readonly AgentProfile[]
}) {
  const { preferences, t } = useApp()
  const inner = useRef<HTMLDivElement>(null)
  const [tall, setTall] = useState(false)
  const [expanded, setExpanded] = useState(false)
  useLayoutEffect(() => {
    const node = inner.current
    if (!node) return
    const measure = () => setTall(node.scrollHeight > 220)
    measure()
    if (typeof ResizeObserver === "undefined") return
    const observer = new ResizeObserver(measure)
    observer.observe(node)
    return () => observer.disconnect()
  }, [])
  const seen = new Set<string>()
  const renderedBody = renderMarkdown(message.body, agents, message.id, {
    ...markdownOptions,
    slashCommand:
      slashSource && slashName
        ? { name: slashName, source: slashSource }
        : undefined,
    delegationTargets: message.delegationTargets,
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
            expanded
              ? undefined
              : `max-h-[220px] overflow-hidden ${tall ? "[mask-image:linear-gradient(black_75%,transparent)]" : ""}`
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
  scrollRef,
  jumpTarget,
}: {
  threadId: string
  gates?: readonly DecisionGate[]
  leadAgentId?: string
  isSubagent?: boolean
  workspaceId?: string
  channelId?: string
  worktreePath?: string
  compact?: boolean
  scrollRef?: RefObject<StreamCommands | null>
  jumpTarget?: HTMLDivElement | null
}) {
  const { stores, t, streamWidth, setStreamWidth, ui, client } = useApp()
  const renderers = useUiSlots(ui, "messageRenderer")
  const commands = useStore(stores.commandResult)
  const slashSources = useStore(stores.slashCatalogs).get(threadId)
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
  const widthPillRef = useRef<HTMLDivElement>(null)
  const streamContainerRef = useRef<HTMLDivElement>(null)
  const { dragging: draggingWidth, gripProps } = useWidthResize({
    width: streamWidth === "full" ? STREAM_WIDTH_MAX : streamWidth,
    min: STREAM_WIDTH_MIN,
    max: STREAM_WIDTH_MAX,
    defaultWidth: STREAM_WIDTH_DEFAULT,
    step: 40,
    // The column is centered, so both edges move for each pixel of drag.
    scale: 2,
    measure(mode) {
      const el = streamContainerRef.current
      const max = el ? availableStreamWidth(el) : STREAM_WIDTH_MAX
      const width =
        mode === "drag" || streamWidth === "full"
          ? Math.round(el?.getBoundingClientRect().width ?? max)
          : Math.min(max, streamWidth)
      return { width, max }
    },
    preview(width) {
      const container = streamContainerRef.current
      if (!container) return
      container.style.maxWidth = `${width}px`
      container.dataset.streamWidth = String(width)
      if (widthPillRef.current) widthPillRef.current.textContent = `${width}px`
    },
    commit: setStreamWidth,
  })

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

  const agents = useStore(stores.agent)
  const labels = useAgentLabels()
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
    entries,
    emptyCompactions,
    latestAssistantId,
    latestCompletedTurnId,
  } = useMemo(
    () =>
      projectTimeline(
        threadMessages,
        threadTurns,
        commandResults,
        new Set(
          allDelegatedTasks
            .filter((task) => task.parentThreadId === threadId)
            .map((task) => task.id),
        ),
      ),
    [threadMessages, threadTurns, commandResults, allDelegatedTasks, threadId],
  )
  const interruptions = useMemo(
    () =>
      [
        ...threadMessages
          .filter((m) => m.authorType === "human")
          .map((m) => m.createdAt),
        ...commandResults.map((m) => m.createdAt),
      ].sort(),
    [threadMessages, commandResults],
  )
  const hasPendingGate = gates.some(
    (gate) => gate.threadId === threadId && gate.status === "pending",
  )
  const gatesByTurn = useMemo(
    () => Map.groupBy(gates, (g) => g.turnId),
    [gates],
  )
  const timeline = useMemo(() => {
    if (!emptyCompactions.size) return entries
    return entries.filter((entry) => {
      if (entry.kind !== "assistant" || !emptyCompactions.has(entry.id))
        return true
      if (entry.turn?.artifactIds?.length || gatesByTurn.has(entry.id))
        return true
      const events = readIndexedGroup(turnEvents, entry.id, (e) => e.turnId)
      return (
        events.some(
          (event) => event.kind === "diff" || event.kind === "plan_step",
        ) || projectTurnSegments(events, { threadId }).length > 0
      )
    })
  }, [entries, emptyCompactions, gatesByTurn, turnEvents, threadId])
  const delegatedTasks = useMemo(
    () =>
      allDelegatedTasks
        .filter((task) => task.parentThreadId === threadId && !task.detachedAt)
        .sort((a, b) => a.createdAt.localeCompare(b.createdAt)),
    [allDelegatedTasks, threadId],
  )
  const childCards = useMemo(() => {
    const children = threads.filter(
      (th) => th.parentThreadId === threadId && !th.relationshipToParent,
    )
    return children.map((child) => {
      const worktree = worktrees.find((wt) => wt.id === child.worktreeId)
      const childTurn = readIndexedGroup(
        turns,
        child.id,
        (tr) => tr.threadId,
      ).at(-1)
      const childAgent = labels.get(
        childTurn?.agentProfileId ?? child.activeAgentProfileId ?? "",
      )
      return {
        threadId: child.id,
        title: child.title ?? childAgent?.name ?? t.subagent,
        agentId: childAgent?.providerId ?? "?",
        agentLabel: childAgent?.name ?? "",
        agentKind: childAgent?.kind,
        avatar: childAgent?.avatar,
        workspaceId: child.workspaceId,
        channelId: child.channelId,
        status: statusOfTurn(childTurn) ?? "queued",
        worktreePath: worktree?.path,
      }
    })
  }, [threads, threadId, worktrees, turns, labels, t])

  const providers = useProviderSubagents(threadId)
  const eventCount = useMemo(
    () =>
      threadTurns.reduce(
        (count, turn) =>
          count + readIndexedGroup(turnEvents, turn.id, (e) => e.turnId).length,
        0,
      ),
    [threadTurns, turnEvents],
  )
  const {
    showPill,
    unseenReplies,
    hasUnseenOutput,
    jumpToBottom,
    scrollToEntry,
    startIndex,
    loadEarlier,
  } = useStreamScroll({
    contentRef: streamContainerRef,
    daemonId: daemon.endpoint?.url ?? client?.url ?? "local",
    workspaceId: workspaceId ?? "",
    threadId,
    entries: timeline,
    activityKey: String(eventCount),
  })
  useImperativeHandle(scrollRef, () => ({ scrollToEntry, jumpToBottom }))
  const { rosters } = useDelegationRosters(
    threadId,
    {
      tasks: delegatedTasks,
      channelLeadId: channel?.leadAgentId,
      cards: childCards,
      providers,
    },
    timeline,
    startIndex,
  )
  const visibleEntries = timeline.slice(startIndex)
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
            <Info aria-hidden className="shrink-0" size={14} />
            <span className="truncate" title={message.body}>
              {message.body}
            </span>
          </div>
        )
      }
      case "human": {
        const name = /^\/([^\s/]+)(?=\s|$)/.exec(entry.message.body)?.[1]
        return (
          <HumanMessageRow
            slashName={name}
            slashSource={
              name
                ? entry.compacted
                  ? "agent"
                  : slashSources?.get(name.toLowerCase())
                : undefined
            }
            message={entry.message}
            agents={agents}
            artifacts={artifacts}
            markdownOptions={markdownOptions}
            workspaceId={workspaceId}
            channelId={channelId}
          />
        )
      }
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
                      labels.get(source.agentProfileId ?? "")?.providerId ??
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
              hasPendingGate={hasPendingGate}
              gates={gatesByTurn.get(turn?.id) ?? noEvents}
              markdownOptions={markdownOptions}
              agents={agents}
              agent={labels.get(
                message?.agentProfileId ?? turn?.agentProfileId ?? "",
              )}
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

  function renderRoster(id?: string) {
    const roster = rosters.get(id)
    return (
      roster && (
        <div className="mt-1" key={id ? `roster:${id}` : "fallback"}>
          <DelegationRoster
            roster={roster}
            workspaceId={workspaceId}
            channelId={channelId}
          />
        </div>
      )
    )
  }
  const rows = visibleEntries.flatMap((entry, i) => {
    const previous = visibleEntries[i - 1]?.block ?? null
    const sameSpeaker =
      previous?.kind === "prose" &&
      entry.block.kind === "prose" &&
      previous.speaker === entry.block.speaker &&
      !(entry.kind === "assistant" && entry.source)
    return [
      <div
        key={entry.id}
        data-entry-key={entry.id}
        className="flex min-w-0 flex-col gap-2 scroll-mt-3 rounded-[var(--r-sm)] motion-safe:transition-shadow data-[highlighted=true]:shadow-[0_0_0_0.5px_var(--ink-muted)]"
        style={{ marginTop: streamSpacing(previous, entry.block) }}
      >
        {renderEntry(entry, !sameSpeaker)}
      </div>,
      entry.kind === "assistant" && entry.turn && renderRoster(entry.turn.id),
    ]
  })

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
              {...gripProps("left")}
              sticky
              aria-label={t.readingWidth}
              className="bottom-4 -left-4 top-4 z-10"
              data-testid="stream-width-handle-left"
            />
            <ResizeGrip
              {...gripProps("right")}
              sticky
              aria-label={t.readingWidth}
              className="bottom-4 -right-4 top-4 z-10"
              data-testid="stream-width-handle-right"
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
        {Array.from(rosters.values()).map(
          (roster) => roster.hidden && renderRoster(roster.parentTurnId),
        )}
        {rows}
        {renderRoster()}
        {showPill && jumpTarget
          ? createPortal(
              <button
                title={t.jumpToBottom}
                className="pointer-events-auto inline-flex h-8 cursor-pointer items-center justify-center gap-1.5 rounded-full bg-surface/95 px-3 text-[12px] text-ink-secondary shadow-[var(--shadow-popover)] backdrop-blur-xs motion-safe:transition-colors hover:bg-hover hover:text-ink-primary"
                data-testid="jump-to-bottom"
                onClick={jumpToBottom}
                type="button"
              >
                <ArrowDown aria-hidden size={14} />
                {unseenReplies
                  ? t.newReplies(unseenReplies)
                  : hasUnseenOutput
                    ? t.newOutput
                    : t.jumpToBottom}
              </button>,
              jumpTarget,
            )
          : null}
      </div>
    </div>
  )
}
