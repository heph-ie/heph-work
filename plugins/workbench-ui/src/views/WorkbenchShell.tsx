import { Button } from "@heph/ui"
import {
  CheckSquare,
  Clock,
  Globe,
  PanelLeft,
  Plus,
  Server,
  Settings,
  Shield,
  Sun,
  Terminal,
  User,
} from "lucide-react"
import {
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
} from "react"
import { type MainRoute, useApp } from "../app-context.js"
import type { UiMount } from "../client-kernel.js"
import { BottomTerminalDrawer } from "../components/BottomTerminalDrawer.js"
import {
  CreateEntityModal,
  type CreateEntityMode,
} from "../components/CreateEntityModal.js"
import { CreateProjectModal } from "../components/CreateProjectModal.js"
import { DaemonSwitcher } from "../components/DaemonSwitcher.js"
import { NeedsYouInbox } from "../components/NeedsYouInbox.js"
import { CompactChrome, OverlayHost } from "../components/OverlayHost.js"
import {
  ResizableInspector,
  readStoredInspectorWidth,
} from "../components/ResizableInspector.js"
import { RightEdgeChrome } from "../components/RightEdgeChrome.js"
import { SheetHeader } from "../components/SheetHeader.js"
import { Sidebar } from "../components/Sidebar.js"
import { SlotMount } from "../components/SlotMount.js"
import { useStore, useUiSlots } from "../hooks.js"
import { isMacDesktop } from "../lib/desktop.js"
import {
  findWorkspaceChannels,
  isSettingsRoute,
  isSubagentThread,
  mainRootThreadId,
  resolveActiveWorkspaceId,
} from "../lib/project-helpers.js"
import {
  type OnboardingGateState,
  onboardingGateReducer,
} from "../lib/ui-lifecycles.js"
import { type CommandItem, CommandMenu } from "../primitives/CommandMenu.js"
import { Toaster } from "../primitives/Toaster.js"
import type { InspectorState } from "../routes.js"
import { createStore } from "../stores.js"
import { ChannelThreadView } from "./ChannelThreadView.js"
import { DmView } from "./DmView.js"
import { OnboardingView } from "./OnboardingView.js"
import { SettingsAcpAgentsView } from "./SettingsAcpAgentsView.js"
import { SettingsChatView } from "./SettingsChatView.js"
import { SettingsDaemonView } from "./SettingsDaemonView.js"
import { SettingsNotificationsView } from "./SettingsNotificationsView.js"
import { SettingsPermissionsView } from "./SettingsPermissionsView.js"
import { SettingsPluginsView } from "./SettingsPluginsView.js"
import {
  SettingsPage,
  SettingsPreferencesView,
} from "./SettingsPreferencesView.js"
import { SettingsRolesView } from "./SettingsRolesView.js"
import { SettingsWorkspacesView } from "./SettingsWorkspacesView.js"
import { StartPageView } from "./StartPageView.js"
import { TasksBoardView } from "./TasksBoardView.js"

function CmdIcon({ kind }: { kind: string }) {
  switch (kind) {
    case "inbox":
      return <Clock aria-hidden size={14} strokeWidth={1.75} />
    case "tasks":
      return <CheckSquare aria-hidden size={14} strokeWidth={1.75} />
    case "agents":
      return <User aria-hidden size={14} strokeWidth={1.75} />
    case "plus":
      return <Plus aria-hidden size={14} strokeWidth={1.75} />
    case "theme":
      return <Sun aria-hidden size={14} strokeWidth={1.75} />
    case "globe":
      return <Globe aria-hidden size={14} strokeWidth={1.75} />
    case "shield":
      return <Shield aria-hidden size={14} strokeWidth={1.75} />
    case "server":
      return <Server aria-hidden size={14} strokeWidth={1.75} />
    case "terminal":
      return <Terminal aria-hidden size={14} strokeWidth={1.75} />
    default:
      return <Settings aria-hidden size={14} strokeWidth={1.75} />
  }
}

