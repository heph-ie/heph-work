import { isProjectWorkspace } from "@heph/protocol"
import {
  CheckSquare,
  Clock,
  Files,
  GitCompare,
  Globe,
  PanelLeft,
  Plus,
  Server,
  Settings,
  Sun,
} from "lucide-react"
import {
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
} from "react"
import {
  type MainRoute,
  useApp,
  usePluginInspector,
  useWorkbenchSnapshot,
} from "../app-context.js"
import type { UiMount } from "../client-kernel.js"
import { BottomPanels } from "../components/BottomPanels.js"
import {
  CreateEntityModal,
  type CreateEntityMode,
} from "../components/CreateEntityModal.js"
import { CreateProjectModal } from "../components/CreateProjectModal.js"
import { GlobalSearchModal } from "../components/GlobalSearchModal.js"
import { NeedsYouInbox } from "../components/NeedsYouInbox.js"
import { CompactChrome, OverlayHost } from "../components/OverlayHost.js"
import {
  ResizableInspector,
  readStoredInspectorWidth,
} from "../components/ResizableInspector.js"
import { RightEdgeChrome } from "../components/RightEdgeChrome.js"
import { SettingsPage } from "../components/SettingsPage.js"
import { SheetHeader } from "../components/SheetHeader.js"
import { Sidebar } from "../components/Sidebar.js"
import { SlotMount } from "../components/SlotMount.js"
import { useStore, useUiSlots } from "../hooks.js"
import { dictionaryFor } from "../i18n/index.js"
import { isMacDesktop } from "../lib/desktop.js"
import { isImeCompositionKey } from "../lib/ime.js"
import { useNotifications } from "../lib/notifications.js"
import {
  findWorkspaceChannels,
  isSettingsRoute,
  mainRootThreadId,
  resolveActiveWorkspaceId,
} from "../lib/project-helpers.js"
import { HEPH_OPEN_WORKSPACE_FILE_EVENT } from "../lib/ui-events.js"
import {
  type OnboardingGateState,
  onboardingGateReducer,
} from "../lib/ui-lifecycles.js"
import type { CommandItem } from "../primitives/CommandMenu.js"
import { Toaster } from "../primitives/Toaster.js"
import { createStore } from "../stores.js"
import { ChannelThreadView } from "./ChannelThreadView.js"
import { OnboardingView } from "./OnboardingView.js"
import { SettingsAcpAgentsView } from "./SettingsAcpAgentsView.js"
import { SettingsAgentsView } from "./SettingsAgentsView.js"
import {
  DaemonConnectionForm,
  SettingsDaemonView,
} from "./SettingsDaemonView.js"
import { SettingsPluginsView } from "./SettingsPluginsView.js"
import { SettingsPreferencesView } from "./SettingsPreferencesView.js"
import { SettingsWorkspacesView } from "./SettingsWorkspacesView.js"
import { StartPageView } from "./StartPageView.js"

