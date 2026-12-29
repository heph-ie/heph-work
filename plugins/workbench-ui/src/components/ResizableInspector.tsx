import { useResizablePanel } from "@heph/ui"
import {
  GitBranch,
  Maximize2,
  Minimize2,
  PanelLeft,
  Pin,
  PinOff,
  X,
} from "lucide-react"
import {
  Activity,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from "react"
import { useApp, useWorkbenchSnapshot } from "../app-context.js"
import type { InspectorTabSpec } from "../client-kernel.js"
import { useStore, useUiSlots } from "../hooks.js"
import { TypedStorage } from "../lib/async-resource.js"
import { latestThreadId } from "../lib/project-helpers.js"
import { providerSubagents } from "../lib/provider-subagents.js"
import { providerText } from "../lib/provider-text.js"
import { resolveInspectorTab } from "../lib/resource-registry.js"
import { Button } from "../primitives/Button.js"
import { ResizeGrip } from "../primitives/ResizeGrip.js"
import type { InspectorState } from "../routes.js"
import { isDelegatedTaskActive } from "./DelegatedTaskRows.js"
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
  return TypedStorage.get(
    INSPECTOR_WIDTH_STORAGE_KEY,
    (raw) => clampInspectorWidth(Number.parseFloat(raw)),
    INSPECTOR_DEFAULT_WIDTH,
  )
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
  useEffect(
    () => {
      const container = containerRef.current
      if (!mounted || !container) return
      const cleanup = tab.mount(container, params)
      return () => {
        if (cleanup) cleanup()
        else container.replaceChildren()
      }
    },
    // biome-ignore lint/correctness/useExhaustiveDependencies: Retained tabs subscribe to inspector params themselves.
    tab.keepAlive ? [tab, mounted] : [tab, mounted, params],
  )
  if (!mounted) return null
  return (
    <Activity mode={selection ? "visible" : "hidden"}>
      <div
        className="flex min-h-0 flex-1 flex-col overflow-hidden"
        data-testid={`inspector-plugin-panel-${tab.id}`}
        ref={containerRef}
      />
    </Activity>
  )
}

type BuiltInTab = NonNullable<InspectorState>["kind"]

