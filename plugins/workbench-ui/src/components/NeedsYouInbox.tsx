import type {
  AgentAvatar as AgentAvatarModel,
  DecisionGate,
  NormalizedGateOption,
} from "@heph/protocol"
import { normalizeGateOption } from "@heph/protocol"
import { useCallback, useEffect, useMemo, useRef, useState } from "react"
import { useApp } from "../app-context.js"
import { useStore } from "../hooks.js"
import { formatRelativeTime } from "../lib/format.js"
import { isImeCompositionKey } from "../lib/ime.js"
import { upsertEntity } from "../lib/project-helpers.js"
import { AgentAvatar } from "../primitives/AgentAvatar.js"
import { Button } from "../primitives/Button.js"
import { SegmentedControl } from "../primitives/SegmentedControl.js"
import { StatusBadge, type StatusKind } from "../primitives/StatusBadge.js"
import { createStore } from "../stores.js"
import { SheetHeader } from "./SheetHeader.js"

type InboxTab = "open" | "resolved"
type ContextTab = "context" | "artifacts"

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
}

function firstNonEmptyString(...values: unknown[]): string | undefined {
  for (const value of values) {
    if (typeof value === "string" && value.trim().length > 0) {
      return value
    }
  }
  return undefined
}

function extractPermissionDetails(gate: DecisionGate): {
  command?: string
  path?: string
  description?: string
  extraFields: { key: string; value: string }[]
} {
  const payload = isRecord(gate.payload) ? gate.payload : undefined
  const request =
    payload && isRecord(payload.request) ? payload.request : undefined
  const raw = request && isRecord(request.raw) ? request.raw : undefined
  const toolCall = raw && isRecord(raw.toolCall) ? raw.toolCall : undefined
  const rawInput =
    toolCall && isRecord(toolCall.rawInput) ? toolCall.rawInput : undefined
  const locations =
    toolCall && Array.isArray(toolCall.locations) ? toolCall.locations : []
  const firstLocation = locations.find(isRecord)

  const command = firstNonEmptyString(
    payload?.command,
    payload?.cmd,
    rawInput?.command,
    rawInput?.cmd,
  )
  const path = firstNonEmptyString(
    payload?.path,
    payload?.filePath,
    payload?.file_path,
    payload?.cwd,
    firstLocation?.path,
    rawInput?.path,
    rawInput?.filePath,
    rawInput?.file_path,
    rawInput?.cwd,
  )
  const description = firstNonEmptyString(payload?.description, payload?.reason)

  const omittedKeys = new Set([
    "command",
    "cmd",
    "path",
    "filePath",
    "file_path",
    "cwd",
    "description",
    "reason",
    "request",
  ])
  const extraFields = payload
    ? Object.entries(payload)
        .filter(
          ([key, value]) =>
            !omittedKeys.has(key) &&
            (typeof value === "string" || typeof value === "number"),
        )
        .map(([key, value]) => ({ key, value: String(value) }))
    : []

  return { command, path, description, extraFields }
}

function extractQuestionDetails(gate: DecisionGate): {
  question?: string
  context?: string
  options: NormalizedGateOption[]
} {
  const payload = isRecord(gate.payload) ? gate.payload : undefined
  const question = firstNonEmptyString(payload?.question)
  const context =
    typeof payload?.context === "string"
      ? payload.context.trim() || undefined
      : payload?.context !== undefined
        ? JSON.stringify(payload.context, null, 2)
        : undefined
  const rawOptions = Array.isArray(payload?.options) ? payload.options : []
  const options = rawOptions
    .map((raw) => normalizeGateOption(raw))
    .filter((opt): opt is NormalizedGateOption => opt !== undefined)

  return { question, context, options }
}

function isEditableEventTarget(target: EventTarget | null): boolean {
  if (!target || typeof target !== "object") {
    return false
  }
  const el = target as Partial<HTMLElement>
  const tag = typeof el.tagName === "string" ? el.tagName.toUpperCase() : ""
  if (tag === "INPUT" || tag === "TEXTAREA" || tag === "SELECT") {
    return true
  }
  if (el.isContentEditable === true) {
    return true
  }
  if (typeof el.getAttribute === "function") {
    const contentEditable = el.getAttribute("contenteditable")
    if (contentEditable === "" || contentEditable === "true") {
      return true
    }
  }
  if (typeof el.closest === "function") {
    return Boolean(el.closest("[contenteditable=''], [contenteditable='true']"))
  }
  return false
}

function isInteractiveButtonTarget(target: EventTarget | null): boolean {
  if (!target || typeof target !== "object") {
    return false
  }
  const el = target as Partial<HTMLElement>
  const tag = typeof el.tagName === "string" ? el.tagName.toUpperCase() : ""
  return tag === "BUTTON" || tag === "A"
}

function GateCategoryIcon({ kind }: { kind: DecisionGate["kind"] }) {
  if (kind === "permission") {
    return (
      <span
        aria-hidden
        className="mt-0.5 inline-flex h-6 w-6 shrink-0 items-center justify-center rounded-[6px] bg-status-warn text-status-warn-fg"
        data-gate-kind={kind}
      >
        <svg
          aria-hidden
          fill="none"
          height="13"
          stroke="currentColor"
          strokeWidth="1.5"
          viewBox="0 0 16 16"
          width="13"
        >
          <path
            d="M8 2.2L13 4.2V7.8C13 10.9 10.9 13.1 8 14C5.1 13.1 3 10.9 3 7.8V4.2L8 2.2Z"
            strokeLinejoin="round"
          />
          <path d="M8 5.8V8.4M8 10.6H8.01" strokeLinecap="round" />
        </svg>
      </span>
    )
  }
  return (
    <span
      aria-hidden
      className="mt-0.5 inline-flex h-6 w-6 shrink-0 items-center justify-center rounded-[6px] bg-accent-soft text-accent-text"
      data-gate-kind={kind}
    >
      <svg
        aria-hidden
        fill="none"
        height="13"
        stroke="currentColor"
        strokeWidth="1.5"
        viewBox="0 0 16 16"
        width="13"
      >
        <path
          d="M3 4.2A1.7 1.7 0 0 1 4.7 2.5h6.6A1.7 1.7 0 0 1 13 4.2v5.1a1.7 1.7 0 0 1-1.7 1.7H7.2l-2.8 2.3V11H4.7A1.7 1.7 0 0 1 3 9.3V4.2Z"
          strokeLinejoin="round"
        />
      </svg>
    </span>
  )
}