function CmdIcon({ kind }: { kind: string }) {
  switch (kind) {
    case "inbox":
      return <Clock aria-hidden size={14} strokeWidth={1.75} />
    case "view":
      return <CheckSquare aria-hidden size={14} strokeWidth={1.75} />
    case "plus":
      return <Plus aria-hidden size={14} strokeWidth={1.75} />
    case "theme":
      return <Sun aria-hidden size={14} strokeWidth={1.75} />
    case "globe":
      return <Globe aria-hidden size={14} strokeWidth={1.75} />
    case "server":
      return <Server aria-hidden size={14} strokeWidth={1.75} />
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

/**
 * App Shell Inset (spec §4.8): 238px borderless
 * Project-First sidebar + full-width floating white sheet + on-demand
 * resizable right Inspector (Changes, Files, Subagent).
 */
export function WorkbenchShell() {
  return (
    <OverlayHost>
      <ShellContent />
    </OverlayHost>
  )
}

function ShellContent() {
  useNotifications()
  const compact = useContext(CompactChrome)
  const {
    stores,
    ui,
    nav,
    shellLayout,
    sidebarCollapsed,
    hydrated,
    t,
    setLocale,
    theme,
    route,
    navigate,
    inspector,
    setInspector,
    openFiles,
    commandMenuOpen,
    setCommandMenuOpen,
    toast,
  } = useApp()
  const daemon = useStore(stores.daemon)
  const workspaces = useStore(stores.workspace)
  const firstProject = workspaces.find(isProjectWorkspace)
  const agents = useStore(stores.agent)
  const channels = useStore(stores.channel)
  const threads = useStore(stores.thread)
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
  const pluginInspector = usePluginInspector()
  const currentInspector = useMemo(
    () =>
      inspector || pluginInspector ? { inspector, pluginInspector } : null,
    [inspector, pluginInspector],
  )
  const [renderedInspector, setRenderedInspector] = useState(currentInspector)
  const inspectorOpen = currentInspector !== null
  const [inspectorSettled, setInspectorSettled] = useState(inspectorOpen)
  const scrollRef = useRef<{ scrollToEntry(id: string): void }>(null)
  const inspectorSlotRef = useRef<HTMLDivElement>(null)
  useEffect(() => {
    if (currentInspector) setRenderedInspector(currentInspector)
  }, [currentInspector])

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

  const activeInspector = currentInspector ?? renderedInspector

  const [createEntityModal, setCreateEntityModal] =
    useState<CreateEntityMode | null>(null)
  const [createProjectOpen, setCreateProjectOpen] = useState(false)
  const activeWorkspaceId = resolveActiveWorkspaceId(
    route,
    channels,
    workspaces,
  )
  // Another client may archive the Bot or remove its Home during a
  // conversation. Also handle a missed deletion after snapshot replacement.
  const homeChannel = useRef<string | undefined>(undefined)
  useEffect(() => {
    if (!hydrated || route?.kind !== "channel") {
      homeChannel.current = undefined
      return
    }
    const channel = channels.find((c) => c.id === route.channelId)
    const home = workspaces.find(
      (w) => w.id === channel?.workspaceId && w.kind === "bot_home",
    )
    const removed = homeChannel.current === route.channelId && !home
    homeChannel.current = home ? route.channelId : undefined
    if (
      removed ||
      (home && !agents.some((a) => a.id === home.botAgentId && !a.archivedAt))
    )
      navigate({ kind: "start" })
  }, [agents, channels, hydrated, navigate, route, workspaces])
  const activeProjectId =
    workspaces.find(
      (ws) => ws.id === activeWorkspaceId && isProjectWorkspace(ws),
    )?.id ?? firstProject?.id
  useEffect(() => {
    function openFile(path: string, line?: number) {
      const current = route?.kind === "channel" ? route : undefined
      if (!activeWorkspaceId || !path) return
      openFiles({
        filePath: path,
        workspaceId: activeWorkspaceId,
        channelId: current?.channelId,
        threadId: current?.threadId,
        line,
      })
    }
    function onFileEvent({
      detail,
    }: WindowEventMap[typeof HEPH_OPEN_WORKSPACE_FILE_EVENT]) {
      openFile(detail.path, detail.line)
    }
    const dispose = ui?.actions.register("workspace.openFile", (payload) => {
      if (typeof payload === "string") openFile(payload)
      else if (
        payload &&
        typeof payload === "object" &&
        "path" in payload &&
        typeof payload.path === "string"
      )
        openFile(
          payload.path,
          "line" in payload && typeof payload.line === "number"
            ? payload.line
            : undefined,
        )
    })
    window.addEventListener(HEPH_OPEN_WORKSPACE_FILE_EVENT, onFileEvent)
    return () => {
      dispose?.()
      window.removeEventListener(HEPH_OPEN_WORKSPACE_FILE_EVENT, onFileEvent)
    }
  }, [activeWorkspaceId, route, openFiles, ui])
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
      (nextKind === "sidebar-item" ||
        nextKind === "start" ||
        nextKind === "needs-you" ||
        nextKind.startsWith("settings-"))
    ) {
      setInspector(null)
    }
  }, [route?.kind, setInspector])

  const fallbackRoute = useCallback((): MainRoute => {
    const previous = lastRouteRef.current
    if (
      previous &&
      (previous.kind !== "channel" ||
        channels.some((ch) => ch.id === previous.channelId))
    ) {
      return previous
    }
    const firstWs = firstProject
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
  }, [channels, threads, firstProject])

  const mainViews = useUiSlots(ui, "mainView")
  const isThreadRoute = route?.kind === "channel"
  const snapshot = useWorkbenchSnapshot()
  const commands = useUiSlots(ui, "command")
  const bindings = useUiSlots(ui, "keybinding")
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

  useEffect(
    () =>
      ui?.actions.register("diff.open", (payload) =>
        ui.inspector.openTab(
          "diff",
          payload as Record<string, unknown> | undefined,
        ),
      ),
    [ui],
  )

  const { groupNav, groupAppearance } = t.globalSearch

  const [fileMode, setFileMode] = useState(false)
  const worktrees = useStore(stores.worktree)
  const current = route?.kind === "channel" ? route : undefined
  const thread = threads.find((item) => item.id === current?.threadId)
  const inspectorParams = {
    workspaceId: activeWorkspaceId,
    channelId: current?.channelId,
    threadId: current?.threadId,
    worktreePath:
      worktrees.find((item) => item.id === thread?.worktreeId)?.path ??
      thread?.repoPath ??
      workspaces.find((item) => item.id === activeWorkspaceId)?.rootPath,
  }
  const commandItems: CommandItem[] = [
    ...commands
      .filter((cmd) => !cmd.when || (snapshot && cmd.when(snapshot)))
      .map((cmd) => ({
        id: `plugin:${cmd.id}`,
        label: cmd.label,
        subtitle: cmd.description,
        keywords: cmd.keywords,
        shortcut: cmd.shortcut?.split("+"),
        run: cmd.run,
      })),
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
      icon: <CmdIcon kind="view" />,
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
      id: "nav:new-conversation",
      label: t.newThread,
      group: groupNav,
      icon: <CmdIcon kind="plus" />,
      run: () => navigate({ kind: "start", workspaceId: activeProjectId }),
    },
    {
      id: "create:project",
      label: t.newProject,
      group: t.create,
      icon: <CmdIcon kind="plus" />,
      run: () => setCreateProjectOpen(true),
    },
    {
      id: "nav:diff",
      label: t.openDiff,
      icon: <GitCompare size={14} />,
      run: () => ui?.inspector.openTab("diff", inspectorParams),
    },
    {
      id: "nav:files",
      label: t.globalSearch.openFiles,
      icon: <Files size={14} />,
      run: () => ui?.inspector.openTab("files", inspectorParams),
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
      label: `${t.language}: ${dictionaryFor("zh-CN").languageName}`,
      group: groupAppearance,
      icon: <CmdIcon kind="globe" />,
      run: () => setLocale("zh-CN"),
    },
    {
      id: "lang:en",
      label: `${t.language}: ${dictionaryFor("en").languageName}`,
      group: groupAppearance,
      icon: <CmdIcon kind="globe" />,
      run: () => setLocale("en"),
    },
    {
      id: "settings:preferences",
      label: t.settings,
      subtitle: t.generalAppearance,
      group: t.settings,
      icon: <CmdIcon kind="settings" />,
      shortcut: ["⌘", ","],
      run: () => navigate({ kind: "settings-preferences" }),
    },
    {
      id: "settings:acp-agents",
      label: t.agentsPermissions,
      group: t.settings,
      icon: <CmdIcon kind="settings" />,
      run: () => navigate({ kind: "settings-acp-agents" }),
    },
    {
      id: "settings:agents",
      label: t.agents,
      group: t.settings,
      icon: <CmdIcon kind="settings" />,
      run: () => navigate({ kind: "settings-agents" }),
    },
    {
      id: "settings:workspaces",
      label: t.workspaces,
      group: t.settings,
      icon: <CmdIcon kind="settings" />,
      run: () => navigate({ kind: "settings-workspaces" }),
    },
    {
      id: "settings:plugins",
      label: t.pluginsMcp,
      group: t.settings,
      icon: <CmdIcon kind="settings" />,
      run: () => navigate({ kind: "settings-plugins" }),
    },
    {
      id: "settings:daemon",
      label: t.system,
      group: t.settings,
      icon: <CmdIcon kind="server" />,
      run: () => navigate({ kind: "settings-daemon" }),
    },
  ]

  useEffect(() => {
    function onKey(event: KeyboardEvent) {
      if (isImeCompositionKey(event)) return
      const key = event.key.toLowerCase()
      if (
        (event.metaKey || event.ctrlKey) &&
        !event.altKey &&
        !event.shiftKey &&
        (key === "k" || key === "p")
      ) {
        event.preventDefault()
        setFileMode(key === "p")
        setCommandMenuOpen(true)
        return
      }
      if (commandMenuOpen) return
      const editing =
        event.target instanceof Element &&
        event.target.closest(
          'input,textarea,select,[contenteditable]:not([contenteditable="false"]),[role="textbox"]',
        )
      const binding = bindings.find(
        (item) =>
          (item.when !== "thread" || isThreadRoute) &&
          (!editing || item.allowInInput) &&
          matchesChord(event, item.chord),
      )
      if (binding && !event.defaultPrevented) {
        event.preventDefault()
        void binding.run()
      }
    }
    window.addEventListener("keydown", onKey)
    return () => {
      window.removeEventListener("keydown", onKey)
    }
  }, [commandMenuOpen, bindings, isThreadRoute, setCommandMenuOpen])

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
                id={`settings-plugin-panel-${settingsPanel.id}`}
                title={
                  <span className="flex min-w-0 items-center gap-2">
                    <button
                      type="button"
                      className="shrink-0 cursor-pointer text-ink-muted hover:text-ink-primary"
                      onClick={() => navigate({ kind: "settings-plugins" })}
                    >
                      {t.pluginsMcp}
                    </button>
                    <span aria-hidden="true" className="text-ink-muted">
                      /
                    </span>
                    <span className="truncate">
                      {settingsPanel.getLabel?.() ?? settingsPanel.title}
                    </span>
                  </span>
                }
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
            ) : route?.kind === "start" ||
              (route === null && workspaces.length > 0) ? (
              <StartPageView
                workspaceId={
                  route?.kind === "start" ? route.workspaceId : firstProject?.id
                }
                onOpenCreateProject={() => setCreateProjectOpen(true)}
              />
            ) : route?.kind === "channel" ? (
              <ChannelThreadView
                scrollRef={scrollRef}
                channelId={route.channelId}
                onOpenCreateThread={(workspaceId) =>
                  navigate({ kind: "start", workspaceId })
                }
                threadId={route.threadId}
              />
            ) : route?.kind === "settings-preferences" ? (
              <SettingsPreferencesView />
            ) : route?.kind === "settings-agents" ? (
              <SettingsAgentsView />
            ) : route?.kind === "settings-acp-agents" ? (
              <SettingsAcpAgentsView />
            ) : route?.kind === "settings-workspaces" ? (
              <SettingsWorkspacesView />
            ) : route?.kind === "settings-daemon" ? (
              <SettingsDaemonView />
            ) : route?.kind === "settings-plugins" ? (
              <SettingsPluginsView
                key={JSON.stringify([daemon.endpoint?.url, route.initialTab])}
                restart={route.restart}
                initialTab={
                  route.restart?.pluginsTab ?? route.initialTab ?? "plugins"
                }
              />
            ) : (
              <>
                <SheetHeader
                  hideConnectBanner={gate.phase === "unconfigured"}
                  left={
                    <span className="text-[14px] font-semibold tracking-[-0.015em] text-ink-primary">
                      {t.appName}
                    </span>
                  }
                />
                <div className="flex flex-1 items-center justify-center text-[13px] text-ink-muted">
                  {gate.phase === "unconfigured" ? (
                    <DaemonConnectionForm />
                  ) : (
                    t.emptyChannel
                  )}
                </div>
              </>
            )}
          </div>
          <BottomPanels isThreadRoute={isThreadRoute} />
        </main>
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
              onJump={(id) => scrollRef.current?.scrollToEntry(id)}
              inspector={activeInspector.inspector}
              pluginInspector={activeInspector.pluginInspector}
              onClose={() => setInspector(null)}
              onDraggingChange={setInspectorDragging}
              onWidthChange={setInspectorWidth}
            />
          ) : null}
        </div>
      </div>
      <RightEdgeChrome onBackToApp={() => navigate(fallbackRoute())} />
      {commandMenuOpen && (
        <GlobalSearchModal
          activeWorkspaceId={activeWorkspaceId}
          key={String(fileMode)}
          initialValue={fileMode ? "# " : ""}
          items={commandItems}
          onClose={() => {
            setCommandMenuOpen(false)
            setFileMode(false)
          }}
        />
      )}
      <Toaster controller={toast} />
      {createProjectOpen ? (
        <CreateProjectModal onClose={() => setCreateProjectOpen(false)} />
      ) : null}

      {createEntityModal ? (
        <CreateEntityModal
          workspaceId={activeProjectId}
          mode={createEntityModal}
          onClose={() => setCreateEntityModal(null)}
        />
      ) : null}
    </div>
  )
}

function matchesChord(event: KeyboardEvent, chord: string) {
  const parts = chord
    .toLowerCase()
    .split("+")
    .map((part) => part.trim())
  const key = parts.pop()
  if (key !== event.key.toLowerCase() && key !== event.code?.toLowerCase())
    return false
  const modifiers = new Set(
    parts.map((part) =>
      part === "ctrl" ? "control" : part === "cmd" ? "meta" : part,
    ),
  )
  if (modifiers.delete("mod")) modifiers.add(event.metaKey ? "meta" : "control")
  for (const [name, pressed] of Object.entries({
    control: event.ctrlKey,
    meta: event.metaKey,
    shift: event.shiftKey,
    alt: event.altKey,
  })) {
    if (modifiers.delete(name) !== pressed) return false
  }
  return modifiers.size === 0
}
