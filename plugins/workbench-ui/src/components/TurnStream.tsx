import type { DecisionGate, Turn, TurnEvent } from "@heph/protocol"
import { ErrorBoundary, SurfaceCard } from "@heph/ui"
import { ArrowDown, Info } from "lucide-react"
import {
  memo,
  type RefObject,
  useEffect,
  useImperativeHandle,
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
import { useStore, useUiSlots } from "../hooks.js"
import type { MarkdownOptions } from "../lib/markdown.js"
import { projectTimeline, type StreamEntry } from "../lib/stream-entries.js"
import { streamSpacing } from "../lib/stream-spacing.js"
import { projectTurnSegments } from "../lib/turn-segments.js"
import { useAgentLabels } from "../lib/useAgentLabels.js"
import { useProviderSubagents } from "../lib/useProviderSubagents.js"
import { type StreamCommands, useStreamScroll } from "../lib/useStreamScroll.js"
import { ResizeGrip, useWidthResize } from "../primitives/ResizeGrip.js"
import { readIndexedGroup } from "../stores.js"
import { AssistantMessageRow } from "./AssistantMessageRow.js"
import { DelegationRoster, useDelegationRosters } from "./DelegationRoster.js"
import { HandoffStrip } from "./HandoffStrip.js"
import { HumanMessageRow } from "./HumanMessageRow.js"
import { matchCard, RenderedMessage, statusOfTurn } from "./MessageContent.js"
import { noticeClass, SystemNoticeRow } from "./SystemNoticeRow.js"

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
    <ErrorBoundary key={id}>
      <Tail turn={snapshot} events={structuredClone(ordered)} />
    </ErrorBoundary>
  ))
})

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
      className="fixed m-auto rounded-lg bg-surface p-2 text-ink-primary shadow-sheet backdrop:bg-black/50"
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
        className="max-h-[85vh] max-w-[90vw] rounded-md object-contain"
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
  const messages = useStore(stores.messagesByThreadId)
  const turns = useStore(stores.turnsByThreadId)
  const turnEvents = useStore(stores.turnEventsByTurnId)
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
  const threadMessages = readIndexedGroup(messages, threadId)
  const threadTurns = readIndexedGroup(turns, threadId)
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
      const events = readIndexedGroup(turnEvents, entry.id)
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
      const childTurn = readIndexedGroup(turns, child.id).at(-1)
      const childAgent = labels.get(
        childTurn?.agentProfileId ?? child.activeAgentProfileId ?? "",
      )
      return {
        threadId: child.id,
        title: child.title ?? childAgent?.name ?? t.subagent,
        agentId: childAgent?.identity.brandId ?? "?",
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
        (count, turn) => count + readIndexedGroup(turnEvents, turn.id).length,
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
        const events = turn ? readIndexedGroup(turnEvents, turn.id) : noEvents
        return (
          <>
            {source && message && (
              <HandoffStrip
                chain={[
                  {
                    fromAgentId:
                      labels.get(source.agentProfileId ?? "")?.identity
                        .brandId ?? "?",
                    fromLabel: source.authorLabel,
                    toAgentId: message.agentProfileId ?? "?",
                    toLabel: message.authorLabel,
                  },
                ]}
              />
            )}
            <AssistantMessageRow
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
                className="pointer-events-none sticky top-2 z-20 -mb-[22px] h-[22px] shrink-0 self-center rounded-sm border border-hairline bg-surface px-2 py-0.5 font-mono text-caption text-ink-secondary shadow-[var(--shadow-popover)]"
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
            className="mb-4 self-center rounded-full px-3 py-1 text-label text-ink-secondary shadow-hairline hover:bg-subtle"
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
                className="pointer-events-auto inline-flex h-8 cursor-pointer items-center justify-center gap-1.5 rounded-full bg-surface/95 px-3 text-label text-ink-secondary shadow-[var(--shadow-popover)] backdrop-blur-xs motion-safe:transition-colors hover:bg-hover hover:text-ink-primary"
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
