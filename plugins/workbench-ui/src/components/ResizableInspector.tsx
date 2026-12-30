import { useResizablePanel } from "@heph/ui"
import {
  GitBranch,
  ListTree,
  Maximize2,
  Minimize2,
  PanelLeft,
  X,
} from "lucide-react"
import { Activity, useEffect, useLayoutEffect, useRef, useState } from "react"
import { useApp, useWorkbenchSnapshot } from "../app-context.js"
import type { InspectorTabSpec } from "../client-kernel.js"
import { useStore, useUiSlots } from "../hooks.js"
import { TypedStorage } from "../lib/async-resource.js"
import {
  channelThreadSelection,
  latestThreadId,
} from "../lib/project-helpers.js"
import { providerKey } from "../lib/provider-subagents.js"
import { providerText } from "../lib/provider-text.js"
import { resolveInspectorTab } from "../lib/resource-registry.js"
import { rememberedSubagent } from "../lib/subagent-tabs.js"
import { isDelegatedTaskActive } from "../lib/thread-activity.js"
import { useProviderSubagents } from "../lib/useProviderSubagents.js"
import { ResizeGrip } from "../primitives/ResizeGrip.js"
import type { InspectorState } from "../routes.js"
import { SlotMount } from "./SlotMount.js"
import { SubagentDrawer } from "./SubagentDrawer.js"
import { ThreadOverview } from "./ThreadOverview.js"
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
  overview: ListTree,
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
  onJump,
  onClose,
  onWidthChange,
  onDraggingChange,
}: {
  onJump?: (entryId: string) => void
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
  const subagent =
    inspector?.kind === "subagent" && !pluginInspector ? inspector : undefined
  const width = clampInspectorWidth(
    expanded ? Math.max(normalWidth, viewport * 0.56) : normalWidth,
    viewport,
  )
  const ExpandIcon = expanded ? Minimize2 : Maximize2
  const expandLabel = expanded ? t.inspectorRestore : t.inspectorExpand
  const { dragging, gripProps } = useResizablePanel({
    edge: "left",
    size: width,
    min: INSPECTOR_MIN_WIDTH,
    max: inspectorMaxWidth(viewport),
    onResize(next) {
      setExpanded(false)
      setNormalWidth(Math.round(next))
    },
    onResizeEnd(next) {
      TypedStorage.set(INSPECTOR_WIDTH_STORAGE_KEY, String(Math.round(next)))
    },
  })
  const snapshot = useWorkbenchSnapshot()

  useLayoutEffect(() => {
    onWidthChange?.(width)
  }, [onWidthChange, width])

  useEffect(() => {
    onDraggingChange?.(dragging)
  }, [dragging, onDraggingChange])

  useEffect(() => {
    return () => {
      onDraggingChange?.(false)
    }
  }, [onDraggingChange])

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
  const inspectorThreadId = subagent?.parentThreadId ?? param("threadId")
  const seedThread = inspectorThreadId
    ? threads.find((th) => th.id === inspectorThreadId)
    : route?.kind === "channel"
      ? channelThreadSelection(threads, route.channelId, route.threadId).thread
      : undefined
  const channelId =
    subagent?.channelId ??
    param("channelId") ??
    seedThread?.channelId ??
    routeChannelId
  const channel = channelId
    ? channels.find((ch) => ch.id === channelId)
    : undefined
  const workspaceId =
    subagent?.workspaceId ??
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
    routeThreadId ||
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
  const parentDelegatedTasks = delegatedTasks.filter(
    (task) => !task.detachedAt && task.parentThreadId === parentThreadId,
  )
  const providers = useProviderSubagents(parentThreadId)
  const leadAgent = channel
    ? agents.find((a) => a.id === channel.leadAgentId)
    : undefined
  const title =
    (subagent?.origin === "provider"
      ? providerText(subagent.title)
      : subagent?.title) ||
    param("title") ||
    resolvedThread?.title ||
    (channel?.kind === "dm"
      ? leadAgent?.name
      : channel
        ? `#${channel.name}`
        : undefined) ||
    workspace?.name ||
    t.appName

  function selectTab(next: string) {
    if (next === "overview") {
      setInspector({ kind: "overview" })
      return
    }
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
    const remembered = rememberedSubagent(stores, parentThreadId)
    const single = parentDelegatedTasks.length + providers.length === 1
    const targetSubagentTask = single
      ? parentDelegatedTasks[0]
      : remembered &&
          remembered.origin !== "provider" &&
          remembered.origin !== "list"
        ? parentDelegatedTasks.find((task) => task.id === remembered.taskId)
        : undefined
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
      const provider = single
        ? providers[0]
        : remembered?.origin === "provider"
          ? providers.find(
              (task) => providerKey(task) === providerKey(remembered.provider),
            )
          : undefined
      setInspector({
        kind: "subagent",
        parentThreadId,
        channelId,
        workspaceId,
        ...(provider
          ? {
              origin: "provider",
              provider,
              title: providerText(provider.title),
            }
          : { origin: "list", title: t.subagents }),
      })
    }
  }

  const hasSubagentContext =
    inspector?.kind === "subagent" ||
    parentDelegatedTasks.length > 0 ||
    providers.length > 0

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

  const coreOrder = ["diff", "files", "subagent"]
  function rank(tab: RailTabItem) {
    const index = coreOrder.indexOf(tab.value)
    return index < 0 ? coreOrder.length : index
  }
  railTabs.sort((a, b) => rank(a) - rank(b) || a.order - b.order)
  if (route?.kind === "channel")
    railTabs.unshift({
      order: 0,
      value: "overview",
      label: channels.some(
        (ch) =>
          ch.id === route.channelId &&
          workspaces.some(
            (ws) => ws.id === ch.workspaceId && ws.kind === "bot_home",
          ),
      )
        ? t.botOverview
        : t.overview,
      iconKind: "overview",
    })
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

  return (
    <div
      className={`relative h-full flex shrink-0 ${dragging ? "select-none" : ""}`}
      data-resizing={dragging || undefined}
      data-testid="resizable-inspector"
      data-width={width}
      style={{ width }}
    >
      {/* Left-edge drag divider: moving left widens the right inspector. */}
      <ResizeGrip
        {...gripProps}
        aria-label={t.inspectorResize}
        className="-left-1.5 bottom-2 top-2 z-20"
        data-testid="inspector-resize-handle"
      />

      <aside className="flex h-full min-w-0 flex-1 overflow-hidden rounded-[var(--r-sheet)] bg-surface shadow-sheet">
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
            {!activePluginTab && inspector?.kind === "overview" && threadId ? (
              <ThreadOverview
                key={threadId}
                threadId={threadId}
                onJump={onJump}
              />
            ) : null}
            {!subagent ? null : (
              <SubagentDrawer
                {...subagent}
                providers={providers}
                channelId={subagent.channelId ?? channelId}
                workspaceId={subagent.workspaceId ?? workspaceId}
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
              aria-label={t.openInInspector}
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
