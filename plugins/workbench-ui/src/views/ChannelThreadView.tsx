import type { ContextHandoff, Message, Thread } from "@heph/protocol"
import {
  FileDiff,
  GitMerge,
  ListPlus,
  MoreHorizontal,
  Plus,
  Square,
} from "lucide-react"
import { useEffect, useRef, useState } from "react"
import { useApp } from "../app-context.js"
import { ChatComposer } from "../components/ChatComposer.js"
import { ConversationTeamStack } from "../components/ConversationTeamStack.js"
import { isDelegatedTaskActive } from "../components/DelegatedTaskRows.js"
import { PendingApprovalDock } from "../components/PendingApprovalDock.js"
import { SheetHeader } from "../components/SheetHeader.js"
import { TurnStream } from "../components/TurnStream.js"
import { useStore } from "../hooks.js"
import {
  activeChannelMemberIds,
  isSubagentThread,
} from "../lib/project-helpers.js"
import { useStopExecution } from "../lib/useStopExecution.js"
import { Button } from "../primitives/Button.js"
import {
  DropdownMenu,
  type DropdownMenuItem,
} from "../primitives/DropdownMenu.js"
import { readIndexedGroup } from "../stores.js"

function forkDeltaMerged(
  latest: Message,
  parentId: string,
  parentMessages: readonly Message[],
  handoffs: readonly ContextHandoff[],
  threads: readonly Thread[],
) {
  const deltas = new Map(
    handoffs
      .filter((h) => h.threadId === parentId && h.strategy === "fork_delta")
      .map((h) => [h.id, h]),
  )
  for (const message of parentMessages) {
    const notice = message.notice
    if (notice?.kind !== "fork_merged" || notice.targetThreadId !== parentId)
      continue
    const handoff = notice.handoffId ? deltas.get(notice.handoffId) : undefined
    if (handoff) deltas.delete(handoff.id)
    if (notice.sourceThreadId !== latest.threadId || !notice.hasDelta) continue
    // Parent and child message sequences are independent.
    if (
      handoff
        ? handoff.coveredToSeq >= latest.sequence
        : message.createdAt >= latest.createdAt
    )
      return true
  }

  // Older handoffs have no source field. Match the generated header when
  // available and never attribute ambiguous coverage across sibling forks.
  const onlyFork = !threads.some(
    (t) =>
      t.id !== latest.threadId &&
      t.parentThreadId === parentId &&
      t.relationshipToParent === "fork",
  )
  const prefix = "Merge-back context from forked thread "
  for (const h of deltas.values()) {
    if (h.coveredToSeq < latest.sequence) continue
    if (
      h.renderedText.startsWith(prefix)
        ? h.renderedText.startsWith(
            `${prefix}${latest.threadId} into ${parentId}.`,
          )
        : onlyFork
    )
      return true
  }
  return false
}

