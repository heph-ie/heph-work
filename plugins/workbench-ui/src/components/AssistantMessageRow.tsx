import type {
  AgentProfile,
  ArtifactRef,
  DecisionGate,
  Message,
  Thread,
  Turn,
  TurnEvent,
} from "@heph/protocol"
import { formatCompactCount, StatusBadge, Tooltip } from "@heph/ui"
import { Coins, GitFork } from "lucide-react"
import { memo, useRef, useState } from "react"
import { useApp } from "../app-context.js"
import type { MessageRendererSpec } from "../client-kernel.js"
import { useUiSlots } from "../hooks.js"
import { resolveAgentIdentity } from "../lib/agent-identity.js"
import { type MarkdownOptions, renderMarkdown } from "../lib/markdown.js"
import { formatClockTime } from "../lib/preferences.js"
import { upsertEntity } from "../lib/project-helpers.js"
import { providerText } from "../lib/provider-text.js"
import type { StreamEntry } from "../lib/stream-entries.js"
import { type StreamBlock, streamSpacing } from "../lib/stream-spacing.js"
import { projectTurnSegments } from "../lib/turn-segments.js"
import { AgentAvatar } from "../primitives/AgentAvatar.js"
import {
  CopyMessage,
  CreateTask,
  MessageActions,
  RetryMessage,
} from "./MessageActions.js"
import {
  imageAttachments,
  matchCard,
  RenderedMessage,
  statusOfTurn,
} from "./MessageContent.js"
import { CompactingContextRow } from "./SystemNoticeRow.js"
import { WorkLog } from "./WorkLog.js"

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

function TokenUsage({ turn }: { turn?: Turn }) {
  const { t } = useApp()
  const usage = turn?.tokenUsage
  if (!turn || !usage || !(usage.inputTokens + usage.outputTokens)) return null
  const total = usage.inputTokens + usage.outputTokens
  const compact = formatCompactCount(total, "fixed")
  const count = t.tokensShort(usage.inputTokens, usage.outputTokens)
  return (
    <Tooltip content={`${t.tokenUsageLabel} · ${count}`}>
      <button
        type="button"
        className="inline-flex h-6 items-center gap-1 rounded-sm px-1.5 tabular-nums text-ink-muted transition-colors hover:bg-hover hover:text-ink-primary motion-reduce:transition-none"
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
      className="inline-flex size-6 shrink-0 cursor-pointer items-center justify-center rounded-sm text-ink-muted transition-colors motion-reduce:transition-none hover:bg-hover hover:text-ink-primary disabled:opacity-50"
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

export const AssistantMessageRow = memo(function AssistantMessageRow({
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
  const { label: displayName, brandId } = resolveAgentIdentity({
    id: agentId,
    name: agent?.name,
    providerId: agent?.providerId,
    label: message?.authorLabel,
  })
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
          className="rounded-md bg-status-fail px-3 py-2 text-compact text-status-fail-fg"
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
        <div className="flex min-w-0 items-center gap-2 text-label">
          {showIdentity && (
            <>
              <AgentAvatar
                kind={agent?.kind}
                avatar={agent?.avatar}
                name={displayName}
                providerId={brandId ?? "?"}
                size="md"
              />
              <span className="truncate text-heading font-semibold text-ink-primary">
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
        <div className="flex flex-wrap items-center gap-1.5 rounded-md bg-tray px-3 py-1.5 text-label text-ink-secondary shadow-[inset_0_0_0_0.5px_var(--border-hairline)]">
          <span>{t.authHint}</span>
          <code className="font-mono text-ink-primary">{authCmd}</code>
        </div>
      ) : null}
      {persistent && actions}
    </article>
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
