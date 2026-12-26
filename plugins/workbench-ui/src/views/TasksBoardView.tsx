import type {
  AgentAvatar as AgentAvatarModel,
  ArtifactRef,
  Channel,
  DecisionGate,
  DelegatedTask,
  Message,
  Thread,
  Turn,
  Workspace,
  Worktree,
} from "@heph/protocol"
import { useMemo, useRef, useState } from "react"
import { useApp } from "../app-context.js"
import { SheetHeader } from "../components/SheetHeader.js"
import { useStore } from "../hooks.js"
import { formatDurationMs, formatRelativeTime } from "../lib/format.js"
import { renderMarkdown, stripMarkdown } from "../lib/markdown.js"
import { upsertEntity } from "../lib/project-helpers.js"
import { AgentAvatar } from "../primitives/AgentAvatar.js"
import { Button } from "../primitives/Button.js"
import { SegmentedControl } from "../primitives/SegmentedControl.js"
import { Select } from "../primitives/Select.js"

type TaskColumn = "needs-you" | "running" | "done"
type StatusFilter = "all" | "active" | "done"

interface ResolvedAgentSummary {
  name: string
  providerId: string
  avatar?: AgentAvatarModel
  archived: boolean
}

interface TaskCardModel {
  column: TaskColumn
  thread: Thread
  workspace?: Workspace
  channel?: Channel
  worktree?: Worktree
  agent: ResolvedAgentSummary
  title: string
  snippet?: string
  timestamp: string
  pendingGate?: DecisionGate
  runningTurn?: Turn
  latestTurn?: Turn
  turnsCount: number
  completedDelegations: number
  totalDelegations: number
  artifacts: readonly ArtifactRef[]
  whatHappened: readonly string[]
  diffTargetPath?: string
}

interface ProjectTaskGroup {
  workspaceId: string
  name: string
  tasks: readonly TaskCardModel[]
  latestTimestamp: string
}

const COLUMN_SORT_PRIORITY: Record<TaskColumn, number> = {
  "needs-you": 0,
  running: 1,
  done: 2,
}

function compareTurnsChronological(a: Turn, b: Turn): number {
  const timeCmp = a.createdAt.localeCompare(b.createdAt)
  if (timeCmp !== 0) {
    return timeCmp
  }
  return a.triggerSequence - b.triggerSequence
}

function compareMessagesChronological(a: Message, b: Message): number {
  if (a.sequence !== b.sequence) {
    return a.sequence - b.sequence
  }
  return a.createdAt.localeCompare(b.createdAt)
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
}

function describeGateDetail(gate: DecisionGate): string | undefined {
  const payload = isRecord(gate.payload) ? gate.payload : undefined
  if (!payload) {
    return undefined
  }
  const candidates = [
    payload.command,
    payload.cmd,
    payload.path,
    payload.filePath,
    payload.question,
    payload.description,
  ]
  for (const candidate of candidates) {
    if (typeof candidate === "string" && candidate.trim().length > 0) {
      return candidate.trim()
    }
  }
  return undefined
}

function resolveThreadTitle(
  thread: Thread,
  channel: Channel | undefined,
  agentName: string,
  mainThreadLabel: string,
): string {
  if (thread.title && thread.title.trim().length > 0) {
    return thread.title.trim()
  }
  if (channel?.kind === "dm") {
    return agentName
  }
  if (channel) {
    const lower = channel.name.toLowerCase()
    return lower === "main" || lower === "general"
      ? mainThreadLabel
      : `# ${channel.name}`
  }
  return thread.id.slice(0, 8)
}

function formatWorktreeLabel(worktree: Worktree): string {
  const folder = worktree.path.split("/").pop() ?? worktree.id
  return `wt/${folder}`
}

function summarizeBullet(text: string): string | null {
  const plain = stripMarkdown(text).replace(/\s+/g, " ").trim()
  if (!plain) {
    return null
  }
  return plain.length > 108 ? `${plain.slice(0, 107).trimEnd()}…` : plain
}

function buildWhatHappenedBullets(
  pendingGate: DecisionGate | undefined,
  threadMessages: readonly Message[],
  threadTurns: readonly Turn[],
): string[] {
  const bullets: string[] = []
  const seen = new Set<string>()
  const push = (raw: string | undefined) => {
    if (!raw || bullets.length >= 4) {
      return
    }
    const line = summarizeBullet(raw)
    if (!line) {
      return
    }
    const key = line.toLowerCase()
    if (seen.has(key)) {
      return
    }
    seen.add(key)
    bullets.push(line)
  }

  if (pendingGate) {
    push(pendingGate.title)
  }

  for (
    let i = threadMessages.length - 1;
    i >= 0 && bullets.length < 4;
    i -= 1
  ) {
    const msg = threadMessages[i]
    if (msg.authorType === "agent" && msg.body.trim().length > 0) {
      push(msg.body)
    }
  }

  for (let i = threadTurns.length - 1; i >= 0 && bullets.length < 4; i -= 1) {
    const tr = threadTurns[i]
    if (tr.completedReply && tr.completedReply.trim().length > 0) {
      push(tr.completedReply)
    }
  }

  if (bullets.length === 0) {
    for (
      let i = threadMessages.length - 1;
      i >= 0 && bullets.length < 2;
      i -= 1
    ) {
      const msg = threadMessages[i]
      if (msg.body.trim().length > 0) {
        push(msg.body)
      }
    }
  }

  return bullets
}