export function ChannelThreadView({
  channelId,
  threadId,
  onOpenCreateThread,
}: {
  channelId: string
  threadId: string
  onOpenCreateThread?: (workspaceId: string) => void
}) {
  const { ui, client, stores, t, openDiff, navigate, toast, sidebarCollapsed } =
    useApp()
  const workspaces = useStore(stores.workspace)
  const channels = useStore(stores.channel)
  const threads = useStore(stores.thread)
  const messages = useStore(
    stores.messagesByThreadId ??
      (stores.message as unknown as typeof stores.messagesByThreadId),
  )
  const handoffs = useStore(stores.contextHandoff)
  const turnsByThread = useStore(
    stores.turnsByThreadId ??
      (stores.turn as unknown as typeof stores.turnsByThreadId),
  )
  const agents = useStore(stores.agent)
  const worktrees = useStore(stores.worktree)
  const gates = useStore(stores.gate)
  const delegatedTasks = useStore(stores.delegatedTask)
  const delegatedQuestions = useStore(stores.delegatedQuestion)
  const [actionError, setActionError] = useState<string | null>(null)
  const [mergingBack, setMergingBack] = useState(false)
  const mergingBackRef = useRef(false)
  const activeThreadIdRef = useRef<string | undefined>(undefined)

  const channel = channels.find((ch) => ch.id === channelId)
  const channelThreads = threads
    .filter((candidate) => candidate.channelId === channelId)
    .sort((a, b) => a.createdAt.localeCompare(b.createdAt))
  const visibleChannelThreads = channelThreads.filter(
    (candidate) => !isSubagentThread(candidate),
  )
  const thread =
    channelThreads.find((candidate) => candidate.id === threadId) ??
    visibleChannelThreads.at(-1) ??
    channelThreads.at(-1)
  const activeThreadId = thread?.id
  const { stop, stopping } = useStopExecution(activeThreadId ?? threadId)

  useEffect(() => {
    void channelId
    activeThreadIdRef.current = activeThreadId
    setActionError(null)
  }, [activeThreadId, channelId])

  if (!channel) {
    return (
      <>
        <SheetHeader
          left={
            <span className="text-[14px] font-semibold text-ink-primary">
              {t.channels}
            </span>
          }
        />
        <div className="flex flex-1 items-center justify-center text-[13px] text-ink-muted">
          {t.emptyChannel}
        </div>
      </>
    )
  }

  const workspace = workspaces.find((ws) => ws.id === channel.workspaceId)
  const activeLeadId = thread?.activeAgentProfileId ?? channel.leadAgentId
  const parentThread = thread?.parentThreadId
    ? threads.find((candidate) => candidate.id === thread.parentThreadId)
    : undefined
  const viewingSubagent =
    thread !== undefined &&
    isSubagentThread(thread) &&
    thread.parentThreadId !== undefined
  const canMergeBack =
    thread !== undefined &&
    thread.relationshipToParent === "fork" &&
    thread.parentThreadId !== undefined
  const turns = thread
    ? readIndexedGroup(turnsByThread, thread.id, (tr) => tr.threadId)
    : []
  const latestDelta = canMergeBack
    ? readIndexedGroup(messages, thread.id, (m) => m.threadId).reduce<
        Message | undefined
      >(
        (latest, m) =>
          m.authorType !== "system" && (!latest || latest.sequence < m.sequence)
            ? m
            : latest,
        undefined,
      )
    : undefined
  const forkHasDelta =
    canMergeBack &&
    (latestDelta !== undefined || turns.some((tr) => tr.status === "completed"))
  const mergedBack =
    !!latestDelta &&
    !!thread?.parentThreadId &&
    forkDeltaMerged(
      latestDelta,
      thread.parentThreadId,
      readIndexedGroup(messages, thread.parentThreadId, (m) => m.threadId),
      handoffs,
      channelThreads,
    )
  const mergeLabel = mergingBack
    ? t.mergingBack
    : mergedBack
      ? t.mergedBack
      : !forkHasDelta
        ? t.mergeBackNoDelta
        : t.mergeBack
  const worktree = thread?.worktreeId
    ? worktrees.find((wt) => wt.id === thread.worktreeId)
    : undefined

  function handleMergeBack() {
    if (
      !thread?.parentThreadId ||
      !forkHasDelta ||
      mergedBack ||
      mergingBackRef.current
    ) {
      return
    }
    const reqThreadId = thread.id
    const targetThreadId = thread.parentThreadId
    mergingBackRef.current = true
    setMergingBack(true)
    setActionError(null)
    void client
      .call("thread.mergeBack", {
        sourceThreadId: reqThreadId,
        targetThreadId,
      })
      .then(() => {
        if (activeThreadIdRef.current === reqThreadId) {
          toast.show({ title: t.mergedBack, tone: "done" })
        }
      })
      .catch((cause: unknown) => {
        if (activeThreadIdRef.current === reqThreadId) {
          setActionError(
            cause instanceof Error && cause.message.trim().length > 0
              ? cause.message
              : t.requestFailed,
          )
        }
      })
      .finally(() => {
        mergingBackRef.current = false
        setMergingBack(false)
      })
  }

  const inspectPath = worktree?.path ?? thread?.repoPath ?? workspace?.rootPath
  const dmName =
    channel.kind === "dm"
      ? agents.find((agent) => agent.id === activeLeadId)?.name
      : undefined
  const roomLabel = dmName || channel.name.trim() || t.mainThread
  const isChildOrNamedTask =
    thread !== undefined &&
    (thread.parentThreadId !== undefined ||
      (thread.title !== undefined &&
        thread.title.toLowerCase() !== "main" &&
        thread.title !== t.mainThread &&
        thread.title !== roomLabel))
  const inspectorTitle =
    (isChildOrNamedTask ? thread?.title : undefined) ?? roomLabel
  const threadDelegatedTasks = thread
    ? delegatedTasks.filter((task) => task.parentThreadId === thread.id)
    : []
  const childThreadIds = new Set(
    threadDelegatedTasks.map((task) => task.childThreadId),
  )
  const activeDelegationCount = threadDelegatedTasks.filter((task) =>
    isDelegatedTaskActive(task.status),
  ).length
  const pendingCount = thread
    ? gates.filter(
        (gate) =>
          (gate.threadId === thread.id || childThreadIds.has(gate.threadId)) &&
          gate.status === "pending",
      ).length +
      delegatedQuestions.filter(
        (q) =>
          (q.parentThreadId === thread.id || q.childThreadId === thread.id) &&
          q.status === "pending",
      ).length
    : 0
  const hasActiveWork = thread
    ? turns.some(
        (tr) =>
          tr.status === "running" ||
          tr.status === "queued" ||
          tr.status === "waiting_gate",
      ) ||
      activeDelegationCount > 0 ||
      pendingCount > 0
    : false

  const moreMenuItems: DropdownMenuItem[] = []
  if (onOpenCreateThread) {
    moreMenuItems.push({
      id: "new-thread",
      label: t.newThread,
      icon: <Plus aria-hidden size={13} strokeWidth={1.75} />,
      onSelect: () => onOpenCreateThread(channel.workspaceId),
    })
  }
  if (thread && inspectPath) {
    moreMenuItems.push({
      id: "diff",
      label: t.diff,
      icon: <FileDiff aria-hidden size={13} strokeWidth={1.75} />,
      onSelect: () =>
        openDiff({
          worktreePath: inspectPath,
          title: inspectorTitle,
          threadId: thread.id,
          workspaceId: channel.workspaceId,
          channelId: channel.id,
        }),
    })
  }

  return (
    <div className="flex min-h-0 flex-1 flex-col">
      <SheetHeader
        actions={
          <div className="flex items-center gap-1">
            {canMergeBack ? (
              <Button
                aria-label={mergeLabel}
                data-testid="merge-back-button"
                disabled={mergedBack || !forkHasDelta}
                loading={mergingBack}
                onClick={handleMergeBack}
                size="icon"
                title={mergeLabel}
                variant={mergedBack ? "tonal-sage" : "ghost"}
              >
                <GitMerge aria-hidden size={14} strokeWidth={1.75} />
              </Button>
            ) : null}
            {thread && hasActiveWork ? (
              <Button
                aria-label={t.stop}
                data-testid="stop-button"
                onClick={stop}
                loading={stopping}
                size="icon"
                title={t.stop}
                variant="destructive"
              >
                <Square aria-hidden size={14} fill="currentColor" />
              </Button>
            ) : null}
            {moreMenuItems.length > 0 ? (
              <DropdownMenu
                align="right"
                ariaLabel={t.moreActions}
                items={moreMenuItems}
                trigger={
                  <MoreHorizontal aria-hidden size={14} strokeWidth={1.75} />
                }
                triggerClassName="h-8 w-8 rounded-[var(--r-sm)] text-ink-secondary transition-colors hover:bg-hover hover:text-ink-primary"
                triggerTestId="thread-more-menu"
              />
            ) : null}
          </div>
        }
        left={
          <div className="flex min-w-0 items-center gap-2">
            {(viewingSubagent || canMergeBack) && thread?.parentThreadId ? (
              <Button
                data-testid="back-to-parent-thread"
                onClick={() => {
                  const targetParentId = thread.parentThreadId
                  if (!targetParentId) {
                    return
                  }
                  navigate({
                    kind: "channel",
                    channelId: parentThread?.channelId ?? channel.id,
                    threadId: targetParentId,
                  })
                }}
                size="sm"
                variant="ghost"
              >
                ← {parentThread?.title ?? t.mainThread}
              </Button>
            ) : null}
            <div className="flex min-w-0 items-center gap-1.5 text-[13.5px] tracking-[-0.015em]">
              {workspace ? (
                <>
                  <span className="max-w-[clamp(140px,25vw,320px)] truncate text-ink-secondary">
                    {workspace.name}
                  </span>
                  <span aria-hidden className="text-ink-muted">
                    /
                  </span>
                </>
              ) : null}
              <span className="truncate font-semibold text-ink-primary">
                {isChildOrNamedTask && thread?.title ? thread.title : roomLabel}
              </span>
            </div>
            <ConversationTeamStack
              key={thread?.id ?? channel.id}
              channel={channel}
              thread={thread}
            />
          </div>
        }
      />
      {actionError !== null ? (
        <div
          className="flex shrink-0 items-center justify-between gap-2 border-b border-hairline bg-status-fail px-5 py-1.5 text-[12px] text-status-fail-fg"
          role="alert"
        >
          <span className="truncate">{actionError}</span>
          <button
            aria-label={t.close}
            title={t.close}
            className="shrink-0 cursor-pointer hover:opacity-75"
            onClick={() => setActionError(null)}
            type="button"
          >
            ×
          </button>
        </div>
      ) : null}
      {sidebarCollapsed && visibleChannelThreads.length > 1 ? (
        <div className="flex h-8 shrink-0 items-center gap-1 overflow-x-auto border-b border-hairline px-5 [scrollbar-width:none]">
          {visibleChannelThreads.map((candidate) => {
            const active = thread?.id === candidate.id
            return (
              <button
                className={`relative inline-flex h-6 shrink-0 cursor-pointer items-center rounded-[var(--r-sm)] px-2 text-[12px] transition-colors ${
                  active
                    ? "bg-active font-medium text-ink-primary"
                    : "text-ink-muted hover:bg-hover hover:text-ink-primary"
                }`}
                data-testid={`thread-tab-${candidate.id}`}
                key={candidate.id}
                onClick={() =>
                  navigate({
                    kind: "channel",
                    channelId,
                    threadId: candidate.id,
                  })
                }
                type="button"
              >
                {candidate.title ?? candidate.id.slice(0, 8)}
              </button>
            )
          })}
        </div>
      ) : null}
      {thread ? (
        <>
          <div className="min-h-0 flex-1 overflow-y-auto">
            <TurnStream
              renderMessageAction={
                ui?.actions.hasAction("todos.openCreateModal")
                  ? (body) => (
                      <button
                        type="button"
                        aria-label={t.createTask}
                        title={t.createTask}
                        className="inline-flex size-6 shrink-0 cursor-pointer items-center justify-center rounded-[6px] text-ink-muted transition-colors motion-reduce:transition-none hover:bg-hover hover:text-ink-primary"
                        onClick={() => {
                          const excerpt = body.trim().slice(0, 2000)
                          void ui.actions
                            .invoke("todos.openCreateModal", {
                              title: excerpt
                                .split("\n", 1)[0]
                                ?.trim()
                                .slice(0, 80),
                              prompt: excerpt,
                              workspaceId: channel.workspaceId,
                              sourceChannelId: channel.id,
                              sourceThreadId: thread.id,
                            })
                            .catch((error) => setActionError(String(error)))
                        }}
                      >
                        <ListPlus aria-hidden size={13} />
                      </button>
                    )
                  : undefined
              }
              channelId={channel.id}
              gates={gates}
              leadAgentId={activeLeadId}
              threadId={thread.id}
              workspaceId={channel.workspaceId}
              worktreePath={inspectPath}
            />
          </div>
          <div className="isolate flex shrink-0 flex-col pt-2">
            <PendingApprovalDock
              threadId={thread.id}
              workspaceId={channel.workspaceId}
              channelId={channel.id}
            />
            <ChatComposer
              channelId={channel.id}
              key={thread.id}
              leadAgentId={activeLeadId}
              memberAgentIds={activeChannelMemberIds(channel, agents)}
              threadId={thread.id}
              workspaceId={channel.workspaceId}
              workspacePath={workspace?.rootPath}
              worktreePath={worktree?.path}
            />
          </div>
        </>
      ) : (
        <div className="flex flex-1 items-center justify-center text-[13px] text-ink-muted">
          {t.emptyThread}
        </div>
      )}
    </div>
  )
}
