import { PanelRight, Settings } from "lucide-react"
import {
  useContext,
  useLayoutEffect,
  useRef,
  useSyncExternalStore,
} from "react"
import {
  useApp,
  usePluginInspector,
  useWorkbenchSnapshot,
} from "../app-context.js"
import { useStore, useUiSlots } from "../hooks.js"
import { isSubagentThread } from "../lib/project-helpers.js"
import { resolveInspectorTab } from "../lib/resource-registry.js"
import { Button } from "../primitives/Button.js"
import { CompactChrome } from "./OverlayHost.js"
import { SlotMount } from "./SlotMount.js"

const noSubscription = () => () => {}
const noPanel = () => null

/**
 * Persistent top-right utility chrome (plugin actions, Inspector, Settings) pinned to the outer
 * `WorkbenchShell` so buttons never jump or remount when the right Inspector
 * opens or closes.
 */
export function RightEdgeChrome({ onBackToApp }: { onBackToApp: () => void }) {
  const {
    stores,
    ui,
    t,
    route,
    navigate,
    sidebarMode,
    hydrated,
    inspector,
    setInspector,
    lastInspectorKind,
  } = useApp()
  const compact = useContext(CompactChrome)

  const snapshot = useWorkbenchSnapshot()
  const edgeActions = useUiSlots(ui, "rightEdgeAction").filter(
    (action) => !action.isVisible || (snapshot && action.isVisible(snapshot)),
  )
  const tabs = useUiSlots(ui, "inspectorTab").filter(
    (tab) => !tab.isVisible || (snapshot && tab.isVisible(snapshot)),
  )
  const firstTab = tabs.find((tab) => tab.canOpen?.("") !== false)
  const pluginInspector = usePluginInspector()
  // getActive() may read panel state changed outside React by a keybinding.
  useSyncExternalStore(
    ui?.bottomPanel.subscribe ?? noSubscription,
    ui?.bottomPanel.getState ?? noPanel,
  )
  const inspectorOpen = inspector !== null || pluginInspector !== null
  const daemon = useStore(stores.daemon)
  const workspaces = useStore(stores.workspace)
  const channels = useStore(stores.channel)
  const threads = useStore(stores.thread)
  const tasks = useStore(stores.delegatedTask)
  const agents = useStore(stores.agent)
  const worktrees = useStore(stores.worktree)

  const isThreadRoute = route?.kind === "channel"
  const channel = isThreadRoute
    ? channels.find((ch) => ch.id === route.channelId)
    : undefined
  const channelThreads = channel
    ? threads
        .filter((candidate) => candidate.channelId === channel.id)
        .sort((a, b) => a.createdAt.localeCompare(b.createdAt))
    : []
  const visibleChannelThreads = channelThreads.filter(
    (candidate) => !isSubagentThread(candidate),
  )
  const thread =
    route?.kind === "channel"
      ? (channelThreads.find((candidate) => candidate.id === route.threadId) ??
        visibleChannelThreads.at(-1) ??
        channelThreads.at(-1))
      : undefined

  const activeThreadId = thread?.id
  const workspace = channel
    ? workspaces.find((ws) => ws.id === channel.workspaceId)
    : undefined
  const worktree = thread?.worktreeId
    ? worktrees.find((wt) => wt.id === thread.worktreeId)
    : undefined
  const inspectPath = worktree?.path ?? thread?.repoPath ?? workspace?.rootPath
  const workspaceId = channel?.workspaceId
  const channelId = channel?.id

  let inspectorTitle = ""
  if (channel && thread) {
    if (channel.kind === "dm") {
      const dmAgent = agents.find((a) => a.id === channel.leadAgentId)
      inspectorTitle = dmAgent?.name ?? channel.name
    } else {
      const roomLabel = channel.name.trim() || t.mainThread
      const isChildOrNamedTask =
        thread.parentThreadId !== undefined ||
        (thread.title !== undefined &&
          thread.title.toLowerCase() !== "main" &&
          thread.title !== t.mainThread &&
          thread.title !== roomLabel)
      inspectorTitle =
        (isChildOrNamedTask ? thread.title : undefined) ?? roomLabel
    }
  }

  const subagent = activeThreadId
    ? tasks
        .filter((task) => task.parentThreadId === activeThreadId)
        .sort((a, b) => b.createdAt.localeCompare(a.createdAt))[0]
    : undefined
  const showInspectorToggle = inspectorOpen || !!firstTab || !!subagent
  const chrome = useRef<HTMLDivElement>(null)
  const extraButtons = compact
    ? 0
    : edgeActions.length + Number(!isThreadRoute && showInspectorToggle)
  useLayoutEffect(() => {
    const shell = chrome.current?.parentElement
    if (!shell || !extraButtons) return
    // Each additional icon occupies 32px plus the 4px flex gap.
    shell.style.setProperty("--heph-edge-extra", `${extraButtons * 36}px`)
    return () => {
      shell.style.removeProperty("--heph-edge-extra")
    }
  }, [extraButtons])
  const daemonAlert =
    daemon.state === "offline" || daemon.state === "auth_failed"

  function handleToggleInspector() {
    if (inspectorOpen) {
      setInspector(null)
      return
    }
    const tab =
      (lastInspectorKind && resolveInspectorTab(tabs, "", lastInspectorKind)) ||
      firstTab
    if (tab) {
      ui?.inspector.openTab(tab.kind || tab.id, {
        workspaceId,
        channelId,
        threadId: activeThreadId,
        worktreePath: inspectPath,
        title: inspectorTitle,
      })
    } else if (subagent) {
      setInspector({
        kind: "subagent",
        taskId: subagent.id,
        childThreadId: subagent.childThreadId,
        parentThreadId: subagent.parentThreadId,
        title: subagent.title,
        workspaceId: subagent.workspaceId,
        channelId,
      })
    }
  }

  function handleToggleSettings() {
    if (sidebarMode === "settings") {
      onBackToApp()
      return
    }
    navigate({ kind: "settings-preferences" })
  }

  return (
    <div
      className="app-no-drag pointer-events-auto absolute right-[16px] top-[8px] z-30 flex h-[46px] items-center gap-1"
      ref={chrome}
      data-testid="right-edge-chrome"
    >
      {!compact &&
        edgeActions.map((action) => {
          const label = action.getLabel?.() ?? action.title
          const active = action.getActive?.()
          return (
            <Button
              key={action.id}
              aria-label={label}
              aria-pressed={active}
              className={active ? "bg-active text-ink-primary" : undefined}
              data-testid={action.testId}
              onClick={() => action.onClick()}
              size="icon"
              title={label}
              variant="ghost"
            >
              <SlotMount inline mount={action.iconMount} />
            </Button>
          )
        })}
      {!compact && showInspectorToggle ? (
        <Button
          aria-label={t.openInInspector}
          aria-pressed={inspectorOpen}
          className={inspectorOpen ? "bg-active text-ink-primary" : undefined}
          data-testid="inspector-toggle-button"
          disabled={!hydrated}
          onClick={handleToggleInspector}
          size="icon"
          title={t.toggleInspector}
          variant="ghost"
        >
          <PanelRight aria-hidden size={16} strokeWidth={1.75} />
        </Button>
      ) : null}
      <Button
        aria-label={t.settings}
        aria-pressed={sidebarMode === "settings"}
        className={`relative ${
          sidebarMode === "settings" ? "bg-active text-ink-primary" : ""
        }`}
        data-active={sidebarMode === "settings"}
        data-testid="sidebar-settings-button"
        onClick={handleToggleSettings}
        size="icon"
        title={t.settings}
        variant="ghost"
      >
        <Settings aria-hidden size={16} strokeWidth={1.75} />
        {daemonAlert ? (
          <span
            aria-hidden
            className="absolute right-1 top-1 h-1.5 w-1.5 rounded-full"
            data-testid="settings-daemon-alert-dot"
            style={{ background: "var(--status-warn-dot)" }}
          />
        ) : null}
      </Button>
    </div>
  )
}
