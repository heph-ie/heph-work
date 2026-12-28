import {
  ChevronDown,
  FileDiff,
  Files,
  GitBranch,
  Maximize2,
  Minimize2,
  PanelLeft,
  X,
} from "lucide-react"
import { Activity, useEffect, useRef, useState } from "react"
import { useApp, useWorkbenchSnapshot } from "../app-context.js"
import type { InspectorTabSpec } from "../client-kernel.js"
import { useStore, useUiSlots } from "../hooks.js"
import { latestThreadId } from "../lib/project-helpers.js"
import {
  DropdownMenu,
  type DropdownMenuItem,
} from "../primitives/DropdownMenu.js"
import { ResizeGrip } from "../primitives/ResizeGrip.js"
import type { InspectorState } from "../routes.js"
import { isDelegatedTaskActive } from "./DelegatedTaskRows.js"
import { DiffDrawer } from "./DiffDrawer.js"
import { FilesDrawer } from "./FilesDrawer.js"
import { SlotMount } from "./SlotMount.js"
import { SubagentDrawer } from "./SubagentDrawer.js"
import { usePanelSelection } from "./usePanelSelection.js"

export const INSPECTOR_WIDTH_STORAGE_KEY = "heph.inspectorWidth"
export const INSPECTOR_MIN_WIDTH = 340
export const INSPECTOR_MAX_WIDTH = 760
export const INSPECTOR_DEFAULT_WIDTH = 420

function inspectorMaxWidth(viewport: number) {
  return Math.max(INSPECTOR_MAX_WIDTH, Math.round(viewport * 0.65))
}

export function clampInspectorWidth(
  width: number,
  viewport = typeof window === "undefined" ? 0 : window.innerWidth,
): number {
  if (!Number.isFinite(width)) {
    return INSPECTOR_DEFAULT_WIDTH
  }
  return Math.min(
    inspectorMaxWidth(viewport),
    Math.max(INSPECTOR_MIN_WIDTH, Math.round(width)),
  )
}