function SlotMainView({
  title,
  mount,
  onBack,
}: {
  title: string
  mount: UiMount
  onBack: () => void
}) {
  return (
    <div className="flex min-h-0 flex-1 flex-col">
      <SheetHeader
        left={
          <div className="flex items-center gap-2">
            <button
              className="inline-flex h-6 cursor-pointer items-center rounded-[var(--r-sm)] px-2 text-[12px] text-ink-muted hover:bg-hover hover:text-ink-primary"
              onClick={onBack}
              type="button"
            >
              ←
            </button>
            <span
              className="text-[14px] font-semibold tracking-[-0.015em] text-ink-primary"
              data-testid="slot-main-view-title"
            >
              {title}
            </span>
          </div>
        }
      />
      <SlotMount className="min-h-0 flex-1" mount={mount} />
    </div>
  )
}

interface TerminalTarget {
  threadId: string
  cwd: string
  title: string
  workspaceId?: string
  channelId?: string
}

/**
 * App Shell Inset (spec §4.8): 238px borderless
 * Project-First sidebar + full-width floating white sheet + on-demand
 * 380px right Inspector (Diff, Terminal, Activity, Team).
 */
export function WorkbenchShell() {
  return (
    <OverlayHost>
      <ShellContent />
    </OverlayHost>
  )
}

