import { useEffect, useRef, useState } from "react"
import { useApp } from "../app-context.js"
import type { InspectorTabSpec } from "../client-kernel.js"
import { useStore } from "../hooks.js"
import { latestThreadId } from "../lib/project-helpers.js"
import {
  DropdownMenu,
  type DropdownMenuItem,
} from "../primitives/DropdownMenu.js"
import type { InspectorState } from "../routes.js"
import { ActivityDrawer } from "./ActivityDrawer.js"
import { isDelegatedTaskActive } from "./DelegatedTaskRows.js"
import { DiffDrawer } from "./DiffDrawer.js"
import { ProjectTeamPanel } from "./ProjectTeamPanel.js"
import { SubagentDrawer } from "./SubagentDrawer.js"

export const INSPECTOR_WIDTH_STORAGE_KEY = "heph.inspectorWidth"
export const INSPECTOR_MIN_WIDTH = 320
export const INSPECTOR_MAX_WIDTH = 760
export const INSPECTOR_DEFAULT_WIDTH = 380

export function clampInspectorWidth(width: number): number {
  if (!Number.isFinite(width)) {
    return INSPECTOR_DEFAULT_WIDTH
  }
  return Math.min(
    INSPECTOR_MAX_WIDTH,
    Math.max(INSPECTOR_MIN_WIDTH, Math.round(width)),
  )
}

function readStoredWidth(): number {
  try {
    const raw = window.localStorage.getItem(INSPECTOR_WIDTH_STORAGE_KEY)
    if (raw === null) {
      return INSPECTOR_DEFAULT_WIDTH
    }
    const parsed = Number.parseFloat(raw)
    return Number.isFinite(parsed)
      ? clampInspectorWidth(parsed)
      : INSPECTOR_DEFAULT_WIDTH
  } catch {
    return INSPECTOR_DEFAULT_WIDTH
  }
}

function persistWidth(width: number): void {
  try {
    window.localStorage.setItem(
      INSPECTOR_WIDTH_STORAGE_KEY,
      String(clampInspectorWidth(width)),
    )
  } catch {
    // Ignore storage quota or private-mode restrictions.
  }
}

function PluginInspectorPane({ tab }: { tab: InspectorTabSpec }) {
  const containerRef = useRef<HTMLDivElement>(null)
  useEffect(() => {
    const container = containerRef.current
    if (!container) {
      return
    }
    return tab.mount(container) ?? undefined
  }, [tab])
  return (
    <div
      className="min-h-0 flex-1 overflow-auto"
      data-testid={`inspector-plugin-panel-${tab.id}`}
      ref={containerRef}
    />
  )
}

type BuiltInTab = "diff" | "activity" | "team" | "subagent"

function TabIcon({
  kind,
  className = "h-[15px] w-[15px] shrink-0",
}: {
  kind: BuiltInTab | "plugin"
  className?: string
}) {
  if (kind === "diff") {
    return (
      <svg
        aria-hidden="true"
        className={className}
        fill="none"
        stroke="currentColor"
        strokeLinecap="round"
        strokeLinejoin="round"
        strokeWidth="1.5"
        viewBox="0 0 16 16"
      >
        <path d="M5 3v10M11 3v10M3 6h4M9 10h4" />
      </svg>
    )
  }
  if (kind === "activity") {
    return (
      <svg
        aria-hidden="true"
        className={className}
        fill="none"
        stroke="currentColor"
        strokeLinecap="round"
        strokeLinejoin="round"
        strokeWidth="1.5"
        viewBox="0 0 16 16"
      >
        <path d="M2 8h2.5l2-4.5 3 9 2-4.5H14" />
      </svg>
    )
  }
  if (kind === "team") {
    return (
      <svg
        aria-hidden="true"
        className={className}
        fill="none"
        stroke="currentColor"
        strokeLinecap="round"
        strokeLinejoin="round"
        strokeWidth="1.5"
        viewBox="0 0 16 16"
      >
        <circle cx="6" cy="5.5" r="2.2" />
        <path d="M2.5 13c.4-2.1 1.7-3.2 3.5-3.2s3.1 1.1 3.5 3.2" />
        <circle cx="11.2" cy="6.2" r="1.7" />
        <path d="M10.5 10c1.4.2 2.4 1.2 2.8 3" />
      </svg>
    )
  }
  if (kind === "subagent") {
    return (
      <svg
        aria-hidden="true"
        className={className}
        fill="none"
        stroke="currentColor"
        strokeLinecap="round"
        strokeLinejoin="round"
        strokeWidth="1.5"
        viewBox="0 0 16 16"
      >
        <circle cx="4.5" cy="4.5" r="2" />
        <circle cx="11.5" cy="11.5" r="2" />
        <path d="M6.5 4.5h2a3 3 0 0 1 3 3v2" />
      </svg>
    )
  }
  return (
    <svg
      aria-hidden="true"
      className={className}
      fill="none"
      stroke="currentColor"
      strokeLinecap="round"
      strokeLinejoin="round"
      strokeWidth="1.5"
      viewBox="0 0 16 16"
    >
      <rect height="10" rx="2" width="10" x="3" y="3" />
      <path d="M6.5 3v10" />
    </svg>
  )
}