function TaskStatusRing({
  column,
  size = 16,
}: {
  column: TaskColumn
  size?: number
}) {
  if (column === "needs-you") {
    return (
      <svg
        aria-hidden="true"
        className="shrink-0"
        fill="none"
        height={size}
        viewBox="0 0 16 16"
        width={size}
      >
        <circle
          cx="8"
          cy="8"
          r="6"
          stroke="var(--status-warn-dot)"
          strokeWidth="1.5"
        />
        <circle cx="8" cy="8" fill="var(--status-warn-dot)" r="2" />
      </svg>
    )
  }
  if (column === "running") {
    return (
      <svg
        aria-hidden="true"
        className="shrink-0 animate-spin"
        fill="none"
        height={size}
        viewBox="0 0 16 16"
        width={size}
      >
        <circle
          cx="8"
          cy="8"
          opacity="0.28"
          r="6"
          stroke="var(--status-run-dot)"
          strokeWidth="1.5"
        />
        <path
          d="M8 2a6 6 0 0 1 6 6"
          stroke="var(--status-run-dot)"
          strokeLinecap="round"
          strokeWidth="1.6"
        />
      </svg>
    )
  }
  return (
    <svg
      aria-hidden="true"
      className="shrink-0"
      fill="none"
      height={size}
      viewBox="0 0 16 16"
      width={size}
    >
      <circle
        cx="8"
        cy="8"
        fill="var(--status-done-bg)"
        r="6.25"
        stroke="var(--status-done-dot)"
        strokeWidth="1.35"
      />
      <path
        d="M5.4 8.2L7.2 10L10.7 6.3"
        stroke="var(--status-done-dot)"
        strokeLinecap="round"
        strokeLinejoin="round"
        strokeWidth="1.5"
      />
    </svg>
  )
}

function FolderIcon() {
  return (
    <svg
      aria-hidden="true"
      className="h-3.5 w-3.5 shrink-0 text-ink-muted"
      fill="none"
      viewBox="0 0 16 16"
    >
      <path
        d="M2.25 4.25A1.25 1.25 0 0 1 3.5 3h2.6c.33 0 .64.14.87.38l.85.87h4.68A1.25 1.25 0 0 1 13.75 5.5v6.25A1.25 1.25 0 0 1 12.5 13h-9a1.25 1.25 0 0 1-1.25-1.25v-7.5Z"
        stroke="currentColor"
        strokeLinejoin="round"
        strokeWidth="1.3"
      />
    </svg>
  )
}

function ArtifactDocIcon() {
  return (
    <svg
      aria-hidden="true"
      className="h-3 w-3 shrink-0 text-ink-muted"
      fill="none"
      viewBox="0 0 16 16"
    >
      <path
        d="M4.25 2.5h5.1l2.4 2.4v8.6H4.25V2.5Z"
        stroke="currentColor"
        strokeLinejoin="round"
        strokeWidth="1.3"
      />
      <path
        d="M9.25 2.5v2.5h2.5"
        stroke="currentColor"
        strokeLinejoin="round"
        strokeWidth="1.3"
      />
    </svg>
  )
}

/**
 * `Agent / Tasks` view: calm project-grouped collapsible list
 * derived purely from live stores (`gate`, `turn`, `thread`, `message`,
 * `worktree`, `workspace`, `agent`, `artifact`, `delegatedTask`), paired with
 * a right slide-over detail inspector for inline gate approval, stop, diff,
 * and thread jump.
 */
