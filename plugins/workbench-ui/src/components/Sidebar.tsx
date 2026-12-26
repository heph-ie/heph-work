import type { Channel, Thread, Workspace } from "@heph/protocol"
import { type ReactNode, useEffect, useRef, useState } from "react"
import { createPortal } from "react-dom"
import {
  clampSidebarWidth,
  SIDEBAR_COMPACT_THRESHOLD,
  SIDEBAR_WIDTH_DEFAULT,
  SIDEBAR_WIDTH_MAX,
  SIDEBAR_WIDTH_MIN,
  useApp,
} from "../app-context.js"
import { useStore } from "../hooks.js"
import { isImeCompositionKey } from "../lib/ime.js"
import {
  conversationDisplayTitle,
  findWorkspaceChannels,
  isActiveAgent,
  isSubagentThread,
  mainRootThreadId,
  nestedMainThreads,
  resolveActiveWorkspaceId,
  threadSubagentSummary,
  upsertEntity,
  workspacePeerChannels,
} from "../lib/project-helpers.js"
import { AgentAvatar } from "../primitives/AgentAvatar.js"
import {
  DropdownMenu,
  type DropdownMenuItem,
} from "../primitives/DropdownMenu.js"
import type { MainRoute } from "../routes.js"
import { RpcCallError } from "../rpc-client.js"
import { QuickAddAgentPopover } from "./ConversationTeamStack.js"

function SettingsNavIcon({
  kind,
}: {
  kind: Extract<MainRoute["kind"], `settings-${string}`>
}): ReactNode {
  switch (kind) {
    case "settings-chat":
      return (
        <svg
          aria-hidden
          width="15"
          height="15"
          viewBox="0 0 16 16"
          fill="none"
          stroke="currentColor"
          strokeWidth="1.4"
          strokeLinejoin="round"
          strokeLinecap="round"
        >
          <path d="M2 3h12v8H7l-4 3v-3H2z M5 7h6" />
        </svg>
      )
    case "settings-notifications":
      return (
        <svg
          aria-hidden
          width="15"
          height="15"
          viewBox="0 0 16 16"
          fill="none"
          stroke="currentColor"
          strokeWidth="1.4"
          strokeLinejoin="round"
          strokeLinecap="round"
        >
          <path d="M3 11h10l-1-2V7a4 4 0 0 0-8 0v2z M7 13.5h2 M8 2v1" />
        </svg>
      )
    case "settings-roles":
      return (
        <svg
          aria-hidden
          className="shrink-0"
          fill="none"
          height="15"
          stroke="currentColor"
          strokeWidth="1.4"
          viewBox="0 0 16 16"
          width="15"
        >
          <circle cx="8" cy="5.5" r="2.5" />
          <path d="M3 13a5 5 0 0 1 10 0" strokeLinecap="round" />
        </svg>
      )
    case "settings-acp-agents":
      return (
        <svg
          aria-hidden
          width="15"
          height="15"
          viewBox="0 0 16 16"
          fill="none"
          stroke="currentColor"
          strokeWidth="1.4"
          strokeLinejoin="round"
          strokeLinecap="round"
        >
          <path d="M2 5h12v8H2z M8 2v3 M5.5 8v2 M10.5 8v2" />
        </svg>
      )
    case "settings-preferences":
      return (
        <svg
          aria-hidden
          className="shrink-0"
          fill="none"
          height="15"
          stroke="currentColor"
          strokeWidth="1.4"
          viewBox="0 0 16 16"
          width="15"
        >
          <path d="M2.5 4.5h11M2.5 8h11M2.5 11.5h11" strokeLinecap="round" />
          <circle cx="5.5" cy="4.5" fill="var(--bg-canvas)" r="1.4" />
          <circle cx="10.5" cy="8" fill="var(--bg-canvas)" r="1.4" />
          <circle cx="6.5" cy="11.5" fill="var(--bg-canvas)" r="1.4" />
        </svg>
      )
    case "settings-workspaces":
      return (
        <svg
          aria-hidden
          className="shrink-0"
          fill="none"
          height="15"
          stroke="currentColor"
          strokeWidth="1.4"
          viewBox="0 0 16 16"
          width="15"
        >
          <path
            d="M2.2 4.3A1.3 1.3 0 0 1 3.5 3h2.9l1.3 1.5h4.8a1.3 1.3 0 0 1 1.3 1.3v5.9a1.3 1.3 0 0 1-1.3 1.3h-9a1.3 1.3 0 0 1-1.3-1.3V4.3Z"
            strokeLinejoin="round"
          />
        </svg>
      )
    case "settings-permissions":
      return (
        <svg
          aria-hidden
          className="shrink-0"
          fill="none"
          height="15"
          stroke="currentColor"
          strokeWidth="1.4"
          viewBox="0 0 16 16"
          width="15"
        >
          <path
            d="M8 2.2L13 4.2V7.8C13 10.9 10.9 13.1 8 14C5.1 13.1 3 10.9 3 7.8V4.2L8 2.2Z"
            strokeLinejoin="round"
          />
        </svg>
      )
    case "settings-plugins":
    case "settings-mcp":
      return (
        <svg
          aria-hidden
          className="shrink-0"
          fill="none"
          height="15"
          stroke="currentColor"
          strokeWidth="1.4"
          viewBox="0 0 16 16"
          width="15"
        >
          <rect height="4.5" rx="1" width="4.5" x="2.5" y="2.5" />
          <rect height="4.5" rx="1" width="4.5" x="9" y="2.5" />
          <rect height="4.5" rx="1" width="4.5" x="2.5" y="9" />
          <path d="M11.25 9v4.5M9 11.25h4.5" strokeLinecap="round" />
        </svg>
      )
    case "settings-daemon":
      return (
        <svg
          aria-hidden
          className="shrink-0"
          fill="none"
          height="15"
          stroke="currentColor"
          strokeWidth="1.4"
          viewBox="0 0 16 16"
          width="15"
        >
          <rect height="4.5" rx="1.2" width="11" x="2.5" y="2.5" />
          <rect height="4.5" rx="1.2" width="11" x="2.5" y="9" />
          <circle cx="5" cy="4.75" fill="currentColor" r="0.7" />
          <circle cx="5" cy="11.25" fill="currentColor" r="0.7" />
        </svg>
      )
  }
}