export function readStoredInspectorWidth(): number {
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

type PluginInspectorState = {
  tabId: string
  params?: Record<string, unknown>
}

function PluginInspectorPane({
  tab,
  selection,
}: {
  tab: InspectorTabSpec
  selection: PluginInspectorState | null
}) {
  const retained = usePanelSelection(selection, tab.keepAlive)
  const containerRef = useRef<HTMLDivElement>(null)
  // Own the imperative mount outside Activity. Hiding Activity disconnects
  // its descendants' effects, which would dispose a plugin's nested root.
  const params = retained?.params
  const mounted = retained !== null
  useEffect(() => {
    const container = containerRef.current
    if (!mounted || !container) return
    const cleanup = tab.mount(container, params)
    return () => {
      if (cleanup) cleanup()
      else container.replaceChildren()
    }
  }, [tab, mounted, params])
  if (!mounted) return null
  return (
    <Activity mode={selection ? "visible" : "hidden"}>
      <div
        className="min-h-0 flex-1 overflow-auto"
        data-testid={`inspector-plugin-panel-${tab.id}`}
        ref={containerRef}
      />
    </Activity>
  )
}

type BuiltInTab = NonNullable<InspectorState>["kind"]

const tabIcons = {
  diff: FileDiff,
  files: Files,
  subagent: GitBranch,
  plugin: PanelLeft,
}

function TabIcon({
  kind,
  size = 15,
  className = "shrink-0",
}: {
  kind: BuiltInTab | "plugin"
  size?: number
  className?: string
}) {
  const Icon = tabIcons[kind]
  return (
    <Icon aria-hidden className={className} size={size} strokeWidth={1.75} />
  )
}

interface RailTabItem {
  iconMount?: InspectorTabSpec["iconMount"]
  value: string
  label: string
  iconKind: BuiltInTab | "plugin"
  hasRunningDot?: boolean
}

/**
 * Right-side resizable Inspector shell (persisted under
 * `localStorage["heph.inspectorWidth"]`) styled as `AuxPanelTabRail`
 * (monochrome hairline × vertical icon rail): a spacious 46px active-panel header
 * with top-right chrome clearance, a full-height left content pane, and a
 * 42px right vertical icon rail with reselect-to-collapse behavior.
 */
export function ResizableInspector({
  inspector,
  pluginInspector = null,
  onClose,
  onWidthChange,
  onDraggingChange,
}: {
  inspector: InspectorState
  pluginInspector?: PluginInspectorState | null
  onClose: () => void
  onWidthChange?: (width: number) => void
  onDraggingChange?: (dragging: boolean) => void
}) {
  const { stores, ui, t, route, setInspector } = useApp()
  const workspaces = useStore(stores.workspace)
  const channels = useStore(stores.channel)
  const threads = useStore(stores.thread)
  const agents = useStore(stores.agent)
  const worktrees = useStore(stores.worktree)
  const delegatedTasks = useStore(stores.delegatedTask)

  const [normalWidth, setNormalWidth] = useState(readStoredInspectorWidth)
  const [expanded, setExpanded] = useState(false)
  const [viewport, setViewport] = useState(() => window.innerWidth)
  useEffect(() => {
    const resize = () => setViewport(window.innerWidth)
    window.addEventListener("resize", resize)
    return () => window.removeEventListener("resize", resize)
  }, [])
  const width = clampInspectorWidth(
    expanded ? Math.max(normalWidth, viewport * 0.56) : normalWidth,
    viewport,
  )
  const ExpandIcon = expanded ? Minimize2 : Maximize2
  const expandLabel = expanded ? t.inspectorRestore : t.inspectorExpand
  const [dragging, setDragging] = useState(false)
  const snapshot = useWorkbenchSnapshot()
  const lastSubagentRef = useRef<Extract<
    NonNullable<InspectorState>,
    { kind: "subagent" }
  > | null>(inspector?.kind === "subagent" ? inspector : null)

  const widthRef = useRef(width)
  widthRef.current = width
  const dragCleanupRef = useRef<(() => void) | null>(null)

  useEffect(() => {
    onWidthChange?.(width)
  }, [onWidthChange, width])

  useEffect(() => {
    onDraggingChange?.(dragging)
  }, [dragging, onDraggingChange])

  useEffect(() => {
    return () => {
      dragCleanupRef.current?.()
      onDraggingChange?.(false)
    }
  }, [onDraggingChange])

  // Track last subagent inspector state so Subagent -> Diff -> Subagent
  // preserves the exact task.
  useEffect(() => {
    if (inspector?.kind === "subagent") {
      lastSubagentRef.current = inspector
    }
  }, [inspector])

  const inspectorTabs = useUiSlots(ui, "inspectorTab")
  const activePluginTab = pluginInspector
    ? inspectorTabs.find((tab) => tab.id === pluginInspector.tabId)
    : undefined

  // Resolve full context once so switching between tabs preserves state.
  const routeChannelId =
    route !== null && "channelId" in route ? route.channelId : undefined
  const routeThreadId = route?.kind === "channel" ? route.threadId : undefined
  const inspectorThreadId =
    inspector?.kind === "subagent"
      ? inspector.parentThreadId
      : inspector?.threadId
  const seedThread = inspectorThreadId
    ? threads.find((th) => th.id === inspectorThreadId)
    : routeThreadId
      ? threads.find((th) => th.id === routeThreadId)
      : undefined
  const channelId =
    inspector?.channelId ?? seedThread?.channelId ?? routeChannelId
  const channel = channelId
    ? channels.find((ch) => ch.id === channelId)
    : undefined
  const workspaceId =
    inspector?.workspaceId ??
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
    (inspector?.kind === "subagent" ? undefined : inspector?.worktreePath) ??
    worktree?.path ??
    resolvedThread?.repoPath ??
    workspace?.rootPath
  const rootParentThreadId =
    resolvedThread?.relationshipToParent === "subagent" &&
    resolvedThread.parentThreadId
      ? resolvedThread.parentThreadId
      : (threadId ?? "")
  const parentThreadId =
    inspector?.kind === "subagent"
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
    inspector?.kind === "subagent"
      ? delegatedTasks.find((task) => task.id === inspector.taskId)
      : undefined
  const subagentWorktree = subagentTask?.worktreeId
    ? worktrees.find((wt) => wt.id === subagentTask.worktreeId)
    : undefined
  const subagentWorktreePath =
    inspector?.kind === "subagent"
      ? (inspector.worktreePath ?? subagentWorktree?.path)
      : undefined
  const leadAgent = channel
    ? agents.find((a) => a.id === channel.leadAgentId)
    : undefined
  const title =
    inspector?.title ||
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
      ui?.inspector.openTab(next.slice("plugin:".length))
      return
    }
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
    if (tab === "files" && workspaceId) {
      setInspector({
        kind: "files",
        workspaceId,
        title,
        threadId,
        channelId,
        worktreePath,
      })
      return
    }
    if (tab === "subagent") {
      if (inspector?.kind === "subagent") {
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
      setExpanded(false)
      setNormalWidth(next)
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
    setExpanded(false)
    setNormalWidth(next)
    persistWidth(next)
  }

  const hasSubagentContext =
    inspector?.kind === "subagent" ||
    parentDelegatedTasks.length > 0 ||
    (lastSubagentRef.current !== null &&
      (!parentThreadId ||
        lastSubagentRef.current.parentThreadId === parentThreadId))

  const hasRunningSubagent =
    parentDelegatedTasks.some((task) => isDelegatedTaskActive(task.status)) ||
    (subagentTask ? isDelegatedTaskActive(subagentTask.status) : false)

  const railTabs: RailTabItem[] = [
    { value: "diff", label: t.changes, iconKind: "diff" },
    { value: "files", label: t.filesDrawer.tabLabel, iconKind: "files" },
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
    ...inspectorTabs
      .filter((tab) => !snapshot || tab.isVisible?.(snapshot) !== false)
      .map((tab) => ({
        hasRunningDot: snapshot && tab.hasDot?.(snapshot),
        value: `plugin:${tab.id}`,
        label: tab.getLabel?.() ?? tab.title,
        iconMount: tab.iconMount,
        iconKind: "plugin" as const,
      })),
  ]

  const currentTabValue = activePluginTab
    ? `plugin:${activePluginTab.id}`
    : (inspector?.kind ?? "")

  const activeTabMeta: RailTabItem = railTabs.find(
    (tab) => tab.value === currentTabValue,
  ) ?? {
    value: currentTabValue,
    label: activePluginTab?.getLabel?.() ?? activePluginTab?.title ?? title,
    iconKind: activePluginTab ? "plugin" : "diff",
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
        inspector?.kind === "subagent" && inspector.taskId === task.id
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
          <TabIcon kind="subagent" size={13} />
        ),
        onSelect: () => {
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
      <ResizeGrip
        dragging={dragging}
        aria-label={t.inspectorResize}
        orientation="vertical"
        aria-valuemax={inspectorMaxWidth(viewport)}
        aria-valuemin={INSPECTOR_MIN_WIDTH}
        aria-valuenow={width}
        className="-left-1.5 bottom-2 top-2 z-20"
        data-testid="inspector-resize-handle"
        onKeyDown={onResizeKeyDown}
        onMouseDown={startResize}
        tabIndex={0}
      />

      <aside className="flex h-full min-w-0 flex-1 overflow-hidden rounded-[var(--r-sheet)] bg-surface shadow-sheet">
        <div className="flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden">
          {!activePluginTab?.customHeader &&
          !(currentTabValue === "files" && workspaceId) ? (
            <header className="flex h-[46px] shrink-0 items-center justify-between gap-2 border-b border-hairline bg-tray/35 pl-3.5 pr-2">
              <div className="flex min-w-0 flex-1 items-center gap-2">
                <span className="inline-flex shrink-0 items-center text-ink-secondary">
                  {activeTabMeta.iconMount ? (
                    <SlotMount inline mount={activeTabMeta.iconMount} />
                  ) : (
                    <TabIcon kind={activeTabMeta.iconKind} size={14} />
                  )}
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
                            (inspector?.kind === "subagent"
                              ? inspector.title
                              : t.subagent)}
                        </span>
                        <ChevronDown
                          aria-hidden
                          className="shrink-0 opacity-70"
                          size={12}
                          strokeWidth={1.75}
                        />
                      </span>
                    }
                    triggerClassName="shrink-0 rounded-[6px]"
                    triggerTestId="inspector-subagent-switcher"
                  />
                ) : null}
              </div>
              <div
                aria-hidden="true"
                className="w-[74px] shrink-0"
                style={{ marginRight: "var(--heph-edge-extra, 0px)" }}
              />
            </header>
          ) : null}

          <div className="flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden">
            {workspaceId && (
              <Activity
                mode={currentTabValue === "files" ? "visible" : "hidden"}
              >
                <FilesDrawer
                  embedded
                  workspaceId={workspaceId}
                  threadId={threadId}
                  initialFilePath={
                    inspector?.kind === "files" ? inspector.filePath : undefined
                  }
                  initialLine={
                    inspector?.kind === "files" ? inspector.line : undefined
                  }
                  onClose={onClose}
                />
              </Activity>
            )}
            {inspectorTabs.map((tab) => (
              <PluginInspectorPane
                key={tab.id}
                tab={tab}
                selection={
                  pluginInspector?.tabId === tab.id ? pluginInspector : null
                }
              />
            ))}
            {activePluginTab || !inspector ? null : inspector.kind ===
              "diff" ? (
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
            ) : inspector?.kind === "files" ? (
              workspaceId ? null : (
                <div
                  data-testid="inspector-files-panel"
                  className="flex flex-1 items-center justify-center px-4 text-center text-[12.5px] text-ink-muted"
                >
                  {t.filesDrawer.noFileSelected}
                </div>
              )
            ) : (
              <SubagentDrawer
                channelId={inspector.channelId ?? channelId}
                childThreadId={inspector.childThreadId}
                embedded
                hideTitle={parentDelegatedTasks.length > 1}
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
            )}
          </div>
        </div>

        <div className="flex w-[42px] shrink-0 flex-col">
          <div
            aria-hidden="true"
            className="h-[46px] shrink-0 border-b border-hairline bg-tray/35"
          />
          <div className="flex flex-1 flex-col items-center gap-1 border-l border-hairline bg-tray/35 py-2">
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
                    {tab.iconMount ? (
                      <SlotMount inline mount={tab.iconMount} />
                    ) : (
                      <TabIcon kind={tab.iconKind} />
                    )}
                    {tab.hasRunningDot ? (
                      <span
                        aria-hidden="true"
                        className="absolute right-1.5 top-1.5 h-[5px] w-[5px] rounded-full bg-[var(--status-run-dot)]"
                        data-testid={`inspector-rail-${tab.value}-running`}
                      />
                    ) : null}
                  </button>
                )
              })}
            </div>

            <div aria-hidden className="my-1 h-px w-6 bg-hairline" />
            <button
              aria-label={expandLabel}
              aria-pressed={expanded}
              className="inline-flex h-7 w-7 shrink-0 cursor-pointer items-center justify-center rounded-[7px] text-ink-muted transition-colors duration-[var(--t-fast)] hover:bg-hover hover:text-ink-primary"
              data-testid="inspector-expand-toggle"
              onClick={() => setExpanded((value) => !value)}
              title={expandLabel}
              type="button"
            >
              <ExpandIcon aria-hidden size={14} strokeWidth={1.75} />
            </button>
            <button
              aria-label={t.close}
              className="inline-flex h-7 w-7 shrink-0 cursor-pointer items-center justify-center rounded-[7px] text-ink-muted transition-colors duration-[var(--t-fast)] hover:bg-hover hover:text-ink-primary"
              data-testid="inspector-close"
              onClick={onClose}
              title={t.close}
              type="button"
            >
              <X
                aria-hidden
                className="shrink-0"
                size={14}
                strokeWidth={1.75}
              />
            </button>
          </div>
        </div>
      </aside>
    </div>
  )
}