export function TasksBoardView() {
  const { client, stores, t, locale, navigate, setInspector } = useApp()
  const workspaces = useStore(stores.workspace)
  const channels = useStore(stores.channel)
  const threads = useStore(stores.thread)
  const turns = useStore(stores.turn)
  const gates = useStore(stores.gate)
  const messages = useStore(stores.message)
  const agents = useStore(stores.agent)
  const worktrees = useStore(stores.worktree)
  const artifacts = useStore(stores.artifact)
  const delegatedTasks = useStore(stores.delegatedTask)

  const [statusFilter, setStatusFilter] = useState<StatusFilter>("all")
  const [projectFilter, setProjectFilter] = useState<string>("all")
  const [collapsedGroups, setCollapsedGroups] = useState<ReadonlySet<string>>(
    () => new Set(),
  )
  const [selectedThreadId, setSelectedThreadId] = useState<string | null>(null)
  const [inFlightGateIds, setInFlightGateIds] = useState<ReadonlySet<string>>(
    () => new Set(),
  )
  const [inFlightStopThreadIds, setInFlightStopThreadIds] = useState<
    ReadonlySet<string>
  >(() => new Set())
  const [previewError, setPreviewError] = useState<{
    threadId: string
    message: string
  } | null>(null)

  const inFlightGatesRef = useRef(new Set<string>())
  const inFlightStopsRef = useRef(new Set<string>())
  const selectedThreadIdRef = useRef<string | null>(null)

  const effectiveProjectFilter =
    projectFilter !== "all" && !workspaces.some((ws) => ws.id === projectFilter)
      ? "all"
      : projectFilter

  const projectOptions = useMemo(
    () => [
      { value: "all", label: `${t.projects}: ${t.all}` },
      ...workspaces.map((ws) => ({ value: ws.id, label: ws.name })),
    ],
    [t.all, t.projects, workspaces],
  )

  const { needsYouCards, runningCards, doneCards, allCards } = useMemo(() => {
    const workspaceById = new Map(workspaces.map((ws) => [ws.id, ws]))
    const channelById = new Map(channels.map((ch) => [ch.id, ch]))
    // Keep archived profiles in the lookup so historical cards remain intact.
    const agentById = new Map(agents.map((ag) => [ag.id, ag]))
    const worktreeById = new Map(worktrees.map((wt) => [wt.id, wt]))

    const pendingGatesByThread = new Map<string, DecisionGate[]>()
    for (const gate of gates) {
      if (gate.status !== "pending") {
        continue
      }
      const list = pendingGatesByThread.get(gate.threadId) ?? []
      list.push(gate)
      pendingGatesByThread.set(gate.threadId, list)
    }
    for (const list of pendingGatesByThread.values()) {
      list.sort((a, b) => b.createdAt.localeCompare(a.createdAt))
    }

    const turnsByThread = new Map<string, Turn[]>()
    for (const turn of turns) {
      const list = turnsByThread.get(turn.threadId) ?? []
      list.push(turn)
      turnsByThread.set(turn.threadId, list)
    }
    for (const list of turnsByThread.values()) {
      list.sort(compareTurnsChronological)
    }

    const messagesByThread = new Map<string, Message[]>()
    for (const message of messages) {
      const list = messagesByThread.get(message.threadId) ?? []
      list.push(message)
      messagesByThread.set(message.threadId, list)
    }
    for (const list of messagesByThread.values()) {
      list.sort(compareMessagesChronological)
    }

    const artifactsByThread = new Map<string, ArtifactRef[]>()
    for (const art of artifacts) {
      const list = artifactsByThread.get(art.threadId) ?? []
      list.push(art)
      artifactsByThread.set(art.threadId, list)
    }

    const delegationsByThread = new Map<string, DelegatedTask[]>()
    for (const dt of delegatedTasks) {
      const list = delegationsByThread.get(dt.parentThreadId) ?? []
      list.push(dt)
      delegationsByThread.set(dt.parentThreadId, list)
    }

    const needsYou: TaskCardModel[] = []
    const running: TaskCardModel[] = []
    const done: TaskCardModel[] = []

    for (const thread of threads) {
      if (
        effectiveProjectFilter !== "all" &&
        thread.workspaceId !== effectiveProjectFilter
      ) {
        continue
      }

      const threadPendingGates = pendingGatesByThread.get(thread.id) ?? []
      const threadTurns = turnsByThread.get(thread.id) ?? []
      const runningTurn = [...threadTurns]
        .reverse()
        .find((tr) => tr.status === "running")
      const latestTurn = threadTurns.at(-1)

      let column: TaskColumn | null = null
      if (threadPendingGates.length > 0) {
        column = "needs-you"
      } else if (runningTurn !== undefined) {
        column = "running"
      } else if (latestTurn?.status === "completed") {
        column = "done"
      }

      if (column === null) {
        continue
      }

      const workspace = workspaceById.get(thread.workspaceId)
      const channel = channelById.get(thread.channelId)
      const worktree = thread.worktreeId
        ? worktreeById.get(thread.worktreeId)
        : undefined
      const threadMessages = messagesByThread.get(thread.id) ?? []
      const threadArtifacts = artifactsByThread.get(thread.id) ?? []
      const threadDelegations = delegationsByThread.get(thread.id) ?? []

      const latestAgentMessage = [...threadMessages]
        .reverse()
        .find((m) => m.authorType === "agent" && m.body.trim().length > 0)
      const latestAnyMessage = [...threadMessages]
        .reverse()
        .find((m) => m.body.trim().length > 0)

      const pendingGate = threadPendingGates[0]
      const gateTurn = pendingGate?.turnId
        ? threadTurns.find((tr) => tr.id === pendingGate.turnId)
        : undefined

      const candidateAgentIds = [
        gateTurn?.agentProfileId,
        runningTurn?.agentProfileId,
        latestTurn?.agentProfileId,
        latestAgentMessage?.agentProfileId,
        channel?.leadAgentId,
      ]
      let profile = candidateAgentIds
        .map((id) => (id ? agentById.get(id) : undefined))
        .find((found) => found !== undefined)
      if (!profile) {
        profile = agents.find((ag) => ag.workspaceId === thread.workspaceId)
      }

      const agent: ResolvedAgentSummary = profile
        ? {
            name: profile.name,
            providerId: profile.providerId,
            avatar: profile.avatar,
            archived: profile.archivedAt !== undefined,
          }
        : {
            name: latestAgentMessage?.authorLabel ?? channel?.name ?? "Agent",
            providerId: "claude-code",
            avatar: undefined,
            archived: false,
          }

      const title = resolveThreadTitle(
        thread,
        channel,
        agent.name,
        t.mainThread,
      )
      const snippet =
        latestAgentMessage?.body.trim() ||
        latestAnyMessage?.body.trim() ||
        latestTurn?.completedReply?.trim() ||
        undefined

      const timestamp =
        column === "needs-you" && pendingGate
          ? pendingGate.createdAt
          : column === "running" && runningTurn
            ? runningTurn.createdAt
            : (latestTurn?.completedAt ??
              latestTurn?.createdAt ??
              thread.createdAt)

      const diffTargetPath =
        worktree?.path ??
        thread.originCwd ??
        thread.repoPath ??
        workspace?.rootPath

      const completedDelegations = threadDelegations.filter(
        (dt) => dt.status === "completed",
      ).length

      const card: TaskCardModel = {
        column,
        thread,
        workspace,
        channel,
        worktree,
        agent,
        title,
        snippet,
        timestamp,
        pendingGate,
        runningTurn,
        latestTurn,
        turnsCount: threadTurns.length,
        completedDelegations,
        totalDelegations: threadDelegations.length,
        artifacts: threadArtifacts,
        whatHappened: buildWhatHappenedBullets(
          pendingGate,
          threadMessages,
          threadTurns,
        ),
        diffTargetPath,
      }

      if (column === "needs-you") {
        needsYou.push(card)
      } else if (column === "running") {
        running.push(card)
      } else {
        done.push(card)
      }
    }

    needsYou.sort((a, b) => b.timestamp.localeCompare(a.timestamp))
    running.sort((a, b) => b.timestamp.localeCompare(a.timestamp))
    done.sort((a, b) => b.timestamp.localeCompare(a.timestamp))

    return {
      needsYouCards: needsYou,
      runningCards: running,
      doneCards: done,
      allCards: [...needsYou, ...running, ...done],
    }
  }, [
    agents,
    artifacts,
    channels,
    delegatedTasks,
    effectiveProjectFilter,
    gates,
    messages,
    t.mainThread,
    threads,
    turns,
    workspaces,
    worktrees,
  ])

  const activeCount = needsYouCards.length + runningCards.length

  const visibleCards = useMemo(() => {
    if (statusFilter === "active") {
      return [...needsYouCards, ...runningCards]
    }
    if (statusFilter === "done") {
      return doneCards
    }
    return allCards
  }, [allCards, doneCards, needsYouCards, runningCards, statusFilter])

  const projectGroups = useMemo<ProjectTaskGroup[]>(() => {
    const byWs = new Map<string, TaskCardModel[]>()
    for (const card of visibleCards) {
      const wsId = card.thread.workspaceId
      const list = byWs.get(wsId) ?? []
      list.push(card)
      byWs.set(wsId, list)
    }

    const groups: ProjectTaskGroup[] = []
    for (const [workspaceId, list] of byWs.entries()) {
      list.sort((a, b) => {
        const prio =
          COLUMN_SORT_PRIORITY[a.column] - COLUMN_SORT_PRIORITY[b.column]
        if (prio !== 0) {
          return prio
        }
        return b.timestamp.localeCompare(a.timestamp)
      })
      const name = list[0]?.workspace?.name ?? workspaceId.slice(0, 8)
      const latestTimestamp = list.reduce(
        (max, item) =>
          item.timestamp.localeCompare(max) > 0 ? item.timestamp : max,
        list[0]?.timestamp ?? "",
      )
      groups.push({
        workspaceId,
        name,
        tasks: list,
        latestTimestamp,
      })
    }

    groups.sort((a, b) => b.latestTimestamp.localeCompare(a.latestTimestamp))
    return groups
  }, [visibleCards])

  const selectedCard =
    selectedThreadId !== null
      ? (allCards.find((card) => card.thread.id === selectedThreadId) ?? null)
      : null

  selectedThreadIdRef.current = selectedCard?.thread.id ?? null

  function selectCard(threadId: string | null) {
    setSelectedThreadId(threadId)
    setPreviewError((prev) =>
      prev && prev.threadId !== threadId ? null : prev,
    )
  }

  function toggleGroup(workspaceId: string) {
    setCollapsedGroups((prev) => {
      const next = new Set(prev)
      if (next.has(workspaceId)) {
        next.delete(workspaceId)
      } else {
        next.add(workspaceId)
      }
      return next
    })
  }

  async function handleGateResolve(
    gate: DecisionGate,
    threadId: string,
    outcome: "approved" | "rejected",
  ) {
    if (inFlightGatesRef.current.has(gate.id)) {
      return
    }
    inFlightGatesRef.current.add(gate.id)
    setInFlightGateIds(new Set(inFlightGatesRef.current))
    setPreviewError((prev) => (prev?.threadId === threadId ? null : prev))

    try {
      const resolved = await client.call<DecisionGate>("gate.resolve", {
        gateId: gate.id,
        resolution: { outcome },
      })
      if (
        resolved &&
        typeof resolved === "object" &&
        "id" in resolved &&
        "status" in resolved
      ) {
        stores.gate.set((prev) => upsertEntity(prev, resolved))
      }
    } catch (cause: unknown) {
      const message =
        cause instanceof Error && cause.message.trim().length > 0
          ? cause.message
          : t.requestFailed
      if (selectedThreadIdRef.current === threadId) {
        setPreviewError({ threadId, message })
      }
    } finally {
      inFlightGatesRef.current.delete(gate.id)
      setInFlightGateIds(new Set(inFlightGatesRef.current))
    }
  }

  async function handleStopThread(threadId: string) {
    if (inFlightStopsRef.current.has(threadId)) {
      return
    }
    inFlightStopsRef.current.add(threadId)
    setInFlightStopThreadIds(new Set(inFlightStopsRef.current))
    setPreviewError((prev) => (prev?.threadId === threadId ? null : prev))

    try {
      await client.call("channels.stopThread", { threadId })
    } catch (cause: unknown) {
      const message =
        cause instanceof Error && cause.message.trim().length > 0
          ? cause.message
          : t.requestFailed
      if (selectedThreadIdRef.current === threadId) {
        setPreviewError({ threadId, message })
      }
    } finally {
      inFlightStopsRef.current.delete(threadId)
      setInFlightStopThreadIds(new Set(inFlightStopsRef.current))
    }
  }

  function openDiffForCard(card: TaskCardModel) {
    if (!card.diffTargetPath) {
      return
    }
    setInspector({
      kind: "diff",
      worktreePath: card.diffTargetPath,
      title: card.worktree ? formatWorktreeLabel(card.worktree) : card.title,
      threadId: card.thread.id,
      workspaceId: card.thread.workspaceId,
      channelId: card.thread.channelId,
    })
  }

  const activeError =
    selectedCard && previewError?.threadId === selectedCard.thread.id
      ? previewError.message
      : null

  const activeGateBusy =
    selectedCard?.pendingGate !== undefined &&
    inFlightGateIds.has(selectedCard.pendingGate.id)
  const activeStopBusy =
    selectedCard !== null && inFlightStopThreadIds.has(selectedCard.thread.id)

  const selectedDuration = selectedCard?.latestTurn
    ? formatDurationMs(selectedCard.latestTurn.durationMs)
    : null

  const selectedStatusLabel = selectedCard
    ? selectedCard.column === "needs-you"
      ? t.waitingGate
      : selectedCard.column === "running"
        ? t.running
        : t.done
    : ""

  return (
    <div
      className="flex min-h-0 flex-1 flex-col bg-surface"
      data-testid="tasks-board-view"
    >
      <SheetHeader
        actions={
          <div className="flex items-center gap-1.5 text-[11.5px] tabular-nums">
            {needsYouCards.length > 0 ? (
              <span
                className="inline-flex h-5 items-center gap-1.5 rounded-[5px] bg-status-warn px-2 font-medium text-status-warn-fg"
                data-testid="tasks-summary-needs-you"
              >
                <span
                  aria-hidden="true"
                  className="h-1.5 w-1.5 rounded-full"
                  style={{ background: "var(--status-warn-dot)" }}
                />
                {t.needsYou} {needsYouCards.length}
              </span>
            ) : null}
            {runningCards.length > 0 ? (
              <span
                className="inline-flex h-5 items-center gap-1.5 rounded-[5px] bg-status-run px-2 font-medium text-status-run-fg"
                data-testid="tasks-summary-running"
              >
                <span
                  aria-hidden="true"
                  className="h-1.5 w-1.5 rounded-full animate-[heph-pulse_1.6s_ease-in-out_infinite]"
                  style={{ background: "var(--status-run-dot)" }}
                />
                {t.running} {runningCards.length}
              </span>
            ) : null}
          </div>
        }
        left={
          <div className="flex min-w-0 items-center gap-4">
            <div className="flex shrink-0 items-baseline gap-1.5">
              <span className="text-[14px] font-semibold tracking-[-0.015em] text-ink-primary">
                {t.tasks}
              </span>
              <span
                className="text-[12.5px] text-ink-muted tabular-nums"
                data-testid="tasks-total-count"
              >
                {allCards.length}
              </span>
            </div>

            <SegmentedControl
              ariaLabel={t.statusLabel}
              onChange={setStatusFilter}
              options={[
                { value: "all", label: t.all, count: allCards.length },
                { value: "active", label: t.active, count: activeCount },
                { value: "done", label: t.done, count: doneCards.length },
              ]}
              value={statusFilter}
              variant="minimal"
            />

            {workspaces.length > 1 ? (
              <Select
                ariaLabel={t.projects}
                onChange={setProjectFilter}
                options={projectOptions}
                size="sm"
                testId="tasks-project-filter"
                value={effectiveProjectFilter}
                variant="ghost"
              />
            ) : null}
          </div>
        }
      />

      <div className="flex min-h-0 flex-1 overflow-hidden">
        <div className="min-w-0 flex-1 overflow-y-auto bg-surface">
          {projectGroups.length === 0 ? (
            <div
              className="flex h-52 items-center justify-center text-[13px] text-ink-muted"
              data-testid="tasks-empty"
            >
              {t.noTasksInColumn}
            </div>
          ) : (
            <div className="py-2">
              {projectGroups.map((group) => {
                const collapsed = collapsedGroups.has(group.workspaceId)
                return (
                  <section
                    aria-label={group.name}
                    className="mb-1"
                    data-testid={`tasks-group-${group.workspaceId}`}
                    key={group.workspaceId}
                  >
                    <button
                      aria-expanded={!collapsed}
                      className="flex w-full cursor-pointer items-center gap-2 px-5 py-2 text-left transition-colors hover:bg-subtle/70"
                      data-testid={`tasks-group-toggle-${group.workspaceId}`}
                      onClick={() => toggleGroup(group.workspaceId)}
                      type="button"
                    >
                      <svg
                        aria-hidden="true"
                        className={`h-3 w-3 shrink-0 text-ink-muted transition-transform duration-[var(--t-fast)] ${
                          collapsed ? "-rotate-90" : "rotate-0"
                        }`}
                        fill="none"
                        viewBox="0 0 12 12"
                      >
                        <path
                          d="M3 4.5L6 7.5L9 4.5"
                          stroke="currentColor"
                          strokeLinecap="round"
                          strokeLinejoin="round"
                          strokeWidth="1.4"
                        />
                      </svg>
                      <FolderIcon />
                      <span className="truncate text-[12.5px] font-medium text-ink-primary">
                        {group.name}
                      </span>
                      <span className="text-[12px] text-ink-muted tabular-nums">
                        {group.tasks.length}
                      </span>
                    </button>

                    {!collapsed ? (
                      <div>
                        {group.tasks.map((card) => {
                          const selected =
                            selectedCard?.thread.id === card.thread.id
                          const age = formatRelativeTime(card.timestamp, locale)
                          const inlineSnippet = card.pendingGate
                            ? card.pendingGate.title
                            : card.snippet
                              ? stripMarkdown(card.snippet)
                              : undefined
                          const progressLabel =
                            card.totalDelegations > 0
                              ? t.stepsProgress(
                                  card.completedDelegations,
                                  card.totalDelegations,
                                )
                              : card.turnsCount > 0
                                ? `${card.turnsCount}`
                                : null

                          return (
                            <button
                              className={`flex w-full cursor-pointer items-center justify-between gap-3 border-b border-hairline px-5 py-2.5 text-left transition-colors ${
                                selected
                                  ? "bg-hover"
                                  : "bg-surface hover:bg-subtle"
                              }`}
                              data-status={card.column}
                              data-testid={`task-card-${card.thread.id}`}
                              key={card.thread.id}
                              onClick={() => selectCard(card.thread.id)}
                              type="button"
                            >
                              <div className="flex min-w-0 flex-1 items-center gap-2.5 pl-3">
                                <TaskStatusRing column={card.column} />
                                <span className="max-w-[44%] shrink-0 truncate text-[13px] font-medium text-ink-primary">
                                  {card.title}
                                </span>
                                {inlineSnippet ? (
                                  <span className="min-w-0 flex-1 truncate text-[12.5px] text-ink-muted">
                                    {inlineSnippet}
                                  </span>
                                ) : null}
                              </div>

                              <div className="flex shrink-0 items-center gap-2.5 text-[11.5px] tabular-nums">
                                {card.pendingGate ? (
                                  <span className="rounded-[5px] bg-status-warn px-1.5 py-0.5 text-[11px] font-medium leading-none text-status-warn-fg">
                                    {t.needsYou}
                                  </span>
                                ) : null}
                                {card.worktree ? (
                                  <span className="max-w-[120px] truncate rounded-[4px] bg-subtle px-1.5 py-0.5 font-mono text-[10.5px] text-ink-muted">
                                    {formatWorktreeLabel(card.worktree)}
                                  </span>
                                ) : null}
                                {progressLabel ? (
                                  <span className="text-ink-muted">
                                    {progressLabel}
                                  </span>
                                ) : null}
                                {card.artifacts.length > 0 ? (
                                  <span className="inline-flex items-center gap-1 text-ink-muted">
                                    <ArtifactDocIcon />
                                    {card.artifacts.length}
                                  </span>
                                ) : null}
                                {age ? (
                                  <span className="w-8 text-right text-ink-muted">
                                    {age}
                                  </span>
                                ) : null}
                              </div>
                            </button>
                          )
                        })}
                      </div>
                    ) : null}
                  </section>
                )
              })}
            </div>
          )}
        </div>

        {selectedCard ? (
          <aside
            className="flex w-[380px] shrink-0 flex-col border-l border-hairline bg-surface"
            data-testid="task-preview-panel"
          >
            <div className="flex h-[46px] shrink-0 items-center justify-between gap-2 border-b border-hairline pr-12 pl-4">
              <div className="flex min-w-0 items-center gap-2">
                <TaskStatusRing column={selectedCard.column} size={15} />
                <span className="truncate text-[13.5px] font-semibold text-ink-primary">
                  {selectedCard.title}
                </span>
              </div>
              <button
                aria-label={t.close}
                className="inline-flex h-6 w-6 shrink-0 cursor-pointer items-center justify-center rounded-[var(--r-sm)] text-ink-muted hover:bg-hover hover:text-ink-primary"
                data-testid="task-preview-close"
                onClick={() => selectCard(null)}
                type="button"
              >
                ×
              </button>
            </div>

            <div className="min-h-0 flex-1 space-y-4 overflow-y-auto p-4">
              {selectedCard.pendingGate ? (
                <div
                  className="space-y-2.5 rounded-[10px] bg-status-warn/40 p-3 shadow-hairline"
                  data-testid="task-preview-gate"
                >
                  <div className="flex items-center justify-between gap-2">
                    <div className="flex items-center gap-1.5 text-[11.5px]">
                      <span className="rounded-[4px] bg-status-warn px-1.5 py-0.5 font-medium text-status-warn-fg">
                        {t.needsYou}
                      </span>
                      <span className="text-ink-secondary">
                        {selectedCard.pendingGate.kind === "permission"
                          ? t.gatePermission
                          : t.gateQuestion}
                      </span>
                    </div>
                    <span className="text-[11px] text-ink-muted tabular-nums">
                      {formatRelativeTime(
                        selectedCard.pendingGate.createdAt,
                        locale,
                      )}
                    </span>
                  </div>

                  <div className="text-[13px] font-medium leading-snug text-ink-primary">
                    {selectedCard.pendingGate.title}
                  </div>

                  {describeGateDetail(selectedCard.pendingGate) ? (
                    <div className="break-all rounded-[var(--r-sm)] bg-surface/90 px-2.5 py-1.5 font-mono text-[11.5px] text-ink-secondary shadow-hairline">
                      {describeGateDetail(selectedCard.pendingGate)}
                    </div>
                  ) : null}

                  {selectedCard.pendingGate.kind === "permission" ? (
                    <div className="flex items-center gap-2 pt-0.5">
                      <Button
                        className="flex-1"
                        data-testid="task-preview-approve"
                        disabled={activeGateBusy}
                        loading={activeGateBusy}
                        onClick={() => {
                          if (selectedCard.pendingGate) {
                            void handleGateResolve(
                              selectedCard.pendingGate,
                              selectedCard.thread.id,
                              "approved",
                            )
                          }
                        }}
                        size="sm"
                        variant="ink"
                      >
                        {t.approve}
                      </Button>
                      <Button
                        className="flex-1"
                        data-testid="task-preview-deny"
                        disabled={activeGateBusy}
                        onClick={() => {
                          if (selectedCard.pendingGate) {
                            void handleGateResolve(
                              selectedCard.pendingGate,
                              selectedCard.thread.id,
                              "rejected",
                            )
                          }
                        }}
                        size="sm"
                        variant="secondary"
                      >
                        {t.deny}
                      </Button>
                    </div>
                  ) : (
                    <div className="pt-0.5">
                      <Button
                        data-testid="task-preview-answer"
                        onClick={() => navigate({ kind: "needs-you" })}
                        size="sm"
                        variant="ink"
                      >
                        {t.needsYou}
                      </Button>
                    </div>
                  )}
                </div>
              ) : null}

              <dl className="grid grid-cols-[76px_1fr] items-center gap-x-3 gap-y-2.5 text-[12px]">
                <dt className="text-ink-muted">{t.statusLabel}</dt>
                <dd className="flex items-center gap-1.5 font-medium text-ink-primary">
                  <TaskStatusRing column={selectedCard.column} size={14} />
                  <span>{selectedStatusLabel}</span>
                  {selectedDuration ? (
                    <span className="font-normal text-ink-muted tabular-nums">
                      · {selectedDuration}
                    </span>
                  ) : null}
                </dd>

                <dt className="text-ink-muted">{t.projectLabel}</dt>
                <dd className="truncate font-medium text-ink-primary">
                  {selectedCard.workspace?.name ??
                    selectedCard.thread.workspaceId.slice(0, 8)}
                </dd>

                <dt className="text-ink-muted">{t.agents}</dt>
                <dd className="flex min-w-0 items-center gap-2">
                  <AgentAvatar
                    avatar={selectedCard.agent.avatar}
                    name={selectedCard.agent.name}
                    providerId={selectedCard.agent.providerId}
                    size="md"
                  />
                  <span className="truncate font-medium text-ink-primary">
                    {selectedCard.agent.name}
                  </span>
                  {selectedCard.agent.archived ? (
                    <span className="shrink-0 rounded-[4px] bg-subtle px-1.5 py-0.5 text-[10.5px] text-ink-muted">
                      {t.archived}
                    </span>
                  ) : null}
                </dd>

                {selectedCard.worktree ? (
                  <>
                    <dt className="text-ink-muted">{t.worktreeLabel}</dt>
                    <dd className="truncate font-mono text-[11.5px] text-ink-secondary">
                      {formatWorktreeLabel(selectedCard.worktree)} ·{" "}
                      {selectedCard.worktree.branch}
                    </dd>
                  </>
                ) : (selectedCard.thread.originCwd ??
                  selectedCard.thread.repoPath) ? (
                  <>
                    <dt className="text-ink-muted">{t.pathLabel}</dt>
                    <dd className="truncate font-mono text-[11.5px] text-ink-secondary">
                      {selectedCard.thread.originCwd ??
                        selectedCard.thread.repoPath}
                    </dd>
                  </>
                ) : null}
              </dl>

              {selectedCard.whatHappened.length > 0 ? (
                <div className="space-y-1.5 border-t border-hairline pt-3.5">
                  <div className="text-[12px] font-medium text-ink-muted">
                    {t.whatHappenedSoFar}
                  </div>
                  <ul className="space-y-1.5 text-[12.5px] leading-[1.45] text-ink-secondary">
                    {selectedCard.whatHappened.map((line) => (
                      <li className="flex items-start gap-2" key={line}>
                        <span
                          aria-hidden="true"
                          className="mt-[7px] h-1 w-1 shrink-0 rounded-full bg-ink-muted"
                        />
                        <span className="min-w-0 break-words">{line}</span>
                      </li>
                    ))}
                  </ul>
                </div>
              ) : null}

              <div
                className="space-y-1.5 border-t border-hairline pt-3.5"
                data-testid="task-preview-snippet"
              >
                <div className="text-[12px] font-medium text-ink-muted">
                  {t.latestReply}
                </div>
                <div className="max-h-[240px] overflow-y-auto rounded-[10px] bg-tray p-3 text-[12.5px] leading-[1.5] text-ink-secondary shadow-hairline">
                  {selectedCard.snippet ? (
                    <div className="flex flex-col gap-1.5 text-ink-primary">
                      {renderMarkdown(
                        selectedCard.snippet,
                        agents,
                        selectedCard.thread.id,
                      )}
                    </div>
                  ) : (
                    <span className="text-ink-muted">{t.noActivity}</span>
                  )}
                </div>
              </div>

              {selectedCard.worktree || selectedCard.artifacts.length > 0 ? (
                <div className="space-y-2 border-t border-hairline pt-3.5">
                  <div className="flex items-center gap-1.5 text-[12px] font-medium text-ink-muted">
                    <span>{t.artifactsLabel}</span>
                    <span className="tabular-nums">
                      {selectedCard.artifacts.length +
                        (selectedCard.worktree ? 1 : 0)}
                    </span>
                  </div>
                  <div className="flex flex-wrap gap-1.5">
                    {selectedCard.worktree ? (
                      <button
                        className="inline-flex cursor-pointer items-center gap-1.5 rounded-[var(--r-sm)] bg-tray px-2 py-1 font-mono text-[11.5px] text-ink-primary shadow-hairline transition-colors hover:bg-hover"
                        onClick={() => openDiffForCard(selectedCard)}
                        type="button"
                      >
                        <ArtifactDocIcon />
                        <span>
                          {formatWorktreeLabel(selectedCard.worktree)}
                        </span>
                      </button>
                    ) : null}
                    {selectedCard.artifacts.map((art) => (
                      <span
                        className="inline-flex items-center gap-1.5 rounded-[var(--r-sm)] bg-tray px-2 py-1 font-mono text-[11.5px] text-ink-secondary shadow-hairline"
                        key={art.id}
                      >
                        <ArtifactDocIcon />
                        <span className="max-w-[160px] truncate">
                          {art.label ?? art.uri.split("/").pop() ?? art.id}
                        </span>
                      </span>
                    ))}
                  </div>
                </div>
              ) : null}

              {activeError !== null ? (
                <div
                  className="rounded-[var(--r-sm)] bg-status-fail px-3 py-2 text-[12px] text-status-fail-fg"
                  data-testid="task-preview-error"
                  role="alert"
                >
                  <span className="break-all">{activeError}</span>
                </div>
              ) : null}
            </div>

            <div className="flex shrink-0 items-center gap-2 border-t border-hairline bg-tray px-4 py-3">
              {selectedCard.channel ? (
                <Button
                  className="flex-1"
                  data-testid="task-preview-open-thread"
                  onClick={() => {
                    const ch = selectedCard.channel
                    if (!ch) {
                      return
                    }
                    navigate(
                      ch.kind === "dm"
                        ? {
                            kind: "dm",
                            channelId: ch.id,
                            threadId: selectedCard.thread.id,
                          }
                        : {
                            kind: "channel",
                            channelId: ch.id,
                            threadId: selectedCard.thread.id,
                          },
                    )
                  }}
                  size="sm"
                  variant="ink"
                >
                  {t.openThread}
                </Button>
              ) : null}

              {selectedCard.diffTargetPath ? (
                <Button
                  data-testid="task-preview-open-diff"
                  onClick={() => openDiffForCard(selectedCard)}
                  size="sm"
                  variant="secondary"
                >
                  {t.diff}
                </Button>
              ) : null}

              {selectedCard.column === "running" ||
              selectedCard.runningTurn !== undefined ? (
                <Button
                  data-testid="task-preview-stop"
                  disabled={activeStopBusy}
                  loading={activeStopBusy}
                  onClick={() => void handleStopThread(selectedCard.thread.id)}
                  size="sm"
                  variant="destructive"
                >
                  {t.stop}
                </Button>
              ) : null}
            </div>
          </aside>
        ) : null}
      </div>
    </div>
  )
}
