import type { Thread } from "@heph/protocol"
import { useEffect, useRef, useState } from "react"
import { useApp } from "../app-context.js"
import { ChatComposer } from "../components/ChatComposer.js"
import { ConversationTeamStack } from "../components/ConversationTeamStack.js"
import { PendingApprovalDock } from "../components/PendingApprovalDock.js"
import { SheetHeader } from "../components/SheetHeader.js"
import { TurnStream } from "../components/TurnStream.js"
import { useStore } from "../hooks.js"
import {
  activeChannelMemberIds,
  isSubagentThread,
  upsertEntity,
} from "../lib/project-helpers.js"
import { Button } from "../primitives/Button.js"
import {
  DropdownMenu,
  type DropdownMenuItem,
} from "../primitives/DropdownMenu.js"
import { SegmentedControl } from "../primitives/SegmentedControl.js"
import { HandoffsView } from "./HandoffsView.js"

function DiffIcon() {
  return (
    <svg
      aria-hidden
      fill="none"
      height="13"
      stroke="currentColor"
      strokeWidth="1.4"
      viewBox="0 0 16 16"
      width="13"
    >
      <path
        d="M5.5 3.5v9M3.5 5.5h4M3.5 10.5h4M10.5 3.5v9M8.5 8h4"
        strokeLinecap="round"
      />
    </svg>
  )
}

function TeamIcon() {
  return (
    <svg
      aria-hidden
      fill="none"
      height="13"
      stroke="currentColor"
      strokeWidth="1.4"
      viewBox="0 0 16 16"
      width="13"
    >
      <circle cx="6" cy="5.5" r="2.2" />
      <path d="M2.2 12.5a3.8 3.8 0 0 1 7.6 0" strokeLinecap="round" />
      <circle cx="11.2" cy="6.2" r="1.6" />
      <path d="M10.2 12.5a2.8 2.8 0 0 1 3.6-2.5" strokeLinecap="round" />
    </svg>
  )
}

function MoreDotsIcon() {
  return (
    <svg
      aria-hidden
      fill="currentColor"
      height="14"
      viewBox="0 0 16 16"
      width="14"
    >
      <circle cx="3.5" cy="8" r="1.2" />
      <circle cx="8" cy="8" r="1.2" />
      <circle cx="12.5" cy="8" r="1.2" />
    </svg>
  )
}

function PlusIcon() {
  return (
    <svg
      aria-hidden
      fill="none"
      height="13"
      stroke="currentColor"
      strokeWidth="1.5"
      viewBox="0 0 16 16"
      width="13"
    >
      <path d="M8 3.2v9.6M3.2 8h9.6" strokeLinecap="round" />
    </svg>
  )
}

function ActivityIcon() {
  return (
    <svg
      aria-hidden
      fill="none"
      height="13"
      stroke="currentColor"
      strokeWidth="1.4"
      viewBox="0 0 16 16"
      width="13"
    >
      <path
        d="M2 8.5h2.4l1.7-4 2.4 7 1.7-3H14"
        strokeLinecap="round"
        strokeLinejoin="round"
      />
    </svg>
  )
}

/**
 * Channel + Thread view (`Agent / Thread`):
 * quiet 46px SheetHeader with breadcrumb, team stack,
 * minimal `Thread | Delegations` tabs, live `● running / ● need you` summary,
 * contextual Stop / Merge back / Fork actions, ghost inspector toggles,
 * overflow `···` menu, conditional hairline sub-thread strip, wide 820px
 * message stream, and two-tier composer.
 */