function SearchIcon() {
  return (
    <svg
      aria-hidden
      className="pointer-events-none h-3.5 w-3.5 shrink-0 text-ink-muted"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.5"
      viewBox="0 0 16 16"
    >
      <circle cx="7.2" cy="7.2" r="4.6" />
      <path d="M10.8 10.8L13.6 13.6" strokeLinecap="round" />
    </svg>
  )
}

/**
 * Full-screen `Needs you` decision center (`Agent / Inbox` + `Agent / Decisions`):
 * 3-column `280px | 1fr | 280px` layout (collapsing to a single
 * calm empty state when no gates match), with minimal tabs, Morandi category
 * icons, numbered option cards, monospace permission preview, IME-guarded note
 * input, client-side `Later` rotation, and tabbed Context / Artifacts tray.
 */
export function NeedsYouInbox({ onClose }: { onClose: () => void }) {
  const {
    client,
    stores,
    shellLayout,
    t,
    locale,
    navigate,
    setInspector,
    toast,
  } = useApp()
  const fallbackCollapsed = useMemo(() => createStore(false), [])
  const sidebarCollapsed = useStore(
    shellLayout?.sidebarCollapsed ?? fallbackCollapsed,
  )
  const gates = useStore(stores.gate)
  const workspaces = useStore(stores.workspace)
  const agents = useStore(stores.agent)
  const channels = useStore(stores.channel)
  const threads = useStore(stores.thread)
  const turns = useStore(stores.turn)
  const worktrees = useStore(stores.worktree)
  const artifacts = useStore(stores.artifact)

  const [tab, setTab] = useState<InboxTab>("open")
  const [rightTab, setRightTab] = useState<ContextTab>("context")
  const [searchQuery, setSearchQuery] = useState("")
  const [focusId, setFocusId] = useState<string | null>(null)
  const [deferredIds, setDeferredIds] = useState<string[]>([])
  const [selectedOptionIndex, setSelectedOptionIndex] = useState<number | null>(
    null,
  )
  const [note, setNote] = useState("")
  const [resolvingGateId, setResolvingGateId] = useState<string | null>(null)
  const [resolveError, setResolveError] = useState<string | null>(null)

  const pendingGates = useMemo(() => {
    const rawPending = gates.filter((gate) => gate.status === "pending")
    if (deferredIds.length === 0) {
      return rawPending
    }
    const deferredSet = new Set(deferredIds)
    const byId = new Map(rawPending.map((gate) => [gate.id, gate]))
    const active = rawPending.filter((gate) => !deferredSet.has(gate.id))
    const deferred = deferredIds
      .map((id) => byId.get(id))
      .filter((gate): gate is DecisionGate => gate !== undefined)
    return [...active, ...deferred]
  }, [deferredIds, gates])

  const resolvedGates = useMemo(
    () =>
      gates
        .filter((gate) => gate.status !== "pending")
        .sort((a, b) =>
          (b.resolvedAt ?? b.createdAt).localeCompare(
            a.resolvedAt ?? a.createdAt,
          ),
        ),
    [gates],
  )

  const getGateMeta = useCallback(
    (gate: DecisionGate) => {
      const workspace = workspaces.find((ws) => ws.id === gate.workspaceId)
      const thread = threads.find((th) => th.id === gate.threadId)
      const channel = thread
        ? channels.find((ch) => ch.id === thread.channelId)
        : undefined
      const turn = gate.turnId
        ? turns.find((tn) => tn.id === gate.turnId)
        : undefined
      const agent =
        (turn
          ? agents.find((ag) => ag.id === turn.agentProfileId)
          : undefined) ??
        (channel
          ? agents.find((ag) => ag.id === channel.leadAgentId)
          : undefined) ??
        agents.find((ag) => ag.workspaceId === gate.workspaceId)

      const agentInfo: {
        name: string
        providerId: string
        avatar?: AgentAvatarModel
      } = {
        name: agent?.name ?? channel?.name ?? "Agent",
        providerId: agent?.providerId ?? "claude-code",
        avatar: agent?.avatar,
      }

      const worktree = thread?.worktreeId
        ? worktrees.find((wt) => wt.id === thread.worktreeId)
        : undefined

      return { workspace, thread, channel, turn, agent: agentInfo, worktree }
    },
    [agents, channels, threads, turns, workspaces, worktrees],
  )

  const tabGates = tab === "open" ? pendingGates : resolvedGates

  const filteredGates = useMemo(() => {
    const q = searchQuery.trim().toLowerCase()
    if (!q) {
      return tabGates
    }
    return tabGates.filter((gate) => {
      const meta = getGateMeta(gate)
      const perm = extractPermissionDetails(gate)
      const ques = extractQuestionDetails(gate)
      const haystack = [
        gate.title,
        gate.kind,
        meta.workspace?.name,
        meta.agent.name,
        meta.thread?.title,
        perm.command,
        perm.path,
        ques.question,
      ]
        .filter((part): part is string => typeof part === "string")
        .join(" ")
        .toLowerCase()
      return haystack.includes(q)
    })
  }, [getGateMeta, searchQuery, tabGates])

  const focused: DecisionGate | null =
    filteredGates.find((gate) => gate.id === focusId) ??
    filteredGates[0] ??
    null
  const focusedIndex = focused
    ? filteredGates.findIndex((gate) => gate.id === focused.id)
    : -1
  const focusedIdRef = useRef<string | null>(null)
  focusedIdRef.current = focused?.id ?? null

  // Clear local draft input, option selection & errors when switching gates.
  // biome-ignore lint/correctness/useExhaustiveDependencies: intentional reset when focused gate changes
  useEffect(() => {
    setSelectedOptionIndex(null)
    setNote("")
    setResolveError(null)
  }, [focused?.id])

  const focusedQuestion = useMemo(
    () =>
      focused?.kind === "question" ? extractQuestionDetails(focused) : null,
    [focused],
  )
  const focusedPermission = useMemo(
    () =>
      focused?.kind === "permission" ? extractPermissionDetails(focused) : null,
    [focused],
  )

  const canSubmitQuestion =
    focused?.kind === "question" &&
    (selectedOptionIndex !== null || note.trim().length > 0)

  const advanceAfterResolve = useCallback(
    (gateId: string) => {
      const idx = filteredGates.findIndex((g) => g.id === gateId)
      const nextId =
        idx >= 0
          ? (filteredGates[idx + 1]?.id ?? filteredGates[idx - 1]?.id ?? null)
          : null
      setFocusId(nextId)
      setSelectedOptionIndex(null)
      setNote("")
    },
    [filteredGates],
  )

  const resolving = resolvingGateId !== null

  const submitResolution = useCallback(
    async (gate: DecisionGate, resolution: Record<string, unknown>) => {
      if (resolvingGateId !== null) {
        return
      }
      setResolvingGateId(gate.id)
      setResolveError(null)
      try {
        const resolved = await client.call<DecisionGate>("gate.resolve", {
          gateId: gate.id,
          resolution,
        })
        if (
          resolved &&
          typeof resolved === "object" &&
          "id" in resolved &&
          "status" in resolved
        ) {
          stores.gate.set((prev) => upsertEntity(prev, resolved))
        }
        if (focusedIdRef.current === gate.id) {
          advanceAfterResolve(gate.id)
        }
      } catch (cause: unknown) {
        const message = cause instanceof Error ? cause.message : String(cause)
        if (focusedIdRef.current === gate.id) {
          setResolveError(message || t.failed)
        }
      } finally {
        setResolvingGateId((prev) => (prev === gate.id ? null : prev))
      }
    },
    [advanceAfterResolve, client, resolvingGateId, stores.gate, t.failed],
  )

  const resolvePermission = useCallback(
    (gate: DecisionGate, outcome: "approved" | "rejected") => {
      const trimmedNote = note.trim()
      const resolution =
        trimmedNote.length > 0 ? { outcome, note: trimmedNote } : { outcome }
      return submitResolution(gate, resolution)
    },
    [note, submitResolution],
  )

  const resolveQuestion = useCallback(
    (gate: DecisionGate) => {
      const options = focusedQuestion?.options ?? []
      const trimmedNote = note.trim()
      const resolution: Record<string, unknown> = { outcome: "answered" }
      if (selectedOptionIndex !== null && options[selectedOptionIndex]) {
        resolution.optionIndex = selectedOptionIndex
        resolution.value = options[selectedOptionIndex].value
      } else if (trimmedNote.length > 0) {
        resolution.value = trimmedNote
      } else {
        return Promise.resolve()
      }
      if (trimmedNote.length > 0) {
        resolution.note = trimmedNote
      }
      return submitResolution(gate, resolution)
    },
    [focusedQuestion, note, selectedOptionIndex, submitResolution],
  )

  const handleLater = useCallback(
    (gateId: string) => {
      if (filteredGates.length > 1) {
        const idx = filteredGates.findIndex((g) => g.id === gateId)
        const nextId =
          idx >= 0
            ? (filteredGates[(idx + 1) % filteredGates.length]?.id ?? null)
            : null
        setFocusId(nextId)
      }
      setDeferredIds((prev) => [...prev.filter((id) => id !== gateId), gateId])
    },
    [filteredGates],
  )

  useEffect(() => {
    function onKey(event: KeyboardEvent) {
      if (isImeCompositionKey(event)) {
        return
      }
      if (
        isEditableEventTarget(event.target) ||
        isEditableEventTarget(document.activeElement)
      ) {
        return
      }
      if (event.key === "Escape") {
        event.preventDefault()
        onClose()
        return
      }
      if (filteredGates.length === 0) {
        return
      }
      if (event.key === "ArrowDown") {
        event.preventDefault()
        const nextIndex = Math.min(focusedIndex + 1, filteredGates.length - 1)
        setFocusId(filteredGates[nextIndex]?.id ?? null)
        return
      }
      if (event.key === "ArrowUp") {
        event.preventDefault()
        const prevIndex = Math.max(focusedIndex - 1, 0)
        setFocusId(filteredGates[prevIndex]?.id ?? null)
        return
      }
      if (!focused || tab !== "open" || focused.status !== "pending") {
        return
      }
      if (
        !event.metaKey &&
        !event.ctrlKey &&
        !event.altKey &&
        /^[1-9]$/.test(event.key) &&
        focused.kind === "question"
      ) {
        const optionIdx = Number(event.key) - 1
        const optionCount = focusedQuestion?.options.length ?? 0
        if (optionIdx < optionCount) {
          event.preventDefault()
          setSelectedOptionIndex(optionIdx)
        }
        return
      }
      if (
        event.key === "Enter" &&
        !event.metaKey &&
        !event.ctrlKey &&
        !event.altKey &&
        !event.shiftKey &&
        !isInteractiveButtonTarget(event.target) &&
        !resolving
      ) {
        if (focused.kind === "permission") {
          event.preventDefault()
          void resolvePermission(focused, "approved")
          return
        }
        if (focused.kind === "question" && canSubmitQuestion) {
          event.preventDefault()
          void resolveQuestion(focused)
        }
      }
    }
    window.addEventListener("keydown", onKey)
    return () => {
      window.removeEventListener("keydown", onKey)
    }
  }, [
    canSubmitQuestion,
    filteredGates,
    focused,
    focusedIndex,
    focusedQuestion,
    onClose,
    resolvePermission,
    resolveQuestion,
    resolving,
    tab,
  ])

  const focusedMeta = focused ? getGateMeta(focused) : null
  const diffTargetPath = focusedMeta
    ? (focusedMeta.worktree?.path ??
      focusedMeta.thread?.originCwd ??
      focusedMeta.thread?.repoPath ??
      focusedMeta.workspace?.rootPath)
    : undefined

  const focusedArtifacts = useMemo(() => {
    if (!focused) {
      return []
    }
    const matching = artifacts.filter(
      (art) => art.threadId === focused.threadId,
    )
    if (!focused.turnId) {
      return matching
    }
    return [...matching].sort((a, b) => {
      const aMatch = a.turnId === focused.turnId ? 0 : 1
      const bMatch = b.turnId === focused.turnId ? 0 : 1
      return aMatch - bMatch
    })
  }, [artifacts, focused])

  const statusPresentation = (
    gate: DecisionGate,
  ): { kind: StatusKind; label: string } => {
    if (gate.status === "pending") {
      return { kind: "needs-you", label: t.waitingGate }
    }
    if (gate.status === "cancelled") {
      return { kind: "idle", label: t.cancelled }
    }
    const outcome = isRecord(gate.resolution)
      ? gate.resolution.outcome
      : undefined
    if (outcome === "rejected") {
      return { kind: "failed", label: t.rejected }
    }
    if (outcome === "approved") {
      return { kind: "done", label: t.approved }
    }
    if (outcome === "answered") {
      return { kind: "done", label: t.answered }
    }
    return { kind: "done", label: t.resolved }
  }

  const emptyMessage = searchQuery.trim()
    ? t.noMatchingGates
    : tab === "open"
      ? t.noPendingGates
      : t.noResolvedGates

  const openDiffInspector = useCallback(() => {
    if (!focused || !diffTargetPath) {
      return
    }
    setInspector({
      kind: "diff",
      worktreePath: diffTargetPath,
      title: focusedMeta?.worktree
        ? `wt/${focusedMeta.worktree.path.split("/").pop() ?? focusedMeta.worktree.id}`
        : (focusedMeta?.workspace?.name ?? t.diff),
      threadId: focusedMeta?.thread?.id,
      workspaceId: focused.workspaceId,
      channelId: focusedMeta?.channel?.id,
    })
  }, [diffTargetPath, focused, focusedMeta, setInspector, t.diff])

  const handleArtifactClick = useCallback(
    (artifact: { kind: string; uri: string; label: string }) => {
      if (
        (artifact.kind === "patch" || artifact.kind === "diff") &&
        diffTargetPath
      ) {
        openDiffInspector()
        return
      }
      if (typeof navigator !== "undefined" && navigator.clipboard?.writeText) {
        void navigator.clipboard.writeText(artifact.uri)
      }
      toast.show({
        title: t.copiedToClipboard,
        description: artifact.label,
        tone: "done",
      })
    },
    [diffTargetPath, openDiffInspector, t.copiedToClipboard, toast],
  )

  const tabOptions = [
    { value: "open" as const, label: t.open },
    { value: "resolved" as const, label: t.resolved },
  ]

  const renderArtifactChips = () => {
    if (focusedArtifacts.length === 0) {
      return <span className="text-ink-muted">—</span>
    }
    return (
      <div className="flex flex-wrap gap-1.5">
        {focusedArtifacts.map((artifact) => (
          <button
            className="inline-flex max-w-full cursor-pointer items-center gap-1.5 rounded-[var(--r-sm)] bg-surface px-2 py-1 text-left shadow-hairline transition-colors hover:bg-hover"
            data-testid={`needs-you-artifact-${artifact.id}`}
            key={artifact.id}
            onClick={() => handleArtifactClick(artifact)}
            title={artifact.uri}
            type="button"
          >
            <svg
              aria-hidden
              className="h-3 w-3 shrink-0 text-ink-muted"
              fill="none"
              stroke="currentColor"
              strokeWidth="1.5"
              viewBox="0 0 16 16"
            >
              <path d="M4 2.5h5l3 3v8H4v-11Z" strokeLinejoin="round" />
            </svg>
            <span className="truncate font-mono text-[11px] text-ink-primary">
              {artifact.label}
            </span>
          </button>
        ))}
      </div>
    )
  }

  // Calm single-pane empty state: compact SheetHeader strip + centered empty message.
  if (filteredGates.length === 0 || !focused) {
    return (
      <div
        className="flex min-h-0 flex-1 flex-col bg-surface"
        data-testid="needs-you-inbox"
      >
        <SheetHeader
          actions={
            <div className="flex items-center gap-2">
              <div className="flex h-7 w-[200px] items-center gap-1.5 rounded-[var(--r-sm)] bg-canvas px-2 shadow-hairline focus-within:shadow-[0_0_0_1px_var(--accent-bg)]">
                <SearchIcon />
                <input
                  aria-label={t.search}
                  className="min-w-0 flex-1 bg-transparent text-[12px] text-ink-primary outline-none placeholder:text-ink-placeholder"
                  data-bare-input=""
                  data-testid="needs-you-search"
                  onChange={(event) => setSearchQuery(event.target.value)}
                  onKeyDown={(event) => {
                    if (isImeCompositionKey(event) && event.key === "Enter") {
                      event.preventDefault()
                    }
                  }}
                  placeholder={t.search}
                  type="text"
                  value={searchQuery}
                />
              </div>
              <Button
                aria-label={t.close}
                onClick={onClose}
                size="icon-sm"
                variant="ghost"
              >
                ×
              </Button>
            </div>
          }
          left={
            <div className="flex items-center gap-4">
              <div className="flex items-baseline gap-1.5">
                <span className="text-[14px] font-semibold tracking-[-0.015em] text-ink-primary">
                  {t.needsYou}
                </span>
                {pendingGates.length > 0 ? (
                  <span className="text-[12.5px] font-normal tabular-nums text-ink-muted">
                    {pendingGates.length}
                  </span>
                ) : null}
              </div>
              <SegmentedControl
                ariaLabel={t.needsYou}
                onChange={(next) => {
                  setTab(next)
                  setFocusId(null)
                }}
                options={tabOptions}
                value={tab}
                variant="minimal"
              />
            </div>
          }
        />

        <div
          className="flex flex-1 flex-col items-center justify-center gap-2.5 px-6 text-[13px] text-ink-muted"
          data-testid="needs-you-empty"
        >
          <span className="inline-flex h-10 w-10 items-center justify-center rounded-[10px] bg-subtle text-ink-muted">
            <svg
              aria-hidden
              fill="none"
              height="20"
              stroke="currentColor"
              strokeWidth="1.4"
              viewBox="0 0 24 24"
              width="20"
            >
              <rect height="14" rx="2.5" width="18" x="3" y="5" />
              <path d="M3 13h5l1.5 2.5h5L16 13h5" strokeLinecap="round" />
            </svg>
          </span>
          <span>{emptyMessage}</span>
        </div>
      </div>
    )
  }

  const recommendedLabel = locale === "zh-CN" ? "推荐" : "Recommended"

  return (
    <div
      className="grid min-h-0 flex-1 grid-cols-[280px_1fr_280px] bg-surface"
      data-testid="needs-you-inbox"
    >
      {/* Left queue rail */}
      <div className="flex min-h-0 flex-col border-r border-hairline">
        <div className="flex h-[46px] shrink-0 items-center justify-between gap-2 px-3.5">
          <div className="flex items-center gap-2">
            {sidebarCollapsed ? (
              <button
                aria-label={t.sidebarExpand}
                className="inline-flex h-6 w-6 shrink-0 cursor-pointer items-center justify-center rounded-[var(--r-sm)] text-ink-secondary transition-colors hover:bg-hover hover:text-ink-primary"
                data-testid="sidebar-toggle"
                onClick={() => shellLayout?.toggleSidebar()}
                title={t.sidebarExpand}
                type="button"
              >
                <svg
                  aria-hidden
                  fill="none"
                  height="15"
                  stroke="currentColor"
                  strokeWidth="1.4"
                  viewBox="0 0 16 16"
                  width="15"
                >
                  <rect height="11" rx="2" width="12" x="2" y="2.5" />
                  <path d="M6 2.5v11" />
                </svg>
              </button>
            ) : null}
            <div className="flex items-baseline gap-1.5">
              <span className="text-[14px] font-semibold tracking-[-0.015em] text-ink-primary">
                {t.needsYou}
              </span>
              {pendingGates.length > 0 ? (
                <span className="text-[12.5px] font-normal tabular-nums text-ink-muted">
                  {pendingGates.length}
                </span>
              ) : null}
            </div>
          </div>
          <SegmentedControl
            ariaLabel={t.needsYou}
            onChange={(next) => {
              setTab(next)
              setFocusId(null)
            }}
            options={tabOptions}
            value={tab}
            variant="minimal"
          />
        </div>

        <div className="px-3 pb-2.5">
          <div className="flex h-7 items-center gap-1.5 rounded-[var(--r-sm)] bg-canvas px-2 shadow-hairline focus-within:shadow-[0_0_0_1px_var(--accent-bg)]">
            <SearchIcon />
            <input
              aria-label={t.search}
              className="min-w-0 flex-1 bg-transparent text-[12px] text-ink-primary outline-none placeholder:text-ink-placeholder"
              data-bare-input=""
              data-testid="needs-you-search"
              onChange={(event) => setSearchQuery(event.target.value)}
              onKeyDown={(event) => {
                if (isImeCompositionKey(event) && event.key === "Enter") {
                  event.preventDefault()
                }
              }}
              placeholder={t.search}
              type="text"
              value={searchQuery}
            />
          </div>
        </div>

        <div className="flex min-h-0 flex-1 flex-col gap-0.5 overflow-y-auto px-2 pb-3">
          {filteredGates.map((gate) => {
            const meta = getGateMeta(gate)
            const active = focused.id === gate.id
            const age = formatRelativeTime(
              tab === "resolved"
                ? (gate.resolvedAt ?? gate.createdAt)
                : gate.createdAt,
              locale,
            )
            return (
              <button
                className={`flex cursor-pointer items-start gap-2.5 rounded-[9px] px-2.5 py-2.5 text-left transition-colors ${
                  active
                    ? "bg-subtle shadow-[inset_0_0_0_0.5px_var(--border-hairline)]"
                    : "hover:bg-hover"
                }`}
                data-testid={`needs-you-item-${gate.id}`}
                key={gate.id}
                onClick={() => setFocusId(gate.id)}
                type="button"
              >
                <GateCategoryIcon kind={gate.kind} />
                <div className="min-w-0 flex-1">
                  <div className="flex items-center justify-between gap-2">
                    <span className="truncate text-[13px] font-medium leading-snug text-ink-primary">
                      {gate.title}
                    </span>
                    {gate.status === "pending" ? (
                      <span
                        aria-hidden
                        className="h-1.5 w-1.5 shrink-0 rounded-full"
                        style={{ background: "var(--accent-bg)" }}
                      />
                    ) : null}
                  </div>
                  <div className="mt-0.5 flex items-center gap-1.5 text-[11.5px] text-ink-muted">
                    <span className="truncate">{meta.agent.name}</span>
                    {age ? (
                      <>
                        <span>·</span>
                        <span className="shrink-0 tabular-nums">{age}</span>
                      </>
                    ) : null}
                  </div>
                </div>
              </button>
            )
          })}
        </div>
      </div>

      {/* Center decision detail & pinned action bar */}
      <div className="flex min-h-0 flex-col bg-surface">
        <div className="flex h-[46px] shrink-0 items-center justify-between gap-3 border-b border-hairline px-7">
          <div className="flex min-w-0 items-center gap-2 text-[12px] text-ink-muted">
            <AgentAvatar
              avatar={focusedMeta?.agent.avatar}
              name={focusedMeta?.agent.name ?? "Agent"}
              providerId={focusedMeta?.agent.providerId ?? "claude-code"}
              size="sm"
            />
            <span className="truncate font-medium text-ink-primary">
              {focusedMeta?.agent.name}
            </span>
            <span>·</span>
            <span className="shrink-0 tabular-nums">
              {formatRelativeTime(
                tab === "resolved"
                  ? (focused.resolvedAt ?? focused.createdAt)
                  : focused.createdAt,
                locale,
              )}
            </span>
            {focusedMeta?.workspace?.name ? (
              <>
                <span>·</span>
                <span className="truncate">{focusedMeta.workspace.name}</span>
              </>
            ) : null}
          </div>

          <div
            className="flex shrink-0 items-center gap-1"
            data-testid="needs-you-pager"
          >
            <span className="px-1 text-[12px] tabular-nums text-ink-muted">
              {focusedIndex + 1} / {filteredGates.length}
            </span>
            <Button
              aria-label={t.prevGate}
              data-testid="needs-you-prev"
              disabled={focusedIndex <= 0}
              onClick={() => {
                const prev = filteredGates[focusedIndex - 1]
                if (prev) {
                  setFocusId(prev.id)
                }
              }}
              size="icon-sm"
              variant="ghost"
            >
              ↑
            </Button>
            <Button
              aria-label={t.nextGate}
              data-testid="needs-you-next"
              disabled={focusedIndex >= filteredGates.length - 1}
              onClick={() => {
                const next = filteredGates[focusedIndex + 1]
                if (next) {
                  setFocusId(next.id)
                }
              }}
              size="icon-sm"
              variant="ghost"
            >
              ↓
            </Button>
            <Button
              aria-label={t.close}
              className="ml-1"
              onClick={onClose}
              size="icon-sm"
              variant="ghost"
            >
              ×
            </Button>
          </div>
        </div>

        <div className="min-h-0 flex-1 overflow-y-auto px-9 py-7">
          <div className="mx-auto flex w-full max-w-[640px] flex-col gap-5">
            <h2 className="text-[18px] font-semibold leading-snug tracking-[-0.02em] text-ink-primary">
              {focused.title}
            </h2>

            {focused.kind === "permission" && focusedPermission ? (
              <div className="flex flex-col gap-3">
                {focusedPermission.description ? (
                  <p className="text-[13.5px] leading-relaxed text-ink-secondary">
                    {focusedPermission.description}
                  </p>
                ) : null}
                {focusedPermission.command ? (
                  <div
                    className="rounded-[10px] bg-tray p-3.5 shadow-hairline"
                    data-testid="needs-you-command"
                  >
                    <div className="mb-1 text-[11px] font-medium uppercase tracking-[0.04em] text-ink-muted">
                      {t.commandLabel}
                    </div>
                    <code className="block break-all font-mono text-[12.5px] leading-5 text-ink-primary">
                      {focusedPermission.command}
                    </code>
                  </div>
                ) : null}
                {focusedPermission.path ? (
                  <div
                    className="rounded-[10px] bg-tray p-3.5 shadow-hairline"
                    data-testid="needs-you-path"
                  >
                    <div className="mb-1 text-[11px] font-medium uppercase tracking-[0.04em] text-ink-muted">
                      {t.pathLabel}
                    </div>
                    <code className="block break-all font-mono text-[12.5px] leading-5 text-ink-primary">
                      {focusedPermission.path}
                    </code>
                  </div>
                ) : null}
                {focusedPermission.extraFields.length > 0 ? (
                  <div className="rounded-[10px] bg-surface p-3.5 shadow-hairline">
                    {focusedPermission.extraFields.map((field) => (
                      <div
                        className="grid grid-cols-[96px_1fr] gap-2 py-0.5 text-[12px] leading-5"
                        key={field.key}
                      >
                        <span className="text-ink-muted">{field.key}</span>
                        <span className="break-all font-mono text-ink-primary">
                          {field.value}
                        </span>
                      </div>
                    ))}
                  </div>
                ) : null}
                {diffTargetPath ? (
                  <div className="flex items-center">
                    <Button
                      data-testid="needs-you-open-diff"
                      onClick={openDiffInspector}
                      size="sm"
                      variant="secondary"
                    >
                      {t.openDiff}
                    </Button>
                  </div>
                ) : null}
              </div>
            ) : null}

            {focused.kind === "question" && focusedQuestion ? (
              <div className="flex flex-col gap-3.5">
                {focusedQuestion.question ? (
                  <p className="text-[13.5px] leading-relaxed text-ink-secondary">
                    {focusedQuestion.question}
                  </p>
                ) : null}
                {focusedQuestion.context ? (
                  <pre className="overflow-x-auto whitespace-pre-wrap rounded-[10px] bg-tray p-3 font-mono text-[12px] text-ink-secondary shadow-hairline">
                    {focusedQuestion.context}
                  </pre>
                ) : null}
                {focusedQuestion.options.length > 0 ? (
                  <div className="overflow-hidden rounded-[12px] bg-surface shadow-hairline">
                    {focusedQuestion.options.map((option, index) => {
                      const selected = selectedOptionIndex === index
                      const showRecommended =
                        index === 0 && focusedQuestion.options.length > 1
                      return (
                        <button
                          aria-pressed={selected}
                          className={`flex w-full cursor-pointer items-start gap-3 border-b border-hairline px-4 py-3 text-left transition-colors last:border-b-0 ${
                            selected ? "bg-subtle" : "hover:bg-hover"
                          }`}
                          data-testid={`needs-you-option-${index}`}
                          key={`${focused.id}:${option.value}:${option.label}`}
                          onClick={() => setSelectedOptionIndex(index)}
                          type="button"
                        >
                          <span
                            className={`mt-0.5 inline-flex h-5 w-5 shrink-0 items-center justify-center rounded-[5px] font-mono text-[11px] font-semibold transition-colors ${
                              selected
                                ? "bg-ink-primary text-surface"
                                : "bg-subtle text-ink-muted shadow-[inset_0_0_0_0.5px_var(--border-hairline)]"
                            }`}
                          >
                            {index + 1}
                          </span>
                          <span className="flex min-w-0 flex-1 flex-col gap-0.5">
                            <span className="flex items-center gap-2">
                              <span className="text-[13.5px] font-medium text-ink-primary">
                                {option.label}
                              </span>
                              {showRecommended ? (
                                <span className="inline-flex items-center rounded-[4px] bg-status-run px-1.5 py-0.5 text-[10.5px] font-medium leading-none text-status-run-fg">
                                  {recommendedLabel}
                                </span>
                              ) : null}
                            </span>
                            {option.description ? (
                              <span className="text-[12.5px] leading-snug text-ink-secondary">
                                {option.description}
                              </span>
                            ) : null}
                          </span>
                        </button>
                      )
                    })}
                  </div>
                ) : null}
              </div>
            ) : null}

            {focused.status !== "pending" ? (
              <div
                className="flex flex-col gap-2 rounded-[10px] bg-tray p-4 shadow-hairline"
                data-testid="needs-you-resolution"
              >
                <div className="flex items-center justify-between gap-2">
                  <span className="text-[11px] font-medium uppercase tracking-[0.04em] text-ink-muted">
                    {t.resolutionLabel}
                  </span>
                  <StatusBadge
                    kind={statusPresentation(focused).kind}
                    label={statusPresentation(focused).label}
                  />
                </div>
                {isRecord(focused.resolution) &&
                typeof focused.resolution.value === "string" ? (
                  <div className="font-mono text-[12.5px] text-ink-primary">
                    {focused.resolution.value}
                  </div>
                ) : null}
                {isRecord(focused.resolution) &&
                typeof focused.resolution.note === "string" ? (
                  <div className="text-[12.5px] text-ink-secondary">
                    {focused.resolution.note}
                  </div>
                ) : null}
              </div>
            ) : null}
          </div>
        </div>

        {focused.status === "pending" ? (
          <div className="shrink-0 border-t border-hairline bg-surface px-7 py-3.5">
            <div className="mx-auto flex w-full max-w-[640px] flex-col gap-2.5">
              {resolveError !== null ? (
                <div
                  className="flex items-center gap-2 rounded-[var(--r-sm)] bg-status-fail px-3 py-2 text-[12px] text-status-fail-fg"
                  data-testid="needs-you-error"
                  role="alert"
                >
                  <span className="break-all">{resolveError}</span>
                </div>
              ) : null}
              <div className="flex items-center gap-2">
                <input
                  aria-label={t.decisionNotePlaceholder}
                  className="h-9 min-w-0 flex-1 rounded-[var(--r-md)] bg-canvas px-3 text-[13px] text-ink-primary shadow-hairline outline-none placeholder:text-ink-placeholder focus:shadow-[0_0_0_1px_var(--accent-bg)]"
                  data-testid="needs-you-note-input"
                  onChange={(event) => setNote(event.target.value)}
                  onKeyDown={(event) => {
                    if (isImeCompositionKey(event) && event.key === "Enter") {
                      event.preventDefault()
                    }
                  }}
                  placeholder={
                    focused.kind === "question" &&
                    (focusedQuestion?.options.length ?? 0) === 0
                      ? t.customAnswerPlaceholder
                      : t.decisionNotePlaceholder
                  }
                  type="text"
                  value={note}
                />
                <Button
                  data-testid="needs-you-later"
                  disabled={resolving}
                  onClick={() => handleLater(focused.id)}
                  size="md"
                  variant="ghost"
                >
                  {t.later}
                </Button>
                {focused.kind === "permission" ? (
                  <>
                    <Button
                      data-testid="needs-you-deny"
                      disabled={resolving}
                      onClick={() =>
                        void resolvePermission(focused, "rejected")
                      }
                      size="md"
                      variant="destructive"
                    >
                      {t.deny}
                    </Button>
                    <Button
                      data-testid="needs-you-approve"
                      disabled={resolving}
                      onClick={() =>
                        void resolvePermission(focused, "approved")
                      }
                      size="md"
                      variant="ink"
                    >
                      {t.approve}
                    </Button>
                  </>
                ) : (
                  <Button
                    data-testid="needs-you-send"
                    disabled={!canSubmitQuestion || resolving}
                    onClick={() => void resolveQuestion(focused)}
                    size="md"
                    variant="ink"
                  >
                    {t.send}
                  </Button>
                )}
              </div>
            </div>
          </div>
        ) : null}
      </div>

      {/* Right tabbed context / artifacts tray */}
      <aside className="flex min-h-0 flex-col border-l border-hairline bg-tray text-[12px]">
        <div className="flex h-[46px] shrink-0 items-center border-b border-hairline px-4">
          <SegmentedControl
            ariaLabel={t.threadContext}
            onChange={setRightTab}
            options={[
              { value: "context", label: t.threadContext },
              {
                value: "artifacts",
                label: t.artifactsLabel,
                count:
                  focusedArtifacts.length > 0
                    ? focusedArtifacts.length
                    : undefined,
              },
            ]}
            value={rightTab}
            variant="minimal"
          />
        </div>

        <div className="flex min-h-0 flex-1 flex-col gap-4 overflow-y-auto p-4">
          {rightTab === "context" ? (
            <>
              <div className="grid grid-cols-[72px_1fr] items-start gap-x-2 gap-y-2.5">
                <span className="text-ink-muted">{t.statusLabel}</span>
                <div>
                  <StatusBadge
                    kind={statusPresentation(focused).kind}
                    label={statusPresentation(focused).label}
                  />
                </div>

                <span className="text-ink-muted">{t.projectLabel}</span>
                <span className="truncate font-medium text-ink-primary">
                  {focusedMeta?.workspace?.name ??
                    focused.workspaceId.slice(0, 8)}
                </span>

                <span className="text-ink-muted">{t.threadLabel}</span>
                {focusedMeta?.thread && focusedMeta.channel ? (
                  <button
                    className="cursor-pointer truncate text-left font-medium text-accent-text hover:underline"
                    data-testid="needs-you-jump-thread"
                    onClick={() => {
                      const ch = focusedMeta.channel
                      const th = focusedMeta.thread
                      if (!ch || !th) {
                        return
                      }
                      navigate(
                        ch.kind === "dm"
                          ? { kind: "dm", channelId: ch.id, threadId: th.id }
                          : {
                              kind: "channel",
                              channelId: ch.id,
                              threadId: th.id,
                            },
                      )
                    }}
                    type="button"
                  >
                    {focusedMeta.thread.title ??
                      focusedMeta.channel.name ??
                      focusedMeta.thread.id.slice(0, 8)}
                  </button>
                ) : (
                  <span className="font-mono text-ink-muted">
                    {focused.threadId.slice(0, 8)}
                  </span>
                )}

                <span className="text-ink-muted">{t.worktreeLabel}</span>
                {focusedMeta?.worktree ? (
                  <span className="inline-flex max-w-full items-center gap-1 rounded-[var(--r-sm)] bg-surface px-1.5 py-0.5 font-mono text-[11px] text-ink-secondary shadow-hairline">
                    <span className="truncate">
                      wt/
                      {focusedMeta.worktree.path.split("/").pop() ??
                        focusedMeta.worktree.id}
                    </span>
                  </span>
                ) : (focusedMeta?.thread?.originCwd ??
                  focusedMeta?.thread?.repoPath) ? (
                  <span className="break-all font-mono text-[11px] text-ink-muted">
                    {focusedMeta?.thread?.originCwd ??
                      focusedMeta?.thread?.repoPath}
                  </span>
                ) : (
                  <span className="text-ink-muted">—</span>
                )}
              </div>

              <div className="flex flex-col gap-2 border-t border-hairline pt-3.5">
                <div className="flex items-center justify-between text-[11.5px] font-medium text-ink-muted">
                  <span>{t.artifactsLabel}</span>
                  {focusedArtifacts.length > 0 ? (
                    <span className="tabular-nums">
                      {focusedArtifacts.length}
                    </span>
                  ) : null}
                </div>
                {renderArtifactChips()}
              </div>
            </>
          ) : (
            <div className="flex flex-col gap-2">
              {focusedArtifacts.length === 0 ? (
                <span className="text-ink-muted">—</span>
              ) : (
                focusedArtifacts.map((artifact) => (
                  <button
                    className="flex cursor-pointer flex-col gap-0.5 rounded-[8px] bg-surface px-2.5 py-2 text-left shadow-hairline transition-colors hover:bg-hover"
                    data-testid={`needs-you-artifact-${artifact.id}`}
                    key={artifact.id}
                    onClick={() => handleArtifactClick(artifact)}
                    title={artifact.uri}
                    type="button"
                  >
                    <div className="flex items-center justify-between gap-2">
                      <span className="truncate font-mono text-[11.5px] font-medium text-ink-primary">
                        {artifact.label}
                      </span>
                      <span className="shrink-0 rounded-[4px] bg-subtle px-1.5 py-0.5 text-[10px] text-ink-muted">
                        {artifact.kind}
                      </span>
                    </div>
                    <span className="truncate font-mono text-[10.5px] text-ink-muted">
                      {artifact.uri}
                    </span>
                  </button>
                ))
              )}
            </div>
          )}
        </div>
      </aside>
    </div>
  )
}