const tabIcons = {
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
  order: number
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
  const [pinned, setPinned] = useState(false)
  const [viewport, setViewport] = useState(() => window.innerWidth)
  useEffect(() => {
    const resize = () => setViewport(window.innerWidth)
    window.addEventListener("resize", resize)
    return () => window.removeEventListener("resize", resize)
  }, [])
  const subagent = inspector !== null && !pluginInspector
  const fullScreen = subagent && viewport < 900
  const canPin = subagent && viewport >= 1440
  const split = canPin && pinned
  const overlay = subagent && !split
  const pinLabel = split ? t.unpinSubagentSplit : t.pinSubagentSplit
  const PinIcon = split ? PinOff : Pin
  const maxWidth = split
    ? Math.floor(viewport * 0.45)
    : inspectorMaxWidth(viewport)
  const width = fullScreen
    ? viewport
    : Math.min(
        maxWidth,
        clampInspectorWidth(
          expanded ? Math.max(normalWidth, viewport * 0.56) : normalWidth,
          viewport,
        ),
      )
  const ExpandIcon = expanded ? Minimize2 : Maximize2
  const expandLabel = expanded ? t.inspectorRestore : t.inspectorExpand
  const { dragging, gripProps } = useResizablePanel({
    edge: "left",
    size: width,
    min: INSPECTOR_MIN_WIDTH,
    max: maxWidth,
    onResize(next) {
      setExpanded(false)
      setNormalWidth(Math.round(next))
    },
    onResizeEnd(next) {
      TypedStorage.set(INSPECTOR_WIDTH_STORAGE_KEY, String(Math.round(next)))
    },
  })
  const snapshot = useWorkbenchSnapshot()
  const lastSubagentRef = useRef<InspectorState>(inspector)

  // An overlay must not shrink or reflow the parent's reading column.
  const reservedWidth = overlay ? 0 : width
  useLayoutEffect(() => {
    onWidthChange?.(reservedWidth)
  }, [onWidthChange, reservedWidth])

  useEffect(() => {
    onDraggingChange?.(dragging)
  }, [dragging, onDraggingChange])

  useEffect(() => {
    return () => {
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
  const params = pluginInspector?.params
  const param = (key: string) =>
    typeof params?.[key] === "string" ? params[key] : undefined
  const inspectorThreadId = inspector?.parentThreadId ?? param("threadId")
  const seedThread = inspectorThreadId
    ? threads.find((th) => th.id === inspectorThreadId)
    : routeThreadId
      ? threads.find((th) => th.id === routeThreadId)
      : undefined
  const channelId =
    inspector?.channelId ??
    param("channelId") ??
    seedThread?.channelId ??
    routeChannelId
  const channel = channelId
    ? channels.find((ch) => ch.id === channelId)
    : undefined
  const workspaceId =
    inspector?.workspaceId ??
    param("workspaceId") ??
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
    param("worktreePath") ??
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
    .filter(
      (task) => !task.detachedAt && task.parentThreadId === parentThreadId,
    )
    .sort((a, b) => a.createdAt.localeCompare(b.createdAt))
  const latestDelegatedTask = parentDelegatedTasks.at(-1)
  const targetSubagentTask =
    (resolvedThread?.relationshipToParent === "subagent"
      ? parentDelegatedTasks.find(
          (task) => task.childThreadId === resolvedThread.id,
        )
      : undefined) ?? latestDelegatedTask
  const events = useStore(stores.turnEvent)
  const providers = useMemo(
    () => providerSubagents(events, parentThreadId),
    [events, parentThreadId],
  )
  const leadAgent = channel
    ? agents.find((a) => a.id === channel.leadAgentId)
    : undefined
  const title =
    (inspector?.origin === "provider"
      ? providerText(inspector.title)
      : inspector?.title) ||
    param("title") ||
    resolvedThread?.title ||
    (channel?.kind === "dm"
      ? leadAgent?.name
      : channel
        ? `#${channel.name}`
        : undefined) ||
    workspace?.name ||
    t.appName

  const remembered = lastSubagentRef.current
  const canRestore =
    remembered &&
    (!parentThreadId || remembered.parentThreadId === parentThreadId) &&
    (remembered.origin === "provider" ||
      !delegatedTasks.some(
        (task) => task.id === remembered.taskId && task.detachedAt,
      ))

  function selectTab(next: string) {
    if (next !== "subagent") {
      ui?.inspector.openTab(next, {
        worktreePath,
        title,
        threadId,
        workspaceId,
        channelId,
      })
      return
    }
    if (canRestore) {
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
    } else {
      const provider = providers.at(-1)
      if (provider)
        setInspector({
          kind: "subagent",
          origin: "provider",
          provider,
          title: providerText(provider.title),
          parentThreadId,
          channelId,
          workspaceId,
        })
    }
  }

  const hasSubagentContext =
    inspector?.kind === "subagent" ||
    parentDelegatedTasks.length > 0 ||
    providers.length > 0 ||
    canRestore

  const hasRunningSubagent =
    parentDelegatedTasks.some((task) => isDelegatedTaskActive(task.status)) ||
    providers.some((task) => task.status === "running")

  const visibleTabs = ui?.visibleInspectorTabs() ?? []
  const railTabs: RailTabItem[] = [
    ...(hasSubagentContext
      ? [
          {
            order: 60,
            value: "subagent",
            label: t.subagent,
            iconKind: "subagent" as const,
            hasRunningDot: hasRunningSubagent,
          },
        ]
      : []),
    ...visibleTabs
      .filter(
        (tab) =>
          !tab.kind || resolveInspectorTab(visibleTabs, "", tab.kind) === tab,
      )
      .map((tab) => ({
        hasRunningDot: snapshot && tab.hasDot?.(snapshot),
        order:
          tab.order ??
          (tab.kind && tab.priority !== "builtin"
            ? visibleTabs.find(
                (candidate) =>
                  candidate.kind === tab.kind &&
                  candidate.priority === "builtin",
              )?.order
            : undefined) ??
          100,
        value: tab.kind || tab.id,
        label: tab.getLabel?.() ?? tab.title,
        iconMount: tab.iconMount,
        iconKind: "plugin" as const,
      })),
  ]

  railTabs.sort((a, b) => a.order - b.order)
  const currentTabValue = activePluginTab
    ? activePluginTab.kind || activePluginTab.id
    : (inspector?.kind ?? "")

  const activeTabMeta: RailTabItem = railTabs.find(
    (tab) => tab.value === currentTabValue,
  ) ?? {
    value: currentTabValue,
    label: activePluginTab?.getLabel?.() ?? activePluginTab?.title ?? title,
    order: 100,
    iconKind: "plugin",
  }

  function handleRailTabClick(next: string) {
    if (next === currentTabValue) {
      onClose()
      return
    }
    selectTab(next)
  }

  const placement = fullScreen
    ? "fixed inset-0 z-40"
    : overlay
      ? "fixed inset-y-2 right-2 z-20 shadow-[var(--shadow-popover)] rounded-[var(--r-sheet)]"
      : "relative h-full"
  return (
    <div
      className={`${placement} flex shrink-0 ${dragging ? "select-none" : ""}`}
      data-resizing={dragging || undefined}
      data-testid="resizable-inspector"
      data-width={width}
      style={{ width: fullScreen ? "100%" : width }}
    >
      {/* Left-edge drag divider: moving left widens the right inspector. */}
      {!fullScreen && (
        <ResizeGrip
          {...gripProps}
          aria-label={t.inspectorResize}
          className="-left-1.5 bottom-2 top-2 z-20"
          data-testid="inspector-resize-handle"
        />
      )}

      <aside
        className={`flex h-full min-w-0 flex-1 overflow-hidden bg-surface ${fullScreen ? "" : "rounded-[var(--r-sheet)] shadow-sheet"}`}
      >
        <div className="flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden">
          {!subagent && !activePluginTab?.customHeader ? (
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
              </div>
              <div
                aria-hidden="true"
                className="w-[74px] shrink-0"
                style={{ marginRight: "var(--heph-edge-extra, 0px)" }}
              />
            </header>
          ) : null}

          <div className="flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden">
            {inspectorTabs.map((tab) => (
              <PluginInspectorPane
                key={`${tab.id}:${Boolean(tab.keepAlive)}`}
                tab={tab}
                selection={
                  pluginInspector?.tabId === tab.id ? pluginInspector : null
                }
              />
            ))}
            {activePluginTab || !inspector ? null : (
              <SubagentDrawer
                {...inspector}
                providers={providers}
                channelId={inspector.channelId ?? channelId}
                embedded
                fullScreen={fullScreen}
                onClose={onClose}
                workspaceId={inspector.workspaceId ?? workspaceId}
              />
            )}
          </div>
        </div>

        {!fullScreen && (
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
              {canPin && (
                <Button
                  aria-label={pinLabel}
                  title={pinLabel}
                  aria-pressed={split}
                  data-testid="subagent-pin-split"
                  onClick={() => setPinned((previous) => !previous)}
                  size="icon-sm"
                  variant={split ? "tonal" : "ghost"}
                >
                  <PinIcon aria-hidden size={14} strokeWidth={1.75} />
                </Button>
              )}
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
        )}
      </aside>
    </div>
  )
}