function focusMenu(menu: HTMLDivElement | null) {
  menu?.focus()
}
function focusName(input: HTMLInputElement | null) {
  input?.select()
}
function BrandMark() {
  return (
    <svg aria-hidden height="20" viewBox="0 0 128 128" width="20">
      <rect fill="currentColor" height="112" rx="28" width="112" x="8" y="8" />
      <rect
        fill="var(--bg-canvas)"
        height="64"
        rx="3"
        width="14"
        x="35"
        y="32"
      />
      <rect
        fill="var(--bg-canvas)"
        height="64"
        rx="3"
        width="14"
        x="79"
        y="32"
      />
      <rect
        fill="var(--bg-canvas)"
        height="14"
        rx="3"
        width="18"
        x="55"
        y="57"
      />
    </svg>
  )
}

export function Sidebar({
  collapsed,
  onOpenCreateProject,

  onBackToApp,
}: {
  collapsed?: boolean
  onOpenCreateProject?: () => void

  onBackToApp?: () => void
}) {
  const {
    sidebarWidth,
    setSidebarWidth,
    client,
    stores,
    ui,
    shellLayout,
    t,
    setInspector,
    toast,
    route,
    navigate,
    sidebarMode,
    setSidebarMode,
    setCommandMenuOpen,
  } = useApp()
  const sidebarItems = ui?.get("sidebarItem") ?? []
  const workspaces = useStore(stores.workspace)
  const channels = useStore(stores.channel)
  const threads = useStore(stores.thread)
  const turns = useStore(stores.turn)
  const agents = useStore(stores.agent)
  const gates = useStore(stores.gate)
  const delegatedTasks = useStore(stores.delegatedTask)
  const delegatedQuestions = useStore(stores.delegatedQuestion)
  const [renaming, setRenaming] = useState<string | null>(null)

  const visibleThreads = threads.filter((th) => !isSubagentThread(th))

  const [expandedOverrides, setExpandedOverrides] = useState<
    Record<string, boolean>
  >({})

  const asideRef = useRef<HTMLElement>(null)
  const [draggingSidebar, setDragging] = useState(false)
  const [editing, setEditing] = useState<string | null>(null)
  const [quickAdd, setQuickAdd] = useState<{
    id: string
    left: number
    top: number
  } | null>(null)
  const [compactMenu, setCompactMenu] = useState<{
    id: string
    top: number
    left: number
  } | null>(null)
  const isCompact = sidebarWidth < SIDEBAR_COMPACT_THRESHOLD
  const stopDrag = useRef<(() => void) | null>(null)
  useEffect(() => () => stopDrag.current?.(), [])
  function startDrag(event: React.MouseEvent) {
    if (event.button !== 0) return
    event.preventDefault()
    const start = event.clientX
    let frame = 0
    let width = sidebarWidth
    let compact = isCompact
    setDragging(true)
    function move(e: MouseEvent) {
      width = clampSidebarWidth(sidebarWidth + e.clientX - start)
      if (frame) return
      frame = requestAnimationFrame(() => {
        frame = 0
        const aside = asideRef.current
        if (!aside) return
        aside.style.width = `${width}px`
        const nextCompact = width < SIDEBAR_COMPACT_THRESHOLD
        if (compact !== nextCompact) {
          compact = nextCompact
          aside.dataset.compact = String(compact)
        }
      })
    }
    function cleanup() {
      cancelAnimationFrame(frame)
      window.removeEventListener("mousemove", move)
      window.removeEventListener("mouseup", finish)
      window.removeEventListener("blur", finish)
      stopDrag.current = null
    }
    function finish() {
      cleanup()
      if (asideRef.current) {
        asideRef.current.style.width = `${width}px`
        asideRef.current.dataset.compact = String(
          width < SIDEBAR_COMPACT_THRESHOLD,
        )
      }
      setSidebarWidth(width)
      setDragging(false)
    }
    stopDrag.current = cleanup
    window.addEventListener("mousemove", move)
    window.addEventListener("mouseup", finish)
    window.addEventListener("blur", finish)
  }
  function openChannel(channel: Channel) {
    navigate({
      kind: channel.kind,
      channelId: channel.id,
      threadId: mainRootThreadId(visibleThreads, channel.id),
    })
  }
  async function deleteChannel(channel: Channel, next: Channel) {
    if (!window.confirm(t.confirmDeleteConversation)) return
    const channelId = channel.id
    await client.call("channel.delete", { channelId })
    stores.channel.set((prev) => prev.filter((c) => c.id !== channelId))
    stores.thread.set((prev) => prev.filter((th) => th.channelId !== channelId))
    if (route && "channelId" in route && route.channelId === channelId) {
      setInspector(null)
      openChannel(next)
    }
  }

  const pendingGates = gates.filter((gate) => gate.status === "pending")
  const activeWorkspaceId = resolveActiveWorkspaceId(
    route,
    channels,
    workspaces,
  )

  function isProjectExpanded(workspaceId: string): boolean {
    if (workspaceId in expandedOverrides) {
      return expandedOverrides[workspaceId]
    }
    // Default expanded when <= 3 workspaces; otherwise active project only.
    if (workspaces.length <= 3) {
      return true
    }
    return workspaceId === activeWorkspaceId
  }

  function toggleProject(workspaceId: string) {
    setExpandedOverrides((prev) => ({
      ...prev,
      [workspaceId]: !isProjectExpanded(workspaceId),
    }))
  }

  function channelIsRunning(channelId: string): boolean {
    const ids = new Set(
      threads.filter((th) => th.channelId === channelId).map((th) => th.id),
    )
    return turns.some(
      (turn) => ids.has(turn.threadId) && turn.status === "running",
    )
  }

  function threadIsRunning(threadId: string): boolean {
    return turns.some(
      (turn) => turn.threadId === threadId && turn.status === "running",
    )
  }

  function more(id: string, items: DropdownMenuItem[]) {
    return (
      <DropdownMenu
        trigger="···"
        triggerTestId={id}
        align="right"
        ariaLabel={t.moreActions}
        triggerClassName="inline-flex h-5 w-5 items-center justify-center rounded-[5px] text-ink-muted opacity-0 transition-[opacity,background-color,color] hover:bg-active hover:text-ink-primary group-hover:opacity-100 group-focus-within:opacity-100 focus-visible:opacity-100 aria-expanded:bg-active aria-expanded:text-ink-primary aria-expanded:opacity-100"
        items={items}
      />
    )
  }

  function report(error: unknown) {
    toast.show({
      title: error instanceof Error ? error.message : String(error),
      tone: "fail",
    })
  }

  async function removeProject(ws: Workspace) {
    if (!window.confirm(t.confirmRemoveProject)) return
    const remaining = workspaces.filter((w) => w.id !== ws.id)
    stores.workspace.set(() => remaining)
    if (activeWorkspaceId === ws.id) {
      setInspector(null)
      const next =
        remaining[0] &&
        findWorkspaceChannels(channels, remaining[0].id).mainChannel
      navigate(
        next
          ? {
              kind: "channel",
              channelId: next.id,
              threadId: mainRootThreadId(visibleThreads, next.id),
            }
          : { kind: "needs-you" },
      )
    }
    try {
      await client.call("workspace.delete", { workspaceId: ws.id })
    } catch (error) {
      stores.workspace.set((prev) => upsertEntity(prev, ws))
      report(error)
    }
  }

  async function deleteThread(thread: Thread, active: boolean) {
    if (!window.confirm(t.confirmDeleteThread)) return
    stores.thread.set((prev) => prev.filter((th) => th.id !== thread.id))
    if (active)
      navigate({
        kind:
          channels.find((c) => c.id === thread.channelId)?.kind ?? "channel",
        channelId: thread.channelId,
        threadId: mainRootThreadId(visibleThreads, thread.channelId),
      })
    try {
      await client.call("thread.delete", { threadId: thread.id })
    } catch (error) {
      stores.thread.set((prev) => upsertEntity(prev, thread))
      report(error)
    }
  }

  async function setLead(channel: Channel, agentId: string) {
    const channelId = channel.id
    if (!channel.memberAgentIds.includes(agentId)) {
      const updated = await client.call<Channel>("channel.addMember", {
        channelId,
        agentId,
      })
      stores.channel.set((prev) => upsertEntity(prev, updated))
    }
    const params = { channelId, leadAgentId: agentId }
    const updated = await client
      .call<Channel>("channel.setLead", params)
      .catch((error) => {
        if (error instanceof RpcCallError && error.code === -32601)
          return client.call<Channel>("channel.reassignLead", params)
        throw error
      })
    stores.channel.set((prev) => upsertEntity(prev, updated))
  }

  function exitSettings() {
    setSidebarMode("main")
    if (onBackToApp) {
      onBackToApp()
    }
  }

  const [search, setSearch] = useState("")
  const query = search.trim().toLowerCase()
  const settingsSections = [
    {
      title: t.settingsGroupPreferences,
      entries: [
        {
          kind: "settings-preferences" as const,
          label: t.preferences,
          keywords: "appearance theme font language 外观 字体 语言",
          testid: "nav-settings-preferences",
        },
        {
          kind: "settings-chat" as const,
          label: t.settingsChat,
          keywords: "shell terminal font chat 终端 字体",
          testid: "nav-settings-chat",
        },
        {
          kind: "settings-notifications" as const,
          label: t.settingsNotifications,
          keywords: "sound notification alerts 声音 通知",
          testid: "nav-settings-notifications",
        },
      ],
    },
    {
      title: t.settingsGroupAgents,
      entries: [
        {
          kind: "settings-acp-agents" as const,
          label: t.settingsAcpAgents,
          keywords: "claude codex opencode pi antigravity cli",
          testid: "nav-settings-acp-agents",
        },
        {
          kind: "settings-roles" as const,
          label: t.settingsRoles,
          keywords: "roles personas templates prompt 角色 模板 提示词",
          testid: "nav-settings-roles",
        },
        {
          kind: "settings-permissions" as const,
          label: t.permissions,
          keywords: "guardrails timeout approval idle hops 权限 超时",
          testid: "nav-settings-permissions",
        },
      ],
    },
    {
      title: t.settingsGroupWorkspace,
      entries: [
        {
          kind: "settings-workspaces" as const,
          label: t.workspaces,
          keywords: "worktree branch project 工作树 分支",
          testid: "nav-settings-workspaces",
        },
        {
          kind: "settings-plugins" as const,
          label: t.pluginsAndMcp,
          keywords: "plugins mcp cli extensions 插件",
          testid: "nav-settings-plugins",
        },
      ],
    },
    {
      title: t.settingsGroupSystem,
      entries: [
        {
          kind: "settings-daemon" as const,
          label: t.daemon,
          keywords: "log storage database cache 日志 缓存",
          testid: "nav-settings-daemon",
        },
      ],
    },
  ]
    .map((section) => ({
      ...section,
      entries: section.entries.filter((item) =>
        [section.title, item.label, item.keywords, item.kind].some((value) =>
          value.toLowerCase().includes(query),
        ),
      ),
    }))
    .filter((section) => section.entries.length)
  return (
    <aside
      aria-hidden={collapsed || undefined}
      ref={asideRef}
      data-compact={isCompact}
      style={{ width: collapsed ? 0 : `${sidebarWidth}px` }}
      className={`group/sidebar relative ${draggingSidebar ? "transition-none select-none" : "panel-slide-x"} shrink-0 overflow-hidden bg-canvas text-ink-secondary ${
        collapsed
          ? "pointer-events-none w-0 px-0 opacity-0"
          : "px-2.5 opacity-100"
      }`}
      data-collapsed={collapsed ? "true" : "false"}
      data-testid="sidebar"
      inert={collapsed || undefined}
    >
      {/* biome-ignore lint/a11y/useSemanticElements: adjustable splitter between panels */}
      <div
        role="separator"
        data-testid="sidebar-resize-handle"
        aria-orientation="vertical"
        aria-label={t.sidebarResizeHint}
        title={t.sidebarResizeHint}
        aria-valuemin={SIDEBAR_WIDTH_MIN}
        aria-valuemax={SIDEBAR_WIDTH_MAX}
        aria-valuenow={sidebarWidth}
        onMouseDown={startDrag}
        onDoubleClick={() => setSidebarWidth(SIDEBAR_WIDTH_DEFAULT)}
        className="absolute inset-y-0 right-0 z-10 m-0 h-full w-2 cursor-col-resize border-0 border-r-2 border-transparent hover:border-[var(--border-strong)]"
      />
      <div className="flex h-full w-full flex-col gap-2.5 overflow-y-auto pb-3.5 pt-3">
        <div className="flex items-center justify-between px-1.5 pt-0.5">
          {sidebarMode === "settings" ? (
            <button
              className="inline-flex h-6 cursor-pointer items-center gap-1 rounded-[var(--r-sm)] px-1 text-[13px] font-medium text-ink-primary transition-colors hover:bg-hover"
              data-testid="sidebar-back-button"
              onClick={exitSettings}
              type="button"
            >
              <span aria-hidden>‹</span>
              <span>{t.backToApp}</span>
            </button>
          ) : (
            <div className="flex items-center gap-2 text-[14px] font-semibold tracking-[-0.02em] text-ink-primary">
              <BrandMark />
              <span>{t.appName}</span>
            </div>
          )}
          {!collapsed ? (
            <button
              aria-label={t.sidebarCollapse}
              className="inline-flex h-6 w-6 cursor-pointer items-center justify-center rounded-[var(--r-sm)] text-ink-secondary transition-colors hover:bg-hover hover:text-ink-primary"
              data-testid="sidebar-toggle"
              onClick={() => shellLayout?.toggleSidebar()}
              title={t.sidebarCollapse}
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
        </div>

        {sidebarMode === "settings" ? (
          <nav className="flex flex-col gap-3 pt-1">
            <div className="flex items-center rounded-lg bg-surface px-2 shadow-hairline">
              <input
                className="h-8 min-w-0 flex-1 text-[13px]"
                data-testid="settings-search-input"
                aria-label={t.settingsSearchPlaceholder}
                placeholder={t.settingsSearchPlaceholder}
                value={search}
                onChange={(e) => setSearch(e.target.value)}
                onKeyDown={(e) => {
                  if (isImeCompositionKey(e)) {
                    e.stopPropagation()
                    return
                  }
                  if (e.key === "Escape" && search) {
                    e.stopPropagation()
                    setSearch("")
                  }
                }}
              />
              {search && (
                <button
                  type="button"
                  aria-label={t.resetDefault}
                  onClick={() => setSearch("")}
                >
                  ×
                </button>
              )}
            </div>
            {!settingsSections.length && (
              <span className="px-2 text-xs text-ink-muted">
                {t.settingsNoSearchMatches}
              </span>
            )}
            {settingsSections.map((section) => (
              <div className="flex flex-col gap-0.5" key={section.title}>
                <div className="px-2 pb-1 text-[11.5px] font-medium text-ink-muted">
                  {section.title}
                </div>
                {section.entries.map((entry) => {
                  const active =
                    (entry.kind === "settings-roles" &&
                      route?.kind === "agents") ||
                    route?.kind === entry.kind ||
                    (entry.kind === "settings-plugins" &&
                      route?.kind === "settings-mcp")
                  return (
                    <button
                      className={`flex h-[29px] cursor-pointer items-center gap-2 rounded-[7px] px-2 text-left text-[13px] transition-colors ${
                        active
                          ? "bg-active font-medium text-ink-primary"
                          : "text-ink-secondary hover:bg-hover hover:text-ink-primary"
                      }`}
                      data-active={active}
                      data-testid={entry.testid}
                      key={entry.kind}
                      onClick={() => navigate({ kind: entry.kind })}
                      type="button"
                    >
                      <SettingsNavIcon kind={entry.kind} />
                      <span className="truncate">{entry.label}</span>
                    </button>
                  )
                })}
              </div>
            ))}
          </nav>
        ) : (
          <>
            <button
              className="flex h-[30px] cursor-pointer items-center justify-between rounded-[8px] bg-surface pl-[9px] pr-[7px] text-[12px] text-ink-muted shadow-hairline transition-shadow hover:text-ink-secondary hover:shadow-[var(--shadow-button-hover)]"
              onClick={() => setCommandMenuOpen(true)}
              type="button"
            >
              <span className="flex items-center gap-1.5">
                <svg
                  aria-hidden
                  fill="none"
                  height="13"
                  stroke="currentColor"
                  strokeWidth="1.5"
                  viewBox="0 0 16 16"
                  width="13"
                >
                  <circle cx="7.2" cy="7.2" r="4.8" />
                  <path d="M11 11l3 3" strokeLinecap="round" />
                </svg>
                <span>{t.search}</span>
              </span>
              <span className="inline-flex gap-0.5 font-mono text-[11px]">
                <kbd className="rounded-[4px] bg-subtle px-1 shadow-[inset_0_0_0_0.5px_var(--border-hairline)]">
                  ⌘
                </kbd>
                <kbd className="rounded-[4px] bg-subtle px-1 shadow-[inset_0_0_0_0.5px_var(--border-hairline)]">
                  K
                </kbd>
              </span>
            </button>

            <nav className="flex flex-col gap-0.5">
              <button
                className={`flex h-[29px] cursor-pointer items-center gap-2 rounded-[7px] px-2 text-left text-[13px] transition-colors ${
                  route?.kind === "start"
                    ? "bg-active font-medium text-ink-primary"
                    : "font-normal text-ink-secondary hover:bg-hover hover:text-ink-primary"
                }`}
                data-active={route?.kind === "start"}
                data-testid="nav-new-conversation"
                onClick={() =>
                  navigate({ kind: "start", workspaceId: activeWorkspaceId })
                }
                type="button"
              >
                <svg
                  aria-hidden
                  className="shrink-0"
                  fill="none"
                  height="14"
                  stroke="currentColor"
                  strokeWidth="1.4"
                  viewBox="0 0 16 16"
                  width="14"
                >
                  <path d="M8 2v12M2 8h12" strokeLinecap="round" />{" "}
                </svg>
                <span className="truncate">{t.newConversation}</span>
              </button>

              <button
                className={`flex h-[29px] cursor-pointer items-center justify-between rounded-[7px] px-2 text-left text-[13px] transition-colors ${
                  route?.kind === "needs-you"
                    ? "bg-active font-medium text-ink-primary"
                    : "font-normal text-ink-secondary hover:bg-hover hover:text-ink-primary"
                }`}
                data-active={route?.kind === "needs-you"}
                data-testid="nav-needs-you"
                onClick={() => navigate({ kind: "needs-you" })}
                type="button"
              >
                <span className="flex min-w-0 items-center gap-2">
                  <svg
                    aria-hidden
                    className="shrink-0"
                    fill="none"
                    height="14"
                    stroke="currentColor"
                    strokeWidth="1.4"
                    viewBox="0 0 16 16"
                    width="14"
                  >
                    <circle cx="8" cy="8" r="6" />
                    <path d="M8 5v3.2l2 1.2" strokeLinecap="round" />
                  </svg>
                  <span className="truncate">{t.needsYou}</span>
                </span>
                {pendingGates.length > 0 ? (
                  <span className="inline-flex h-5 shrink-0 items-center rounded-[5px] bg-status-warn px-[7px] text-[12px] font-medium leading-none text-status-warn-fg tabular-nums">
                    {pendingGates.length}
                  </span>
                ) : null}
              </button>

              <button
                className={`flex h-[29px] cursor-pointer items-center gap-2 rounded-[7px] px-2 text-left text-[13px] transition-colors ${
                  route?.kind === "tasks"
                    ? "bg-active font-medium text-ink-primary"
                    : "font-normal text-ink-secondary hover:bg-hover hover:text-ink-primary"
                }`}
                data-active={route?.kind === "tasks"}
                data-testid="nav-tasks"
                onClick={() => navigate({ kind: "tasks" })}
                type="button"
              >
                <svg
                  aria-hidden
                  className="shrink-0"
                  fill="none"
                  height="14"
                  stroke="currentColor"
                  strokeWidth="1.4"
                  viewBox="0 0 16 16"
                  width="14"
                >
                  <rect height="11" rx="2" width="11" x="2.5" y="2.5" />
                  <path d="M5.5 6h5M5.5 9.5h3.5" strokeLinecap="round" />
                </svg>
                <span className="truncate">{t.tasks}</span>
              </button>

              {sidebarItems.map((item) => (
                <button
                  className="flex h-[29px] cursor-pointer items-center rounded-[7px] px-2 text-[13px] hover:bg-hover hover:text-ink-primary"
                  data-testid={`sidebar-slot-${item.id}`}
                  key={item.id}
                  onClick={() => item.mount(document.body)}
                  type="button"
                >
                  {item.title}
                </button>
              ))}
            </nav>

            <div className="flex flex-col gap-1">
              <div className="flex items-center justify-between px-2 pb-[2px] pt-2 text-[12px] font-medium text-ink-muted">
                <span>{t.projects}</span>
                <span className="inline-flex items-center gap-1.5 tabular-nums">
                  <span>{workspaces.length}</span>
                  {onOpenCreateProject ? (
                    <button
                      aria-label={t.newProject}
                      className="inline-flex h-4 w-4 cursor-pointer items-center justify-center rounded-[4px] text-ink-muted transition-colors hover:bg-hover hover:text-ink-primary"
                      data-testid="add-project-button"
                      onClick={onOpenCreateProject}
                      title={t.newProject}
                      type="button"
                    >
                      +
                    </button>
                  ) : null}
                </span>
              </div>

              {workspaces.map((ws) => {
                const expanded = isProjectExpanded(ws.id)

                const peers = workspacePeerChannels(channels, ws.id)
                const mainChannel = peers[0]
                const manageTeam = () =>
                  setInspector({
                    kind: "team",
                    workspaceId: ws.id,
                    channelId: mainChannel?.id,
                  })
                return (
                  <div className="flex flex-col gap-0.5" key={ws.id}>
                    <div className="group flex h-[28px] items-center gap-1 rounded-[7px] pl-1.5 pr-1 hover:bg-hover has-[[aria-haspopup='menu'][aria-expanded='true']]:bg-hover">
                      {renaming === ws.id ? (
                        <input
                          aria-label={t.renameProject}
                          defaultValue={ws.name}
                          ref={focusName}
                          className="min-w-0 flex-1 rounded bg-surface px-1 text-[13px] text-ink-primary shadow-hairline"
                          onBlur={() => setRenaming(null)}
                          onKeyDown={(event) => {
                            if (isImeCompositionKey(event)) return
                            if (event.key === "Escape") setRenaming(null)
                            if (event.key !== "Enter") return
                            const name = event.currentTarget.value.trim()
                            if (!name) return
                            setRenaming(null)
                            if (name !== ws.name)
                              void client
                                .call<Workspace>("workspace.update", {
                                  id: ws.id,
                                  name,
                                })
                                .then((updated) =>
                                  stores.workspace.set((prev) =>
                                    upsertEntity(prev, updated),
                                  ),
                                )
                                .catch(report)
                          }}
                        />
                      ) : (
                        <button
                          aria-expanded={expanded}
                          className="flex min-w-0 flex-1 cursor-pointer items-center gap-1.5 text-left text-[12.5px] font-medium text-ink-primary"
                          data-testid={`project-toggle-${ws.id}`}
                          onClick={() => toggleProject(ws.id)}
                          type="button"
                        >
                          <svg
                            aria-hidden
                            className={`shrink-0 text-ink-muted transition-transform ${
                              expanded ? "rotate-90" : ""
                            }`}
                            fill="none"
                            height="12"
                            stroke="currentColor"
                            strokeWidth="1.6"
                            viewBox="0 0 16 16"
                            width="12"
                          >
                            <path d="M6 4l4 4-4 4" strokeLinecap="round" />
                          </svg>
                          <span className="truncate">{ws.name}</span>
                        </button>
                      )}

                      <button
                        aria-label={t.newConversation}
                        className="inline-flex h-5 w-5 shrink-0 cursor-pointer items-center justify-center rounded-[5px] text-ink-muted opacity-0 transition-[opacity,background-color,color] hover:bg-active hover:text-ink-primary group-hover:opacity-100 group-focus-within:opacity-100"
                        data-testid={`add-thread-${ws.id}`}
                        onClick={() =>
                          navigate({ kind: "start", workspaceId: ws.id })
                        }
                        title={t.newConversation}
                        type="button"
                      >
                        +
                      </button>

                      {more(`project-more-${ws.id}`, [
                        {
                          id: "new-thread",
                          label: t.newConversation,
                          onSelect: () =>
                            navigate({ kind: "start", workspaceId: ws.id }),
                        },
                        {
                          id: "rename",
                          label: t.renameProject,
                          onSelect: () => setRenaming(ws.id),
                        },
                        {
                          id: "manage-team",
                          label: t.manageTeam,
                          onSelect: manageTeam,
                        },
                        {
                          id: "remove",
                          label: t.removeProject,
                          destructive: true,
                          separatorBefore: true,
                          onSelect: () => void removeProject(ws),
                        },
                      ])}
                    </div>

                    {expanded ? (
                      <div className="flex flex-col gap-0.5 pl-2.5">
                        {peers.map((channel) => {
                          const id = channel.id
                          const rootId = mainRootThreadId(visibleThreads, id)
                          const summary = threadSubagentSummary(
                            rootId,
                            delegatedTasks,
                            gates,
                            delegatedQuestions,
                          )
                          const root = visibleThreads.find(
                            (th) => th.id === rootId,
                          )
                          const title = conversationDisplayTitle(
                            channel,
                            root,
                            agents,
                            t.mainThread,
                          )
                          const active =
                            route?.kind === channel.kind &&
                            route.channelId === id &&
                            (!route.threadId || route.threadId === rootId)
                          const activeMembers = agents.filter(
                            (a) =>
                              isActiveAgent(a) &&
                              channel.memberAgentIds.includes(a.id),
                          )
                          const members = (
                            activeMembers.length > 0
                              ? activeMembers
                              : agents.filter((a) =>
                                  channel.memberAgentIds.includes(a.id),
                                )
                          ).sort(
                            (a, b) =>
                              Number(b.id === channel.leadAgentId) -
                              Number(a.id === channel.leadAgentId),
                          )
                          const sole =
                            channel.kind === "dm" &&
                            channel.memberAgentIds.length === 1
                              ? channel.memberAgentIds[0]
                              : undefined
                          const next = peers.find((c) => c.id !== id)
                          let row: HTMLButtonElement | null = null
                          const items: DropdownMenuItem[] = [
                            {
                              id: "add",
                              label: `+ ${t.addAgentToThread}`,
                              onSelect: () => {
                                if (!row) return
                                const rect = row.getBoundingClientRect()
                                setQuickAdd({
                                  id,
                                  left: Math.max(
                                    4,
                                    Math.min(
                                      rect.right - 24,
                                      window.innerWidth - 284,
                                    ),
                                  ),
                                  top: Math.max(
                                    4,
                                    Math.min(
                                      rect.bottom,
                                      window.innerHeight -
                                        Math.min(
                                          420,
                                          window.innerHeight * 0.7,
                                        ) -
                                        4,
                                    ),
                                  ),
                                })
                              },
                            },
                            {
                              id: "rename",
                              separatorBefore: true,
                              label: t.renameConversation,
                              onSelect: () => setEditing(id),
                            },
                            {
                              id: "delete",
                              label: t.deleteConversation,
                              destructive: true,
                              disabled: !next,
                              onSelect: () => {
                                if (next)
                                  void deleteChannel(channel, next).catch(
                                    report,
                                  )
                              },
                            },
                          ]
                          return (
                            <div key={id}>
                              <div
                                className={`group relative flex h-[30px] items-center rounded-[8px] px-2 ${active ? "bg-active text-ink-primary" : "hover:bg-hover hover:text-ink-primary"}`}
                              >
                                {editing === id ? (
                                  <input
                                    ref={focusName}
                                    aria-label={t.renameConversation}
                                    className="min-w-0 flex-1 rounded bg-surface px-1 text-[13px] shadow-hairline"
                                    defaultValue={title}
                                    onBlur={() => setEditing(null)}
                                    onKeyDown={(event) => {
                                      if (isImeCompositionKey(event)) return
                                      if (event.key === "Escape")
                                        setEditing(null)
                                      const name =
                                        event.currentTarget.value.trim()
                                      if (event.key !== "Enter" || !name) return
                                      setEditing(null)
                                      if (name !== channel.name)
                                        void client
                                          .call<Channel>("channel.rename", {
                                            channelId: id,
                                            name,
                                          })
                                          .then((updated) =>
                                            stores.channel.set((prev) =>
                                              upsertEntity(prev, updated),
                                            ),
                                          )
                                          .catch(report)
                                    }}
                                  />
                                ) : (
                                  <>
                                    <div className="h-full min-w-0 flex-1">
                                      <button
                                        type="button"
                                        title={title}
                                        className="flex h-full w-full items-center justify-between gap-1 text-left"
                                        ref={(node) => {
                                          row = node
                                        }}
                                        data-agent-id={sole}
                                        data-active={active}
                                        data-testid={`nav-channel-${id}`}
                                        onClick={() => openChannel(channel)}
                                      >
                                        <span
                                          data-testid={
                                            sole
                                              ? `nav-agent-${sole}`
                                              : undefined
                                          }
                                          className="truncate text-[13px]"
                                        >
                                          {title}
                                        </span>
                                        <span className="relative flex min-w-5 shrink-0 items-center transition-opacity group-hover:opacity-0 group-focus-within:opacity-0 group-has-[[aria-expanded=true]]:opacity-0 group-data-[compact=true]/sidebar:invisible group-data-[compact=true]/sidebar:w-5">
                                          {summary.hasNeedsYou && (
                                            <span
                                              title={t.needsYou}
                                              className="mr-2 size-1.5 rounded-full bg-[var(--status-warn-dot)]"
                                            />
                                          )}
                                          {summary.runningCount > 0 && (
                                            <span
                                              className="mr-2 rounded-[5px] bg-status-run px-1 text-[11px] text-status-run-fg"
                                              data-testid={`sidebar-subagents-${rootId}`}
                                              title={t.subagentsRunning(
                                                summary.runningCount,
                                              )}
                                            >
                                              {summary.runningCount}
                                            </span>
                                          )}
                                          {members.slice(0, 3).map((a) => (
                                            <span
                                              key={a.id}
                                              className="relative -ml-1.5 flex size-5 items-center justify-center rounded-full ring-[1.5px] ring-canvas first:ml-0"
                                            >
                                              <AgentAvatar
                                                size="sm"
                                                className="scale-90"
                                                name={a.name}
                                                avatar={a.avatar}
                                                providerId={a.providerId}
                                              />
                                              {a.id === channel.leadAgentId && (
                                                <span className="absolute left-0 top-0 size-1.5 rounded-full bg-[#9986b5] ring-1 ring-canvas" />
                                              )}
                                            </span>
                                          ))}
                                          {members.length > 3 && (
                                            <span className="ml-1 text-[10px]">
                                              +{members.length - 3}
                                            </span>
                                          )}
                                          {channelIsRunning(id) && (
                                            <span className="absolute bottom-0 right-0 size-1.5 animate-pulse rounded-full bg-[#7da88c]" />
                                          )}
                                        </span>
                                      </button>
                                    </div>
                                    <div className="absolute right-1 group-data-[compact=true]/sidebar:hidden">
                                      {more(`channel-more-${id}`, items)}
                                    </div>
                                    <button
                                      type="button"
                                      aria-label={t.moreActions}
                                      aria-haspopup="menu"
                                      aria-expanded={compactMenu?.id === id}
                                      data-testid={`channel-compact-menu-${id}`}
                                      className="absolute right-1 hidden size-6 rounded hover:bg-active group-data-[compact=true]/sidebar:block"
                                      onClick={(event) => {
                                        const rect =
                                          event.currentTarget.getBoundingClientRect()
                                        setCompactMenu({
                                          id,
                                          left: Math.max(4, rect.right - 228),
                                          top: Math.max(
                                            4,
                                            Math.min(
                                              rect.bottom,
                                              window.innerHeight -
                                                170 -
                                                members.length * 32,
                                            ),
                                          ),
                                        })
                                      }}
                                    >
                                      …
                                    </button>
                                    {quickAdd?.id === id &&
                                      createPortal(
                                        <div
                                          className="fixed z-50"
                                          style={{
                                            left: quickAdd.left,
                                            top: quickAdd.top,
                                          }}
                                        >
                                          <QuickAddAgentPopover
                                            channel={channel}
                                            className=""
                                            onClose={() => setQuickAdd(null)}
                                          />
                                        </div>,
                                        document.body,
                                      )}
                                    {compactMenu?.id === id &&
                                      createPortal(
                                        // biome-ignore lint/a11y/noStaticElementInteractions: dismiss menu on backdrop press
                                        <div
                                          className="fixed inset-0 z-50"
                                          role="presentation"
                                          onMouseDown={(e) => {
                                            if (e.target === e.currentTarget)
                                              setCompactMenu(null)
                                          }}
                                          onKeyDown={(e) => {
                                            if (e.key === "Escape")
                                              setCompactMenu(null)
                                          }}
                                        >
                                          <div
                                            role="menu"
                                            tabIndex={-1}
                                            ref={focusMenu}
                                            style={{
                                              top: compactMenu.top,
                                              left: compactMenu.left,
                                            }}
                                            className="fixed max-h-[95vh] w-[228px] overflow-auto rounded-[10px] border border-hairline bg-surface p-1.5 text-[13px] text-ink-primary shadow-popover"
                                          >
                                            <div className="px-2 py-1 text-[11px] text-ink-muted">
                                              {t.inThisConversation}
                                            </div>
                                            {members.map((a) => (
                                              <button
                                                key={a.id}
                                                type="button"
                                                role="menuitem"
                                                className="flex h-8 w-full items-center gap-2 rounded px-2 hover:bg-hover"
                                                onClick={() => {
                                                  setCompactMenu(null)
                                                  if (
                                                    a.id === channel.leadAgentId
                                                  )
                                                    openChannel(channel)
                                                  else
                                                    void setLead(
                                                      channel,
                                                      a.id,
                                                    ).catch(report)
                                                }}
                                              >
                                                <AgentAvatar
                                                  size="sm"
                                                  name={a.name}
                                                  avatar={a.avatar}
                                                  providerId={a.providerId}
                                                />
                                                <span className="truncate">
                                                  {a.name}
                                                </span>
                                                {a.id ===
                                                  channel.leadAgentId && (
                                                  <span className="ml-auto rounded-full bg-accent-soft px-2 text-[11px] text-accent-text">
                                                    {t.lead}
                                                  </span>
                                                )}
                                              </button>
                                            ))}
                                            {items.map((item) => (
                                              <button
                                                key={item.id}
                                                type="button"
                                                role="menuitem"
                                                disabled={item.disabled}
                                                className={`block h-8 w-full rounded px-2 text-left hover:bg-hover disabled:opacity-40 ${item.separatorBefore ? "border-t border-hairline" : ""} ${item.destructive ? "text-status-fail-fg" : ""}`}
                                                onClick={() => {
                                                  setCompactMenu(null)
                                                  item.onSelect()
                                                }}
                                              >
                                                {item.label}
                                              </button>
                                            ))}
                                          </div>
                                        </div>,
                                        document.body,
                                      )}
                                  </>
                                )}
                              </div>
                              {nestedMainThreads(visibleThreads, id).map(
                                (thread) => {
                                  const active =
                                    route?.kind === channel.kind &&
                                    route.channelId === id &&
                                    route.threadId === thread.id
                                  const running = threadIsRunning(thread.id)
                                  const summary = threadSubagentSummary(
                                    thread.id,
                                    delegatedTasks,
                                    gates,
                                    delegatedQuestions,
                                  )
                                  return (
                                    <div
                                      className={`group relative flex h-[26px] items-center rounded-[7px] transition-colors ${active ? "bg-active font-medium text-ink-primary" : "text-ink-secondary hover:bg-hover hover:text-ink-primary has-[[aria-expanded='true']]:bg-hover has-[[aria-expanded='true']]:text-ink-primary"}`}
                                      key={thread.id}
                                    >
                                      <button
                                        className="flex h-full min-w-0 flex-1 cursor-pointer items-center justify-between bg-transparent pl-5 pr-2 text-left text-[12.5px]"
                                        data-active={active}
                                        data-testid={`nav-thread-${thread.id}`}
                                        onClick={() =>
                                          navigate({
                                            kind: channel.kind,
                                            channelId: id,
                                            threadId: thread.id,
                                          })
                                        }
                                        type="button"
                                      >
                                        <span className="truncate">
                                          ↳{" "}
                                          {thread.title ??
                                            thread.id.slice(0, 8)}
                                        </span>
                                        <span className="flex shrink-0 items-center gap-1.5 transition-opacity group-hover:opacity-0 group-focus-within:opacity-0 group-has-[[aria-expanded='true']]:opacity-0">
                                          {summary.hasNeedsYou ? (
                                            <span
                                              aria-hidden
                                              className="h-1.5 w-1.5 shrink-0 rounded-full"
                                              style={{
                                                background:
                                                  "var(--status-warn-dot)",
                                              }}
                                              title={t.needsYou}
                                            />
                                          ) : null}
                                          {summary.runningCount > 0 ? (
                                            <span
                                              className="inline-flex h-[18px] min-w-[18px] shrink-0 items-center justify-center rounded-[5px] bg-status-run px-1 text-[10.5px] font-medium leading-none text-status-run-fg tabular-nums"
                                              data-testid={`sidebar-subagents-${thread.id}`}
                                              title={t.subagentsRunning(
                                                summary.runningCount,
                                              )}
                                            >
                                              {summary.runningCount}
                                            </span>
                                          ) : running ? (
                                            <span
                                              aria-hidden
                                              className="h-1.5 w-1.5 shrink-0 animate-[heph-pulse_1.6s_ease-in-out_infinite] rounded-full"
                                              style={{
                                                background:
                                                  "var(--status-run-dot)",
                                              }}
                                            />
                                          ) : null}
                                        </span>
                                      </button>
                                      <div className="absolute right-1 top-1/2 flex -translate-y-1/2">
                                        {more(`thread-more-${thread.id}`, [
                                          {
                                            id: "delete",
                                            label: t.deleteThread,
                                            destructive: true,
                                            onSelect: () =>
                                              void deleteThread(thread, active),
                                          },
                                        ])}
                                      </div>
                                    </div>
                                  )
                                },
                              )}
                            </div>
                          )
                        })}
                      </div>
                    ) : null}
                  </div>
                )
              })}
            </div>
          </>
        )}
      </div>
    </aside>
  )
}