interface RailTabItem {
  value: string
  label: string
  iconKind: BuiltInTab | "plugin"
  hasRunningDot?: boolean
}

/**
 * Right-side resizable Inspector shell (`320px–760px`, persisted under
 * `localStorage["heph.inspectorWidth"]`) styled as Codeg's `AuxPanelTabRail`
 * (monochrome hairline × vertical icon rail): a spacious 46px active-panel header
 * with top-right chrome clearance, a full-height left content pane, and a
 * 42px right vertical icon rail with reselect-to-collapse behavior.
 */
export function ResizableInspector({
  inspector,
  onClose,
}: {
  inspector: NonNullable<InspectorState>
  onClose: () => void
}) {
  const { stores, ui, t, route, setInspector } = useApp()
  const workspaces = useStore(stores.workspace)
  const channels = useStore(stores.channel)
  const threads = useStore(stores.thread)
  const agents = useStore(stores.agent)
  const worktrees = useStore(stores.worktree)
  const delegatedTasks = useStore(stores.delegatedTask)

  const [width, setWidth] = useState<number>(() => readStoredWidth())
  const [dragging, setDragging] = useState(false)
  const [activePluginTabId, setActivePluginTabId] = useState<string | null>(
    null,
  )
  const lastSubagentRef = useRef<Extract<
    NonNullable<InspectorState>,
    { kind: "subagent" }
  > | null>(inspector.kind === "subagent" ? inspector : null)

  const widthRef = useRef(width)
  widthRef.current = width
  const dragCleanupRef = useRef<(() => void) | null>(null)

  useEffect(() => {
    return () => {
      dragCleanupRef.current?.()
    }
  }, [])

  // Track last subagent inspector state so Subagent -> Diff -> Subagent
  // preserves the exact task, and reset any active plugin tab when the
  // built-in inspector state changes.
  useEffect(() => {
    setActivePluginTabId(null)
    if (inspector.kind === "subagent") {
      lastSubagentRef.current = inspector
    }
  }, [inspector])

  const inspectorTabs = ui?.get("inspectorTab") ?? []
  const activePluginTab = activePluginTabId
    ? inspectorTabs.find((tab) => tab.id === activePluginTabId)
    : undefined

  // Resolve full context once so switching between tabs preserves state.
  const routeChannelId =
    route !== null && "channelId" in route ? route.channelId : undefined
  const routeThreadId =
    route?.kind === "channel"
      ? route.threadId
      : route?.kind === "dm"
        ? route.threadId
        : undefined
  const inspectorThreadId =
    inspector.kind === "subagent"
      ? inspector.parentThreadId
      : inspector.threadId
  const seedThread = inspectorThreadId
    ? threads.find((th) => th.id === inspectorThreadId)
    : routeThreadId
      ? threads.find((th) => th.id === routeThreadId)
      : undefined
  const channelId =
    inspector.channelId ?? seedThread?.channelId ?? routeChannelId
  const channel = channelId
    ? channels.find((ch) => ch.id === channelId)
    : undefined
  const workspaceId =
    inspector.workspaceId ??
    channel?.workspaceId ??
    seedThread?.workspaceId ??
    workspaces[0]?.id
  const workspace = workspaceId
    ? workspaces.find((ws) => ws.id === workspaceId)
    : undefined
  const threadId =
    inspectorThreadId ||
    seedThread?.id ||
    (channelId ? latestThreadId(threads, channelId) : "") ||
    undefined
  const resolvedThread = threadId
    ? threads.find((th) => th.id === threadId)
    : undefined
  const worktree = resolvedThread?.worktreeId
    ? worktrees.find((wt) => wt.id === resolvedThread.worktreeId)
    : undefined
  const worktreePath =
    (inspector.kind === "diff"
      ? inspector.worktreePath
      : inspector.kind === "terminal"
        ? (inspector.worktreePath ?? inspector.cwd)
        : inspector.kind === "subagent"
          ? undefined
          : inspector.worktreePath) ??
    worktree?.path ??
    resolvedThread?.repoPath ??
    workspace?.rootPath
  const rootParentThreadId =
    resolvedThread?.relationshipToParent === "subagent" &&
    resolvedThread.parentThreadId
      ? resolvedThread.parentThreadId
      : (threadId ?? "")
  const parentThreadId =
    inspector.kind === "subagent"
      ? inspector.parentThreadId
      : rootParentThreadId
  const parentDelegatedTasks = delegatedTasks
    .filter((task) => task.parentThreadId === parentThreadId)
    .sort((a, b) => a.createdAt.localeCompare(b.createdAt))
  const latestDelegatedTask = parentDelegatedTasks.at(-1)
  const targetSubagentTask =
    (resolvedThread?.relationshipToParent === "subagent"
      ? parentDelegatedTasks.find(
          (task) => task.childThreadId === resolvedThread.id,
        )
      : undefined) ?? latestDelegatedTask
  const subagentTask =
    inspector.kind === "subagent"
      ? delegatedTasks.find((task) => task.id === inspector.taskId)
      : undefined
  const subagentWorktree = subagentTask?.worktreeId
    ? worktrees.find((wt) => wt.id === subagentTask.worktreeId)
    : undefined
  const subagentWorktreePath =
    inspector.kind === "subagent"
      ? (inspector.worktreePath ?? subagentWorktree?.path)
      : undefined
  const leadAgent = channel
    ? agents.find((a) => a.id === channel.leadAgentId)
    : undefined
  const title =
    ("title" in inspector && inspector.title) ||
    resolvedThread?.title ||
    (channel?.kind === "dm"
      ? leadAgent?.name
      : channel
        ? `#${channel.name}`
        : undefined) ||
    workspace?.name ||
    t.appName

  function selectTab(next: string) {
    if (next.startsWith("plugin:")) {
      setActivePluginTabId(next.slice("plugin:".length))
      return
    }
    setActivePluginTabId(null)
    const tab = next as BuiltInTab
    if (tab === "diff") {
      if (worktreePath) {
        setInspector({
          kind: "diff",
          worktreePath,
          title,
          threadId,
          workspaceId,
          channelId,
        })
      }
      return
    }
    if (tab === "activity") {
      setInspector({
        kind: "activity",
        threadId: threadId ?? "",
        title,
        workspaceId,
        channelId,
        worktreePath,
      })
      return
    }
    if (tab === "team" && workspaceId) {
      setInspector({
        kind: "team",
        workspaceId,
        channelId,
        threadId,
        worktreePath,
      })
      return
    }
    if (tab === "subagent") {
      if (inspector.kind === "subagent") {
        setInspector(inspector)
        return
      }
      const remembered = lastSubagentRef.current
      if (
        remembered &&
        (!parentThreadId || remembered.parentThreadId === parentThreadId)
      ) {
        setInspector(remembered)
        return
      }
      if (targetSubagentTask) {
        const taskWorktree = targetSubagentTask.worktreeId
          ? worktrees.find((wt) => wt.id === targetSubagentTask.worktreeId)
          : undefined
        setInspector({
          kind: "subagent",
          taskId: targetSubagentTask.id,
          childThreadId: targetSubagentTask.childThreadId,
          parentThreadId: targetSubagentTask.parentThreadId,
          title: targetSubagentTask.title,
          workspaceId: targetSubagentTask.workspaceId,
          channelId,
          ...(taskWorktree?.path ? { worktreePath: taskWorktree.path } : {}),
        })
      }
    }
  }

  function startResize(event: React.MouseEvent<HTMLDivElement>) {
    event.preventDefault()
    dragCleanupRef.current?.()
    const startX = event.clientX
    const startWidth = widthRef.current
    setDragging(true)

    const onMove = (moveEvent: MouseEvent) => {
      const next = clampInspectorWidth(
        startWidth + (startX - moveEvent.clientX),
      )
      widthRef.current = next
      setWidth(next)
    }
    const cleanup = () => {
      window.removeEventListener("mousemove", onMove)
      window.removeEventListener("mouseup", onUp)
      if (dragCleanupRef.current === cleanup) {
        dragCleanupRef.current = null
      }
    }
    const onUp = () => {
      cleanup()
      setDragging(false)
      persistWidth(widthRef.current)
    }
    dragCleanupRef.current = cleanup
    window.addEventListener("mousemove", onMove)
    window.addEventListener("mouseup", onUp)
  }

  function onResizeKeyDown(event: React.KeyboardEvent<HTMLDivElement>) {
    if (event.key !== "ArrowLeft" && event.key !== "ArrowRight") {
      return
    }
    event.preventDefault()
    const delta = event.key === "ArrowLeft" ? 16 : -16
    const next = clampInspectorWidth(widthRef.current + delta)
    widthRef.current = next
    setWidth(next)
    persistWidth(next)
  }

  const hasSubagentContext =
    inspector.kind === "subagent" ||
    parentDelegatedTasks.length > 0 ||
    (lastSubagentRef.current !== null &&
      (!parentThreadId ||
        lastSubagentRef.current.parentThreadId === parentThreadId))

  const hasRunningSubagent =
    parentDelegatedTasks.some((task) => isDelegatedTaskActive(task.status)) ||
    (subagentTask ? isDelegatedTaskActive(subagentTask.status) : false)

  const railTabs: RailTabItem[] = [
    { value: "diff", label: t.diff, iconKind: "diff" },
    { value: "activity", label: t.activity, iconKind: "activity" },
    { value: "team", label: t.team, iconKind: "team" },
    ...(hasSubagentContext
      ? [
          {
            value: "subagent",
            label: t.subagent,
            iconKind: "subagent" as const,
            hasRunningDot: hasRunningSubagent,
          },
        ]
      : []),
    ...inspectorTabs.map((tab) => ({
      value: `plugin:${tab.id}`,
      label: tab.title,
      iconKind: "plugin" as const,
    })),
  ]

  const currentTabValue = activePluginTab
    ? `plugin:${activePluginTab.id}`
    : inspector.kind

  const activeTabMeta: RailTabItem = railTabs.find(
    (tab) => tab.value === currentTabValue,
  ) ?? {
    value: currentTabValue,
    label: title,
    iconKind: "diff",
  }

  function handleRailTabClick(next: string) {
    if (next === currentTabValue) {
      onClose()
      return
    }
    selectTab(next)
  }

  const subagentSwitchItems: DropdownMenuItem[] = parentDelegatedTasks.map(
    (task) => {
      const taskWorktree = task.worktreeId
        ? worktrees.find((wt) => wt.id === task.worktreeId)
        : undefined
      const taskAgent = agents.find((a) => a.id === task.targetAgentProfileId)
      const isCurrent =
        inspector.kind === "subagent" && inspector.taskId === task.id
      return {
        id: `switch-subagent-${task.id}`,
        label: task.title,
        description: taskAgent?.name ?? t.subagent,
        icon: isCurrent ? (
          <span
            aria-hidden="true"
            className="h-1.5 w-1.5 rounded-full bg-accent"
          />
        ) : (
          <TabIcon className="h-[13px] w-[13px] shrink-0" kind="subagent" />
        ),
        onSelect: () => {
          setActivePluginTabId(null)
          setInspector({
            kind: "subagent",
            taskId: task.id,
            childThreadId: task.childThreadId,
            parentThreadId: task.parentThreadId,
            title: task.title,
            workspaceId: task.workspaceId,
            channelId,
            ...(taskWorktree?.path ? { worktreePath: taskWorktree.path } : {}),
          })
        },
      }
    },
  )

  return (
    <div
      className={`relative flex h-full shrink-0 ${dragging ? "select-none" : ""}`}
      data-resizing={dragging || undefined}
      data-testid="resizable-inspector"
      data-width={width}
      style={{ width }}
    >
      {/* Left-edge drag divider: moving left widens the right inspector. */}
      {/* biome-ignore lint/a11y/useSemanticElements: interactive resize handle uses separator role */}
      <div
        aria-label={t.inspectorResize}
        aria-orientation="vertical"
        aria-valuemax={INSPECTOR_MAX_WIDTH}
        aria-valuemin={INSPECTOR_MIN_WIDTH}
        aria-valuenow={width}
        className="group absolute -left-1.5 bottom-2 top-2 z-20 flex w-3 cursor-col-resize items-center justify-center focus-visible:outline-none"
        data-testid="inspector-resize-handle"
        onKeyDown={onResizeKeyDown}
        onMouseDown={startResize}
        role="separator"
        tabIndex={0}
      >
        <span
          className={`h-full w-[2px] rounded-full transition-colors ${
            dragging
              ? "bg-accent"
              : "bg-transparent group-hover:bg-border-strong"
          }`}
        />
      </div>

      <aside className="flex h-full min-w-0 flex-1 flex-col overflow-hidden rounded-[var(--r-sheet)] bg-surface shadow-sheet">
        <header className="flex h-[46px] shrink-0 items-center justify-between gap-2 border-b border-hairline bg-tray/35 pl-3.5 pr-2">
          <div className="flex min-w-0 flex-1 items-center gap-2">
            <span className="inline-flex shrink-0 items-center text-ink-secondary">
              <TabIcon
                className="h-[14px] w-[14px] shrink-0"
                kind={activeTabMeta.iconKind}
              />
            </span>
            <h2 className="truncate text-[13.5px] font-semibold tracking-[-0.015em] text-ink-primary">
              {activeTabMeta.label}
            </h2>
            {currentTabValue === "subagent" &&
            parentDelegatedTasks.length > 1 ? (
              <DropdownMenu
                align="left"
                ariaLabel={t.delegations}
                items={subagentSwitchItems}
                trigger={
                  <span className="inline-flex max-w-[140px] items-center gap-1 rounded-[6px] bg-subtle px-1.5 py-0.5 text-[11.5px] font-medium text-ink-secondary transition-colors hover:bg-hover hover:text-ink-primary">
                    <span className="truncate">
                      {subagentTask?.title ??
                        (inspector.kind === "subagent"
                          ? inspector.title
                          : t.subagent)}
                    </span>
                    <svg
                      aria-hidden="true"
                      className="h-3 w-3 shrink-0 opacity-70"
                      fill="none"
                      stroke="currentColor"
                      strokeLinecap="round"
                      strokeLinejoin="round"
                      strokeWidth="1.6"
                      viewBox="0 0 16 16"
                    >
                      <path d="M4.5 6.5 8 10l3.5-3.5" />
                    </svg>
                  </span>
                }
                triggerClassName="shrink-0 rounded-[6px]"
                triggerTestId="inspector-subagent-switcher"
              />
            ) : null}
          </div>
          <div aria-hidden="true" className="w-[100px] shrink-0" />
        </header>

        <div className="flex min-h-0 flex-1 overflow-hidden">
          <div className="flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden">
            {activePluginTab ? (
              <PluginInspectorPane tab={activePluginTab} />
            ) : inspector.kind === "diff" ? (
              worktreePath ? (
                <DiffDrawer
                  channelId={channelId}
                  embedded
                  onClose={onClose}
                  threadId={threadId}
                  title={title}
                  workspaceId={workspaceId}
                  worktreePath={worktreePath}
                />
              ) : (
                <div className="flex flex-1 items-center justify-center px-4 text-center text-[12.5px] text-ink-muted">
                  {t.noDiffTarget}
                </div>
              )
            ) : inspector.kind === "activity" ? (
              threadId ? (
                <ActivityDrawer
                  embedded
                  onOpenDiff={
                    worktreePath ? () => selectTab("diff") : undefined
                  }
                  threadId={threadId}
                  title={title}
                />
              ) : (
                <div className="flex flex-1 items-center justify-center px-4 text-center text-[12.5px] text-ink-muted">
                  {t.noActivity}
                </div>
              )
            ) : inspector.kind === "subagent" ? (
              <SubagentDrawer
                channelId={inspector.channelId ?? channelId}
                childThreadId={inspector.childThreadId}
                embedded
                key={inspector.taskId}
                onClose={onClose}
                onOpenDiff={
                  subagentWorktreePath
                    ? () =>
                        setInspector({
                          kind: "diff",
                          worktreePath: subagentWorktreePath,
                          title: inspector.title,
                          threadId: inspector.childThreadId,
                          workspaceId: inspector.workspaceId ?? workspaceId,
                          channelId: inspector.channelId ?? channelId,
                        })
                    : undefined
                }
                parentThreadId={inspector.parentThreadId}
                taskId={inspector.taskId}
                title={inspector.title}
                workspaceId={inspector.workspaceId ?? workspaceId}
                worktreePath={subagentWorktreePath}
              />
            ) : workspaceId ? (
              <ProjectTeamPanel
                channelId={channelId}
                embedded
                key={`${workspaceId}:${channelId ?? ""}`}
                workspaceId={workspaceId}
              />
            ) : (
              <div className="flex flex-1 items-center justify-center px-4 text-center text-[12.5px] text-ink-muted">
                {t.noTeamTarget}
              </div>
            )}
          </div>

          <div className="flex w-[42px] shrink-0 flex-col items-center gap-1 border-l border-hairline bg-tray/35 py-2">
            <div
              aria-label="Inspector"
              aria-orientation="vertical"
              className="flex flex-col items-center gap-1"
              role="tablist"
            >
              {railTabs.map((tab) => {
                const active = tab.value === currentTabValue
                return (
                  <button
                    aria-label={tab.label}
                    aria-selected={active}
                    className={`relative inline-flex h-8 w-8 shrink-0 cursor-pointer items-center justify-center rounded-[8px] transition-all duration-[var(--t-fast)] ${
                      active
                        ? "bg-accent-soft text-accent-text shadow-pill"
                        : "text-ink-muted hover:bg-hover hover:text-ink-primary"
                    }`}
                    data-testid={`inspector-rail-${tab.value}`}
                    key={tab.value}
                    onClick={() => handleRailTabClick(tab.value)}
                    role="tab"
                    title={tab.label}
                    type="button"
                  >
                    <TabIcon kind={tab.iconKind} />
                    {tab.hasRunningDot ? (
                      <span
                        aria-hidden="true"
                        className="absolute right-1.5 top-1.5 h-[5px] w-[5px] rounded-full bg-[var(--status-run-dot)]"
                        data-testid="inspector-rail-subagent-running"
                      />
                    ) : null}
                  </button>
                )
              })}
            </div>

            <button
              aria-label={t.close}
              className="mt-auto inline-flex h-7 w-7 shrink-0 cursor-pointer items-center justify-center rounded-[7px] text-ink-muted transition-colors duration-[var(--t-fast)] hover:bg-hover hover:text-ink-primary"
              data-testid="inspector-close"
              onClick={onClose}
              title={t.close}
              type="button"
            >
              <svg
                aria-hidden="true"
                className="h-3.5 w-3.5"
                fill="none"
                stroke="currentColor"
                strokeLinecap="round"
                strokeWidth="1.6"
                viewBox="0 0 16 16"
              >
                <path d="M4.5 4.5l7 7M11.5 4.5l-7 7" />
              </svg>
            </button>
          </div>
        </div>
      </aside>
    </div>
  )
}
