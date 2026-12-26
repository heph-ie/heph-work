import { PanelRight, Settings, Terminal } from "lucide-react"
import { useApp } from "../app-context.js"
import { useStore } from "../hooks.js"
import { isSubagentThread } from "../lib/project-helpers.js"
import { Button } from "../primitives/Button.js"

/**
 * Persistent top-right utility chrome (`[>_] [◫] [⚙]`) pinned to the outer
 * `WorkbenchShell` so buttons never jump or remount when the right Inspector
 * opens or closes.
 */
export function RightEdgeChrome({ onBackToApp }: { onBackToApp: () => void }) {
  const {
    stores,
    t,
    route,
    navigate,
    sidebarMode,
    setSidebarMode,
    inspector,
    setInspector,
    lastInspectorKind,
    bottomTerminal,
    toggleBottomTerminal,
  } = useApp()

  const daemon = useStore(stores.daemon)
  const workspaces = useStore(stores.workspace)
  const channels = useStore(stores.channel)
  const threads = useStore(stores.thread)
  const agents = useStore(stores.agent)
  const worktrees = useStore(stores.worktree)

  const isThreadRoute = route?.kind === "channel" || route?.kind === "dm"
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
      : route?.kind === "dm"
        ? ((route.threadId
            ? channelThreads.find(
                (candidate) => candidate.id === route.threadId,
              )
            : undefined) ?? channelThreads.at(-1))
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
    if (route?.kind === "dm") {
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

  const showTerminalToggle =
    isThreadRoute &&
    ((activeThreadId !== undefined && inspectPath !== undefined) ||
      bottomTerminal.tabs.length > 0)
  const showInspectorToggle = isThreadRoute && activeThreadId !== undefined
  const daemonAlert =
    daemon.state === "offline" || daemon.state === "auth_failed"

  function handleToggleTerminal() {
    if (activeThreadId && inspectPath && channelId) {
      toggleBottomTerminal({
        threadId: activeThreadId,
        cwd: inspectPath,
        title: inspectorTitle,
        workspaceId,
        channelId,
      })
      return
    }
    toggleBottomTerminal()
  }

  function handleToggleInspector() {
    if (inspector !== null) {
      setInspector(null)
      return
    }
    if (!activeThreadId || !channelId || !workspaceId) {
      return
    }
    if (lastInspectorKind === "activity") {
      setInspector({
        kind: "activity",
        threadId: activeThreadId,
        title: inspectorTitle,
        workspaceId,
        channelId,
        worktreePath: inspectPath,
      })
      return
    }
    if (lastInspectorKind === "team" || !inspectPath) {
      setInspector({
        kind: "team",
        workspaceId,
        channelId,
        threadId: activeThreadId,
        worktreePath: inspectPath,
      })
      return
    }
    setInspector({
      kind: "diff",
      worktreePath: inspectPath,
      title: inspectorTitle,
      threadId: activeThreadId,
      workspaceId,
      channelId,
    })
  }

  function handleToggleSettings() {
    if (sidebarMode === "settings") {
      setSidebarMode("main")
      onBackToApp()
      return
    }
    setSidebarMode("settings")
    if (route === null || !route.kind.startsWith("settings-")) {
      navigate({ kind: "settings-preferences" })
    }
  }

  return (
    <div
      className="app-no-drag pointer-events-auto absolute right-[16px] top-[8px] z-30 flex h-[46px] items-center gap-1"
      data-testid="right-edge-chrome"
    >
      {showTerminalToggle ? (
        <Button
          aria-label={t.terminal}
          aria-pressed={bottomTerminal.open}
          className={
            bottomTerminal.open ? "bg-active text-ink-primary" : undefined
          }
          data-testid="inspector-terminal-button"
          onClick={handleToggleTerminal}
          size="icon"
          title={t.toggleTerminal}
          variant="ghost"
        >
          <Terminal aria-hidden size={15} strokeWidth={1.75} />
        </Button>
      ) : null}
      {showInspectorToggle ? (
        <Button
          aria-label={t.openInInspector}
          aria-pressed={inspector !== null}
          className={
            inspector !== null ? "bg-active text-ink-primary" : undefined
          }
          data-testid="inspector-toggle-button"
          onClick={handleToggleInspector}
          size="icon"
          title={t.toggleInspector}
          variant="ghost"
        >
          <PanelRight aria-hidden size={15} strokeWidth={1.75} />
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
        <Settings aria-hidden size={15} strokeWidth={1.75} />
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