function ShellContent() {
  const compact = useContext(CompactChrome)
  const {
    stores,
    ui,
    nav,
    shellLayout,
    sidebarCollapsed,
    hydrated,
    t,
    locale,
    setLocale,
    theme,
    route,
    navigate,
    inspector,
    setInspector,
    bottomTerminal,
    toggleBottomTerminal,
    addBottomTerminalTab,
    selectBottomTerminalTab,
    closeBottomTerminalTab,
    hideBottomTerminal,
    commandMenuOpen,
    setCommandMenuOpen,
    daemonSwitcherOpen,
    setDaemonSwitcherOpen,
    toast,
  } = useApp()
  const daemon = useStore(stores.daemon)
  const workspaces = useStore(stores.workspace)
  const channels = useStore(stores.channel)
  const threads = useStore(stores.thread)
  const agents = useStore(stores.agent)
  const worktrees = useStore(stores.worktree)
  const gates = useStore(stores.gate)
  const fallbackMainView = useMemo(() => createStore<string | null>(null), [])
  const mainViewStore = nav?.mainView ?? fallbackMainView
  const slotMainViewId = useStore(mainViewStore)
  const setSlotMainViewId = useCallback(
    (id: string | null) => {
      mainViewStore.set(() => id)
    },
    [mainViewStore],
  )

  const [inspectorWidth, setInspectorWidth] = useState<number>(() =>
    readStoredInspectorWidth(),
  )
  const [inspectorDragging, setInspectorDragging] = useState(false)
  const [renderedInspector, setRenderedInspector] =
    useState<NonNullable<InspectorState> | null>(inspector)
  const [inspectorSettled, setInspectorSettled] = useState(inspector !== null)
  const inspectorSlotRef = useRef<HTMLDivElement>(null)
  const inspectorOpen = inspector !== null

  useEffect(() => {
    if (inspector !== null) {
      setRenderedInspector(inspector)
    }
  }, [inspector])

  useEffect(() => {
    const el = inspectorSlotRef.current
    const durationMs = el
      ? Number.parseFloat(getComputedStyle(el).transitionDuration) * 1000
      : 0
    const hasTransition = Number.isFinite(durationMs) && durationMs > 0

    if (inspectorOpen) {
      if (!hasTransition || !el) {
        setInspectorSettled(true)
        return
      }
      setInspectorSettled(false)
      let done = false
      const finish = () => {
        if (done) return
        done = true
        setInspectorSettled(true)
      }
      const onTransitionEnd = (event: TransitionEvent) => {
        if (event.target === el && event.propertyName === "width") {
          finish()
        }
      }
      el.addEventListener("transitionend", onTransitionEnd)
      const fallback = window.setTimeout(finish, Math.ceil(durationMs) + 60)
      return () => {
        el.removeEventListener("transitionend", onTransitionEnd)
        window.clearTimeout(fallback)
      }
    }

    setInspectorSettled(false)
    if (!hasTransition || !el) {
      setRenderedInspector(null)
      return
    }
    let done = false
    const finish = () => {
      if (done) return
      done = true
      setRenderedInspector(null)
    }
    const onTransitionEnd = (event: TransitionEvent) => {
      if (event.target === el && event.propertyName === "width") {
        finish()
      }
    }
    el.addEventListener("transitionend", onTransitionEnd)
    const fallback = window.setTimeout(finish, Math.ceil(durationMs) + 60)
    return () => {
      el.removeEventListener("transitionend", onTransitionEnd)
      window.clearTimeout(fallback)
    }
  }, [inspectorOpen])

  const activeInspector = inspector ?? renderedInspector

  const [createEntityModal, setCreateEntityModal] =
    useState<CreateEntityMode | null>(null)
  const [createProjectOpen, setCreateProjectOpen] = useState(false)
  const activeWorkspaceId = resolveActiveWorkspaceId(
    route,
    channels,
    workspaces,
  )
  // Remember the last skip across reconnects and visits to other endpoints.
  const [dismissedEndpoint, setDismissedEndpoint] = useState<string | null>(
    null,
  )
  const [previousGate, setGate] = useState<OnboardingGateState>({
    phase: "unconfigured",
  })
  const gate = onboardingGateReducer(previousGate, {
    type: "snapshot",
    endpointKey:
      daemon.state === "idle" ? null : (daemon.endpoint?.url ?? null),
    workspaceCount:
      daemon.state === "online" && hydrated ? workspaces.length : null,
    dismissedEndpoint:
      route?.kind === "settings-plugins" && route.restart
        ? route.restart.endpoint
        : dismissedEndpoint,
  })
  // Project the current snapshot before rendering so a live update cannot
  // briefly replace the wizard or show it on the wrong endpoint.
  // An idle client can retain its URL. Hide the wizard until reconnect
  // without losing the active step's latch for that same URL.
  if (
    gate !== previousGate &&
    !(
      daemon.state === "idle" &&
      previousGate.phase === "onboarding" &&
      previousGate.endpointKey === daemon.endpoint?.url
    )
  )
    setGate(gate)
  useEffect(() => {
    if (gate.phase === "unconfigured") setDaemonSwitcherOpen(true)
  }, [gate.phase, setDaemonSwitcherOpen])

  const lastRouteRef = useRef<MainRoute | null>(null)
  if (
    route !== null &&
    route.kind !== "needs-you" &&
    route.kind !== "sidebar-item" &&
    !isSettingsRoute(route)
  ) {
    lastRouteRef.current = route
  }

  // Auto-close the thread inspector when navigating into non-thread views
  // while leaving it open if the user clicks Open Diff within the same view.
  const prevRouteKindRef = useRef<MainRoute["kind"] | undefined>(route?.kind)
  useEffect(() => {
    const nextKind = route?.kind
    const prevKind = prevRouteKindRef.current
    prevRouteKindRef.current = nextKind
    if (
      nextKind !== undefined &&
      prevKind !== nextKind &&
      (nextKind === "agents" ||
        nextKind === "sidebar-item" ||
        nextKind === "start" ||
        nextKind === "tasks" ||
        nextKind === "needs-you" ||
        nextKind.startsWith("settings-"))
    ) {
      setInspector(null)
    }
  }, [route?.kind, setInspector])

  const fallbackRoute = useCallback((): MainRoute => {
    if (lastRouteRef.current) {
      return lastRouteRef.current
    }
    const firstWs = workspaces[0]
    if (firstWs) {
      const { mainChannel } = findWorkspaceChannels(channels, firstWs.id)
      if (mainChannel) {
        return {
          kind: "channel",
          channelId: mainChannel.id,
          threadId: mainRootThreadId(threads, mainChannel.id),
        }
      }
    }
    return { kind: "start", workspaceId: firstWs?.id }
  }, [channels, threads, workspaces])

  const mainViews = useUiSlots(ui, "mainView")
  const isThreadRoute = route?.kind === "channel" || route?.kind === "dm"
  const inspectorTabs = useUiSlots(ui, "inspectorTab")
  const [selectedInspector, setSelectedInspector] = useState<string | null>(
    null,
  )
  const pluginInspector = inspectorTabs.find(
    (tab) => tab.id === selectedInspector,
  )
  const sidebarItems = useUiSlots(ui, "sidebarItem")
  const sidebarItem =
    route?.kind === "sidebar-item"
      ? sidebarItems.find((item) => item.id === route.itemId)
      : undefined
  const panels = useUiSlots(ui, "settingsPanel")
  const settingsPanel =
    route?.kind === "settings-plugin-panel"
      ? panels.find((panel) => panel.id === route.panelId)
      : undefined

  const activeTerminalTarget = useMemo<TerminalTarget | null>(() => {
    if (route?.kind !== "channel" && route?.kind !== "dm") {
      return null
    }
    const channel = channels.find((ch) => ch.id === route.channelId)
    if (!channel) {
      return null
    }
    const channelThreads = threads
      .filter((candidate) => candidate.channelId === channel.id)
      .sort((a, b) => a.createdAt.localeCompare(b.createdAt))
    const thread =
      route.kind === "channel"
        ? (channelThreads.find(
            (candidate) => candidate.id === route.threadId,
          ) ??
          channelThreads
            .filter((candidate) => !isSubagentThread(candidate))
            .at(-1) ??
          channelThreads.at(-1))
        : ((route.threadId
            ? channelThreads.find(
                (candidate) => candidate.id === route.threadId,
              )
            : undefined) ?? channelThreads.at(-1))
    if (!thread) {
      return null
    }
    const workspace = workspaces.find((ws) => ws.id === channel.workspaceId)
    const worktree = thread.worktreeId
      ? worktrees.find((wt) => wt.id === thread.worktreeId)
      : undefined
    const cwd = worktree?.path ?? thread.repoPath ?? workspace?.rootPath
    if (!cwd) {
      return null
    }
    let title: string
    if (route.kind === "dm") {
      const dmAgent = agents.find((a) => a.id === channel.leadAgentId)
      title = dmAgent?.name ?? channel.name
    } else {
      const roomLabel = channel.name.trim() || t.mainThread
      const isChildOrNamedTask =
        thread.parentThreadId !== undefined ||
        (thread.title !== undefined &&
          thread.title.toLowerCase() !== "main" &&
          thread.title !== t.mainThread &&
          thread.title !== roomLabel)
      title = (isChildOrNamedTask ? thread.title : undefined) ?? roomLabel
    }
    return {
      threadId: thread.id,
      cwd,
      title,
      workspaceId: channel.workspaceId,
      channelId: channel.id,
    }
  }, [agents, channels, route, t.mainThread, threads, workspaces, worktrees])

  const handleToggleBottomTerminal = useCallback(() => {
    toggleBottomTerminal(activeTerminalTarget ?? undefined)
  }, [activeTerminalTarget, toggleBottomTerminal])

  const handleAddBottomTerminalTab = useCallback(() => {
    const fallbackTab = bottomTerminal.tabs.at(-1)
    const target: TerminalTarget | null =
      activeTerminalTarget ??
      (fallbackTab
        ? {
            threadId: fallbackTab.threadId,
            cwd: fallbackTab.cwd,
            title: fallbackTab.title,
            workspaceId: bottomTerminal.workspaceId,
            channelId: bottomTerminal.channelId,
          }
        : null)
    if (target) {
      addBottomTerminalTab(target)
    }
  }, [
    activeTerminalTarget,
    addBottomTerminalTab,
    bottomTerminal.channelId,
    bottomTerminal.tabs,
    bottomTerminal.workspaceId,
  ])

  const groupNav = locale === "zh-CN" ? "导航" : "Navigation"
  const groupAppearance = locale === "zh-CN" ? "外观" : "Appearance"

  const commandItems: CommandItem[] = [
    ...gates
      .filter((gate) => gate.status === "pending")
      .map((gate) => ({
        id: `gate:${gate.id}`,
        label: `${t.needsYou}: ${gate.title}`,
        group: t.needsYou,
        icon: <CmdIcon kind="inbox" />,
        run: () => navigate({ kind: "needs-you" }),
      })),
    ...mainViews.map((view) => ({
      id: `view:${view.id}`,
      label: view.title,
      group: groupNav,
      icon: <CmdIcon kind="tasks" />,
      run: () => setSlotMainViewId(view.id),
    })),
    {
      id: "nav:needs-you",
      label: t.needsYou,
      group: groupNav,
      icon: <CmdIcon kind="inbox" />,
      shortcut: ["G", "I"],
      run: () => navigate({ kind: "needs-you" }),
    },
    {
      id: "nav:tasks",
      label: t.tasks,
      group: groupNav,
      icon: <CmdIcon kind="tasks" />,
      shortcut: ["G", "T"],
      run: () => navigate({ kind: "tasks" }),
    },
    {
      id: "nav:new-conversation",
      label: t.newConversation,
      group: groupNav,
      icon: <CmdIcon kind="plus" />,
      run: () => navigate({ kind: "start", workspaceId: activeWorkspaceId }),
    },
    {
      id: "settings:roles",
      label: t.settingsRoles,
      group: groupNav,
      icon: <CmdIcon kind="agents" />,
      shortcut: ["G", "A"],
      run: () => navigate({ kind: "settings-roles" }),
    },
    ...(activeTerminalTarget || bottomTerminal.tabs.length > 0
      ? [
          {
            id: "panel:terminal",
            label: t.toggleTerminal,
            group: groupNav,
            icon: <CmdIcon kind="terminal" />,
            shortcut: ["⌃", "`"],
            run: () => handleToggleBottomTerminal(),
          },
        ]
      : []),
    {
      id: "create:project",
      label: t.newProject,
      group: t.create,
      icon: <CmdIcon kind="plus" />,
      run: () => setCreateProjectOpen(true),
    },
    {
      id: "create:channel",
      label: t.newChannel,
      group: t.create,
      icon: <CmdIcon kind="plus" />,
      run: () => setCreateEntityModal("channel"),
    },
    {
      id: "create:agent",
      label: t.newAgent,
      group: t.create,
      icon: <CmdIcon kind="plus" />,
      run: () => setCreateEntityModal("agent"),
    },
    {
      id: "theme:system",
      label: `${t.theme}: ${t.themeSystem}`,
      group: groupAppearance,
      icon: <CmdIcon kind="theme" />,
      run: () => theme.setMode("system"),
    },
    {
      id: "theme:light",
      label: `${t.theme}: ${t.themeLight}`,
      group: groupAppearance,
      icon: <CmdIcon kind="theme" />,
      run: () => theme.setMode("light"),
    },
    {
      id: "theme:dark",
      label: `${t.theme}: ${t.themeDark}`,
      group: groupAppearance,
      icon: <CmdIcon kind="theme" />,
      run: () => theme.setMode("dark"),
    },
    {
      id: "lang:zh-CN",
      label: `${t.language}: 简体中文`,
      group: groupAppearance,
      icon: <CmdIcon kind="globe" />,
      run: () => setLocale("zh-CN"),
    },
    {
      id: "lang:en",
      label: `${t.language}: English`,
      group: groupAppearance,
      icon: <CmdIcon kind="globe" />,
      run: () => setLocale("en"),
    },
    {
      id: "settings:preferences",
      label: t.preferences,
      group: t.settings,
      icon: <CmdIcon kind="settings" />,
      shortcut: ["⌘", ","],
      run: () => navigate({ kind: "settings-preferences" }),
    },
    {
      id: "settings:chat",
      label: t.settingsChat,
      group: t.settings,
      icon: <CmdIcon kind="settings" />,
      run: () => navigate({ kind: "settings-chat" }),
    },
    {
      id: "settings:notifications",
      label: t.settingsNotifications,
      group: t.settings,
      icon: <CmdIcon kind="settings" />,
      run: () => navigate({ kind: "settings-notifications" }),
    },
    {
      id: "settings:acp-agents",
      label: t.settingsAcpAgents,
      group: t.settings,
      icon: <CmdIcon kind="settings" />,
      run: () => navigate({ kind: "settings-acp-agents" }),
    },
    {
      id: "settings:workspaces",
      label: t.workspaces,
      group: t.settings,
      icon: <CmdIcon kind="settings" />,
      run: () => navigate({ kind: "settings-workspaces" }),
    },
    {
      id: "settings:permissions",
      label: t.permissions,
      group: t.settings,
      icon: <CmdIcon kind="shield" />,
      run: () => navigate({ kind: "settings-permissions" }),
    },
    {
      id: "settings:plugins",
      label: t.pluginsAndMcp,
      group: t.settings,
      icon: <CmdIcon kind="settings" />,
      run: () => navigate({ kind: "settings-plugins" }),
    },
    {
      id: "settings:mcp",
      label: t.mcpServers,
      group: t.settings,
      icon: <CmdIcon kind="settings" />,
      run: () => navigate({ kind: "settings-mcp" }),
    },
    {
      id: "settings:daemon",
      label: t.daemon,
      group: t.settings,
      icon: <CmdIcon kind="server" />,
      run: () => navigate({ kind: "settings-daemon" }),
    },
    {
      id: "daemon:switch",
      label: t.daemonSwitch,
      subtitle: daemon.endpoint?.label,
      group: t.settings,
      icon: <CmdIcon kind="server" />,
      run: () => setDaemonSwitcherOpen(true),
    },
  ]

  // ⌘K / Ctrl+K opens the command palette; Ctrl+` and ⌘J / Ctrl+J toggle
  // the bottom terminal drawer on channel/dm views (or close when open).
  useEffect(() => {
    function onKey(event: KeyboardEvent) {
      if (
        event.isComposing ||
        event.keyCode === 229 ||
        event.key === "Process"
      ) {
        return
      }
      if ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === "k") {
        event.preventDefault()
        setCommandMenuOpen(!commandMenuOpen)
        return
      }
      const isCtrlBacktick =
        event.ctrlKey &&
        !event.metaKey &&
        !event.altKey &&
        (event.key === "`" || event.code === "Backquote")
      const isModJ =
        (event.metaKey || event.ctrlKey) &&
        !event.altKey &&
        !event.shiftKey &&
        event.key.toLowerCase() === "j"
      if (
        (isCtrlBacktick || isModJ) &&
        (bottomTerminal.tabs.length > 0 || activeTerminalTarget !== null)
      ) {
        event.preventDefault()
        handleToggleBottomTerminal()
      }
    }
    window.addEventListener("keydown", onKey)
    return () => {
      window.removeEventListener("keydown", onKey)
    }
  }, [
    activeTerminalTarget,
    bottomTerminal.tabs.length,
    commandMenuOpen,
    handleToggleBottomTerminal,
    setCommandMenuOpen,
  ])

  const slotMainView = mainViews.find((view) => view.id === slotMainViewId)

  if (gate.phase === "onboarding") {
    return (
      <>
        <OnboardingView
          onComplete={() =>
            setGate((current) =>
              onboardingGateReducer(current, {
                type: "complete",
                endpointKey: gate.endpointKey,
              }),
            )
          }
          onSkip={() => {
            setDismissedEndpoint(gate.endpointKey)
            setGate((current) =>
              onboardingGateReducer(current, {
                type: "dismiss",
                endpointKey: gate.endpointKey,
              }),
            )
          }}
        />
        {daemonSwitcherOpen ? (
          <DaemonSwitcher onClose={() => setDaemonSwitcherOpen(false)} />
        ) : null}
        <Toaster controller={toast} />
      </>
    )
  }

  return (
    <div className="relative flex h-screen overflow-hidden bg-canvas">
      <Sidebar
        collapsed={sidebarCollapsed}
        onBackToApp={() => navigate(fallbackRoute())}
        onOpenCreateProject={() => setCreateProjectOpen(true)}
      />
      <div
        className={
          compact
            ? "flex min-w-0 flex-1"
            : `panel-slide-x flex min-w-0 flex-1 py-2 pr-2 ${sidebarCollapsed ? "pl-2" : "pl-0"}`
        }
      >
        <main
          className={
            compact
              ? "flex min-w-0 flex-1 flex-col overflow-hidden bg-canvas"
              : "flex min-w-0 flex-1 flex-col overflow-hidden rounded-[var(--r-sheet)] bg-surface shadow-sheet"
          }
        >
          {compact ? (
            <header
              className={`mt-2 flex h-[46px] shrink-0 items-center border-b border-hairline bg-canvas ${
                isMacDesktop() ? "app-drag" : ""
              } ${isMacDesktop() && sidebarCollapsed ? "pl-[76px]" : "pl-4"}`}
              data-testid="compact-chrome-bar"
            >
              {sidebarCollapsed ? (
                <button
                  aria-label={t.sidebarExpand}
                  className="app-no-drag inline-flex h-8 w-8 shrink-0 cursor-pointer items-center justify-center rounded-[var(--r-sm)] text-ink-primary/80 transition-colors hover:bg-hover hover:text-ink-primary"
                  data-testid="sidebar-toggle"
                  onClick={() => shellLayout?.toggleSidebar()}
                  title={t.sidebarExpand}
                  type="button"
                >
                  <PanelLeft aria-hidden size={16} strokeWidth={1.75} />
                </button>
              ) : null}
            </header>
          ) : null}
          <div
            className={
              compact
                ? "hidden"
                : "flex min-h-0 flex-1 flex-col overflow-hidden"
            }
          >
            {slotMainView ? (
              <SlotMainView
                mount={slotMainView.mount}
                onBack={() => setSlotMainViewId(null)}
                title={slotMainView.getLabel?.() ?? slotMainView.title}
              />
            ) : sidebarItem?.mount ? (
              <SlotMainView
                key={sidebarItem.id}
                mount={sidebarItem.mount}
                onBack={() => navigate(fallbackRoute())}
                title={sidebarItem.getLabel?.() ?? sidebarItem.title}
              />
            ) : settingsPanel ? (
              <SettingsPage
                layout="wide"
                id={`settings-plugin-panel-${settingsPanel.id}`}
                title={settingsPanel.getLabel?.() ?? settingsPanel.title}
              >
                <SlotMount key={settingsPanel.id} mount={settingsPanel.mount} />
              </SettingsPage>
            ) : route?.kind === "settings-plugin-panel" ? (
              <SettingsPluginsView
                key={daemon.endpoint?.url}
                initialTab="plugins"
              />
            ) : route?.kind === "needs-you" ? (
              <NeedsYouInbox onClose={() => navigate(fallbackRoute())} />
            ) : route?.kind === "tasks" ? (
              <TasksBoardView />
            ) : route?.kind === "start" ||
              (route === null && workspaces.length > 0) ? (
              <StartPageView
                workspaceId={
                  route?.kind === "start"
                    ? route.workspaceId
                    : workspaces[0]?.id
                }
                onOpenCreateProject={() => setCreateProjectOpen(true)}
              />
            ) : route?.kind === "agents" || route?.kind === "settings-roles" ? (
              <SettingsRolesView />
            ) : route?.kind === "dm" ? (
              <DmView
                channelId={route.channelId}
                onOpenCreateThread={(workspaceId) =>
                  navigate({ kind: "start", workspaceId })
                }
                threadId={route.threadId}
              />
            ) : route?.kind === "channel" ? (
              <ChannelThreadView
                channelId={route.channelId}
                onOpenCreateThread={(workspaceId) =>
                  navigate({ kind: "start", workspaceId })
                }
                threadId={route.threadId}
              />
            ) : route?.kind === "settings-preferences" ? (
              <SettingsPreferencesView />
            ) : route?.kind === "settings-acp-agents" ? (
              <SettingsAcpAgentsView />
            ) : route?.kind === "settings-notifications" ? (
              <SettingsNotificationsView />
            ) : route?.kind === "settings-chat" ? (
              <SettingsChatView />
            ) : route?.kind === "settings-workspaces" ? (
              <SettingsWorkspacesView />
            ) : route?.kind === "settings-permissions" ? (
              <SettingsPermissionsView />
            ) : route?.kind === "settings-daemon" ? (
              <SettingsDaemonView />
            ) : route?.kind === "settings-mcp" ? (
              <SettingsPluginsView
                key={daemon.endpoint?.url}
                initialTab="mcp"
              />
            ) : route?.kind === "settings-plugins" ? (
              <SettingsPluginsView
                key={daemon.endpoint?.url}
                restart={route.restart}
                initialTab={
                  route.restart?.pluginsTab ?? route.initialTab ?? "plugins"
                }
              />
            ) : (
              <>
                <SheetHeader
                  left={
                    <span className="text-[14px] font-semibold tracking-[-0.015em] text-ink-primary">
                      {t.appName}
                    </span>
                  }
                />
                <div className="flex flex-1 items-center justify-center text-[13px] text-ink-muted">
                  {t.emptyChannel}
                </div>
              </>
            )}
          </div>
          <div
            className={isThreadRoute ? "contents" : "hidden"}
            inert={!isThreadRoute}
          >
            <BottomTerminalDrawer
              onAddTab={handleAddBottomTerminalTab}
              onCloseTab={closeBottomTerminalTab}
              onHide={hideBottomTerminal}
              onSelectTab={selectBottomTerminalTab}
              state={bottomTerminal}
            />
          </div>
        </main>
        {!compact && inspector === null && inspectorTabs.length > 0 ? (
          <>
            {pluginInspector && (
              <SlotMount
                key={pluginInspector.id}
                className="ml-2 w-[380px] overflow-auto rounded-[var(--r-sheet)] bg-surface pt-[46px] shadow-sheet"
                mount={pluginInspector.mount}
              />
            )}
            <div className="ml-2 flex w-[52px] flex-col gap-1 pt-[46px]">
              {inspectorTabs.map((tab) => {
                const label = tab.getLabel?.() ?? tab.title
                return (
                  <Button
                    variant="ghost"
                    size="icon"
                    key={tab.id}
                    aria-label={label}
                    aria-pressed={selectedInspector === tab.id}
                    onClick={() =>
                      setSelectedInspector((current) =>
                        current === tab.id ? null : tab.id,
                      )
                    }
                    title={label}
                  >
                    {tab.iconMount ? (
                      <SlotMount inline mount={tab.iconMount} />
                    ) : (
                      label.slice(0, 2)
                    )}
                  </Button>
                )
              })}
            </div>
          </>
        ) : null}
        <div
          aria-hidden={!inspectorOpen || undefined}
          className={`${inspectorDragging ? "transition-none select-none" : "panel-slide-x"} flex h-full shrink-0 ${
            inspectorOpen
              ? inspectorSettled
                ? "ml-2 overflow-visible opacity-100"
                : "ml-2 overflow-x-clip overflow-y-visible opacity-100"
              : activeInspector !== null
                ? "pointer-events-none ml-0 overflow-x-clip overflow-y-visible opacity-0"
                : "pointer-events-none ml-0 overflow-hidden opacity-0"
          }`}
          data-collapsed={inspectorOpen ? "false" : "true"}
          data-testid="inspector-slot"
          inert={!inspectorOpen || undefined}
          ref={inspectorSlotRef}
          style={{ width: inspectorOpen ? `${inspectorWidth}px` : 0 }}
        >
          {activeInspector !== null ? (
            <ResizableInspector
              inspector={activeInspector}
              onClose={() => setInspector(null)}
              onDraggingChange={setInspectorDragging}
              onWidthChange={setInspectorWidth}
            />
          ) : null}
        </div>
      </div>
      <RightEdgeChrome onBackToApp={() => navigate(fallbackRoute())} />
      <CommandMenu
        emptyText={t.noMatches}
        footerLeft={t.tabToJump}
        footerRight={`⌘ K ${t.toOpen}`}
        items={commandItems}
        onClose={() => setCommandMenuOpen(false)}
        open={commandMenuOpen}
        placeholder={t.search}
      />
      <Toaster controller={toast} />
      {daemonSwitcherOpen ? (
        <DaemonSwitcher onClose={() => setDaemonSwitcherOpen(false)} />
      ) : null}
      {createProjectOpen ? (
        <CreateProjectModal onClose={() => setCreateProjectOpen(false)} />
      ) : null}

      {createEntityModal ? (
        <CreateEntityModal
          mode={createEntityModal}
          onClose={() => setCreateEntityModal(null)}
        />
      ) : null}
    </div>
  )
}