export function ChannelThreadView({
  channelId,
  threadId,
  onOpenCreateThread,
}: {
  channelId: string
  threadId: string
  onOpenCreateThread?: (workspaceId: string) => void
}) {
  const { client, stores, t, setInspector, navigate, toast } = useApp()
  const workspaces = useStore(stores.workspace)
  const channels = useStore(stores.channel)
  const threads = useStore(stores.thread)
  const turns = useStore(stores.turn)
  const agents = useStore(stores.agent)
  const worktrees = useStore(stores.worktree)
  const gates = useStore(stores.gate)
  const delegatedTasks = useStore(stores.delegatedTask)
  const delegatedQuestions = useStore(stores.delegatedQuestion)
  const [viewMode, setViewMode] = useState<"thread" | "handoffs">("thread")
  const [forking, setForking] = useState(false)
  const [actionError, setActionError] = useState<string | null>(null)
  const [mergingBack, setMergingBack] = useState(false)
  const [mergedBack, setMergedBack] = useState(false)
  const forkingRef = useRef(false)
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

  // Reset to the conversation stream when switching channels or threads so
  // clicking another thread tab always lands on its messages first.
  useEffect(() => {
    void channelId
    activeThreadIdRef.current = activeThreadId
    setViewMode("thread")
    setActionError(null)
    setMergedBack(false)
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
  const worktree = thread?.worktreeId
    ? worktrees.find((wt) => wt.id === thread.worktreeId)
    : undefined

  function handleMergeBack() {
    if (!thread?.parentThreadId || mergingBackRef.current) {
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
          setMergedBack(true)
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
  const roomLabel = channel.name.trim() || t.mainThread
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
  const activeDelegationCount = threadDelegatedTasks.filter(
    (task) =>
      task.status === "queued" ||
      task.status === "starting" ||
      task.status === "running" ||
      task.status === "waiting_question",
  ).length
  const runningCount = thread
    ? turns.filter((tr) => tr.threadId === thread.id && tr.status === "running")
        .length + activeDelegationCount
    : 0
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
          tr.threadId === thread.id &&
          (tr.status === "running" ||
            tr.status === "queued" ||
            tr.status === "waiting_gate"),
      ) ||
      activeDelegationCount > 0 ||
      pendingCount > 0
    : false
  const latestCompletedTurn = thread
    ? [...turns]
        .filter((tr) => tr.threadId === thread.id && tr.status === "completed")
        .sort((a, b) =>
          (a.completedAt ?? a.createdAt).localeCompare(
            b.completedAt ?? b.createdAt,
          ),
        )
        .at(-1)
    : undefined

  function handleForkThread() {
    if (!channel || !thread || !latestCompletedTurn || forkingRef.current) {
      return
    }
    const reqThreadId = thread.id
    const targetChannelId = channel.id
    forkingRef.current = true
    setForking(true)
    setActionError(null)
    void client
      .call<{ thread: Thread }>("thread.fork", {
        threadId: reqThreadId,
        forkFromTurnId: latestCompletedTurn.id,
      })
      .then((result) => {
        if (result?.thread) {
          stores.thread.set((prev) => upsertEntity(prev, result.thread))
          if (activeThreadIdRef.current === reqThreadId) {
            navigate({
              kind: "channel",
              channelId: targetChannelId,
              threadId: result.thread.id,
            })
          }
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
        forkingRef.current = false
        setForking(false)
      })
  }

  const moreMenuItems: DropdownMenuItem[] = []
  if (onOpenCreateThread) {
    moreMenuItems.push({
      id: "new-thread",
      label: t.newThread,
      icon: <PlusIcon />,
      onSelect: () => onOpenCreateThread(channel.workspaceId),
    })
  }
  if (thread) {
    if (inspectPath) {
      moreMenuItems.push({
        id: "diff",
        label: t.diff,
        icon: <DiffIcon />,
        onSelect: () =>
          setInspector({
            kind: "diff",
            worktreePath: inspectPath,
            title: inspectorTitle,
            threadId: thread.id,
            workspaceId: channel.workspaceId,
            channelId: channel.id,
          }),
      })
    }
    moreMenuItems.push({
      id: "activity",
      label: t.activity,
      icon: <ActivityIcon />,
      onSelect: () =>
        setInspector({
          kind: "activity",
          threadId: thread.id,
          title: inspectorTitle,
          workspaceId: channel.workspaceId,
          channelId: channel.id,
          worktreePath: inspectPath,
        }),
    })
    moreMenuItems.push({
      id: "team",
      label: t.team,
      icon: <TeamIcon />,
      onSelect: () =>
        setInspector({
          kind: "team",
          workspaceId: channel.workspaceId,
          channelId: channel.id,
          threadId: thread.id,
          worktreePath: inspectPath,
        }),
    })
  }

  return (
    <div className="flex min-h-0 flex-1 flex-col">
      <SheetHeader
        actions={
          <div className="flex items-center gap-1">
            {runningCount > 0 || pendingCount > 0 ? (
              <div
                className="inline-flex shrink-0 items-center gap-0.5 text-[12px] text-ink-secondary tabular-nums"
                data-testid="thread-status-summary"
              >
                {runningCount > 0 ? (
                  <button
                    className="inline-flex h-6 cursor-pointer items-center gap-1.5 rounded-[var(--r-sm)] px-1.5 transition-colors hover:bg-hover hover:text-ink-primary"
                    onClick={() => {
                      if (activeDelegationCount > 0) {
                        setViewMode("handoffs")
                      } else if (thread) {
                        setInspector({
                          kind: "activity",
                          threadId: thread.id,
                          title: inspectorTitle,
                          workspaceId: channel.workspaceId,
                          channelId: channel.id,
                          worktreePath: inspectPath,
                        })
                      }
                    }}
                    type="button"
                  >
                    <span
                      aria-hidden
                      className="h-1.5 w-1.5 animate-[heph-pulse_1.6s_ease-in-out_infinite] rounded-full"
                      style={{ background: "var(--status-run-dot)" }}
                    />
                    <span className="whitespace-nowrap">
                      {runningCount} {t.runningShort}
                    </span>
                  </button>
                ) : null}
                {runningCount > 0 && pendingCount > 0 ? (
                  <span aria-hidden className="text-ink-muted">
                    ·
                  </span>
                ) : null}
                {pendingCount > 0 ? (
                  <button
                    className="inline-flex h-6 cursor-pointer items-center gap-1.5 rounded-[var(--r-sm)] px-1.5 transition-colors hover:bg-hover hover:text-ink-primary"
                    onClick={() => navigate({ kind: "needs-you" })}
                    type="button"
                  >
                    <span
                      aria-hidden
                      className="h-1.5 w-1.5 rounded-full"
                      style={{ background: "var(--status-warn-dot)" }}
                    />
                    <span className="whitespace-nowrap">
                      {pendingCount} {t.needYouShort}
                    </span>
                  </button>
                ) : null}
              </div>
            ) : null}
            {canMergeBack ? (
              <Button
                data-testid="merge-back-button"
                disabled={mergedBack}
                loading={mergingBack}
                onClick={handleMergeBack}
                size="sm"
                variant={mergedBack ? "tonal-sage" : "secondary"}
              >
                {mergingBack
                  ? t.mergingBack
                  : mergedBack
                    ? t.mergedBack
                    : t.mergeBack}
              </Button>
            ) : null}
            {thread && latestCompletedTurn ? (
              <Button
                data-testid="fork-thread-button"
                loading={forking}
                onClick={handleForkThread}
                size="sm"
                variant="ghost"
              >
                {forking ? t.forking : t.fork}
              </Button>
            ) : null}
            {thread ? (
              <Button
                data-testid="stop-button"
                disabled={!hasActiveWork}
                onClick={() => {
                  void client
                    .call("channels.stopThread", { threadId: thread.id })
                    .catch(() => {})
                }}
                size="sm"
                variant={hasActiveWork ? "destructive" : "ghost"}
              >
                {t.stop}
              </Button>
            ) : null}
            {moreMenuItems.length > 0 ? (
              <DropdownMenu
                align="right"
                ariaLabel={t.moreActions}
                items={moreMenuItems}
                trigger={<MoreDotsIcon />}
                triggerClassName="h-6 w-6 rounded-[var(--r-sm)] text-ink-secondary transition-colors hover:bg-hover hover:text-ink-primary"
                triggerTestId="thread-more-menu"
              />
            ) : null}
          </div>
        }
        left={
          <div className="flex min-w-0 items-center gap-2">
            {viewingSubagent && thread?.parentThreadId ? (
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
                  <span className="max-w-[140px] truncate text-ink-secondary">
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
              onOpenTeamInspector={() =>
                setInspector({
                  kind: "team",
                  workspaceId: channel.workspaceId,
                  channelId: channel.id,
                  threadId: thread?.id,
                })
              }
            />
            {thread ? (
              <>
                <span
                  aria-hidden
                  className="h-3.5 w-px shrink-0 bg-[var(--border-hairline)]"
                />
                <div className="shrink-0" data-testid="channel-view-toggle">
                  <SegmentedControl
                    ariaLabel={t.delegations}
                    onChange={setViewMode}
                    options={[
                      { value: "thread", label: t.threadLabel },
                      {
                        value: "handoffs",
                        label: t.delegations,
                        ...(threadDelegatedTasks.length > 0
                          ? { count: threadDelegatedTasks.length }
                          : {}),
                      },
                    ]}
                    value={viewMode}
                    variant="minimal"
                  />
                </div>
              </>
            ) : null}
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
            className="shrink-0 cursor-pointer hover:opacity-75"
            onClick={() => setActionError(null)}
            type="button"
          >
            ×
          </button>
        </div>
      ) : null}
      {visibleChannelThreads.length > 1 ? (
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
        viewMode === "handoffs" ? (
          <HandoffsView
            channelId={channel.id}
            maxAutoHops={channel.maxAutoHops}
            threadId={thread.id}
          />
        ) : (
          <>
            <div className="min-h-0 flex-1 overflow-y-auto">
              <TurnStream
                channelId={channel.id}
                gates={gates}
                leadAgentId={activeLeadId}
                threadId={thread.id}
                workspaceId={channel.workspaceId}
                worktreePath={inspectPath}
              />
            </div>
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
          </>
        )
      ) : (
        <div className="flex flex-1 items-center justify-center text-[13px] text-ink-muted">
          {t.emptyThread}
        </div>
      )}
    </div>
  )
}
