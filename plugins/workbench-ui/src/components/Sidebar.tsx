import {
  type Channel,
  isProjectWorkspace,
  type Thread,
  type Workspace,
} from "@heph/protocol"
import { Button, formatErrorMessage } from "@heph/ui"
import {
  ArrowLeft,
  Blocks,
  Bot,
  Check,
  ChevronRight,
  Clock,
  Ellipsis,
  Folder,
  PanelLeft,
  Pencil,
  Plus,
  Search,
  Server,
  SlidersHorizontal,
  Terminal,
  Trash2,
  UserPlus,
} from "lucide-react"
import { useContext, useEffect, useMemo, useRef, useState } from "react"
import { createPortal } from "react-dom"
import {
  SIDEBAR_COMPACT_THRESHOLD,
  SIDEBAR_WIDTH_DEFAULT,
  SIDEBAR_WIDTH_MAX,
  SIDEBAR_WIDTH_MIN,
  useApp,
} from "../app-context.js"
import { useStore, useUiSlots } from "../hooks.js"
import { sidebarLabels } from "../i18n/sidebar.js"
import { isMacDesktop } from "../lib/desktop.js"
import {
  conversationDisplayTitle,
  findWorkspaceChannels,
  isActiveAgent,
  isSubagentThread,
  mainRootThreadId,
  resolveActiveWorkspaceId,
  upsertEntity,
} from "../lib/project-helpers.js"
import {
  type Filter,
  lastHumanSends,
  type SidebarRow,
  type Sort,
  sidebarRows,
} from "../lib/sidebar-rows.js"
import { isHumanGate } from "../lib/thread-activity.js"
import { useDangerConfirm } from "../lib/useDangerConfirm.js"
import { useActivityInput } from "../lib/useThreadActivity.js"
import { AgentAvatar } from "../primitives/AgentAvatar.js"
import {
  DropdownMenu,
  type DropdownMenuItem,
} from "../primitives/DropdownMenu.js"
import { ResizeGrip, useWidthResize } from "../primitives/ResizeGrip.js"
import { QuickAddAgentPopover } from "./ConversationTeamStack.js"
import { InlineRenameInput } from "./InlineConversationTitle.js"
import { CompactChrome } from "./OverlayHost.js"
import { groupProjectRuns, ProjectBotRuns } from "./ProjectBotRuns.js"
import { BotActivityBadge, SidebarBots } from "./SidebarBots.js"
import { SlotMount } from "./SlotMount.js"
import { ThreadRow } from "./ThreadRow.js"

function rowKey(row: SidebarRow) {
  return `${row.nested ? "thread" : "channel"}-${row.target.id}`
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
  const confirm = useDangerConfirm()
  const {
    sidebarWidth,
    setSidebarWidth,
    client,
    stores,
    ui,
    nav,
    shellLayout,
    locale,
    t,
    setInspector,
    toast,
    route,
    navigate,
    sidebarMode,
    setCommandMenuOpen,
  } = useApp()
  const compactChrome = useContext(CompactChrome)
  const projectMenuItems = useUiSlots(ui, "projectMenuItem")
  const sidebarItems = useUiSlots(ui, "sidebarItem")
  const allWorkspaces = useStore(stores.workspace)
  const workspaces = useMemo(
    () => allWorkspaces.filter(isProjectWorkspace),
    [allWorkspaces],
  )
  const allChannels = useStore(stores.channel)
  const channels = useMemo(() => {
    const ids = new Set(workspaces.map((ws) => ws.id))
    return allChannels.filter((channel) => ids.has(channel.workspaceId))
  }, [workspaces, allChannels])
  const threads = useStore(stores.thread)
  const agents = useStore(stores.agent)
  const gates = useStore(stores.gate)
  const activity = useActivityInput()
  const tasks = useStore(stores.delegatedTask)
  const runsByProject = useMemo(() => groupProjectRuns(tasks), [tasks])
  const worktrees = useStore(stores.worktree)
  const messages = useStore(stores.message)
  const sends = useMemo(() => lastHumanSends(messages), [messages])
  const labels = sidebarLabels[locale]
  const [filter, setFilter] = useState<Filter>("active")
  const [sort, setSort] = useState<Sort>("recent")
  const [now, setNow] = useState(Date.now)
  useEffect(() => {
    const timer = setInterval(() => setNow(Date.now()), 60000)
    return () => clearInterval(timer)
  }, [])
  const selected = route?.kind === "channel" ? route.channelId : undefined
  const projectRows = useMemo(
    () =>
      Map.groupBy(
        sidebarRows(channels, threads, sends, activity, filter, sort, selected),
        (row) => row.channel.workspaceId,
      ),
    [channels, threads, sends, activity, filter, sort, selected],
  )
  const finished = useMemo(() => {
    const ids = new Set<string>()
    for (const rows of projectRows.values())
      for (const row of rows) {
        if (
          row.nested ||
          row.main ||
          row.archived ||
          row.run ||
          row.target.pinnedAt ||
          row.channel.id === selected ||
          row.summary.busy ||
          !row.thread
        )
          continue
        if (activity.turns.get(row.thread.id)?.at(-1)?.status !== "completed")
          continue
        if (
          Array.from(row.summary.threadIds).some(
            (id) => activity.threads.get(id)?.pinnedAt,
          )
        )
          continue
        ids.add(row.channel.id)
      }
    return ids
  }, [projectRows, selected, activity])
  const latestFinished = useRef(finished)
  useEffect(() => {
    latestFinished.current = finished
  }, [finished])
  const [renaming, setRenaming] = useState<string | null>(null)

  const visibleThreads = threads.filter((th) => !isSubagentThread(th))

  const [expandedOverrides, setExpandedOverrides] = useState<
    Record<string, boolean>
  >({})

  const asideRef = useRef<HTMLElement>(null)
  const rowButtons = useRef(new Map<string, HTMLButtonElement>())
  const [editing, setEditing] = useState<string | null>(null)
  const [quickAdd, setQuickAdd] = useState<{
    id: string
    left: number
    top: number
  } | null>(null)
  const isCompact = sidebarWidth < SIDEBAR_COMPACT_THRESHOLD
  const { dragging: draggingSidebar, gripProps } = useWidthResize({
    width: sidebarWidth,
    min: SIDEBAR_WIDTH_MIN,
    max: SIDEBAR_WIDTH_MAX,
    defaultWidth: SIDEBAR_WIDTH_DEFAULT,
    preview(width) {
      const aside = asideRef.current
      if (!aside) return
      aside.style.width = `${width}px`
      aside.dataset.compact = String(width < SIDEBAR_COMPACT_THRESHOLD)
    },
    commit: setSidebarWidth,
  })
  function openChannel(channel: Channel) {
    navigate({
      kind: "channel",
      channelId: channel.id,
      threadId: mainRootThreadId(visibleThreads, channel.id),
    })
  }
  async function deleteChannel(channel: Channel, next: Channel) {
    if (!(await confirm(t.confirmDeleteConversation, t.deleteConversation)))
      return
    const channelId = channel.id
    await client.call("channel.delete", { channelId })
    stores.channel.set((prev) => prev.filter((c) => c.id !== channelId))
    stores.thread.set((prev) => prev.filter((th) => th.channelId !== channelId))
    if (route && "channelId" in route && route.channelId === channelId) {
      setInspector(null)
      openChannel(next)
    }
  }

  const pendingGates = gates.filter(isHumanGate)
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

  function more(id: string, items: DropdownMenuItem[]) {
    return (
      <DropdownMenu
        trigger={<Ellipsis aria-hidden size={15} />}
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
      title: formatErrorMessage(error),
      tone: "fail",
    })
  }

  async function removeProject(ws: Workspace) {
    if (!(await confirm(t.confirmRemoveProject, t.removeProject))) return
    const remaining = stores.workspace
      .getSnapshot()
      .filter((w) => w.id !== ws.id)
    stores.workspace.set(() => remaining)
    if (activeWorkspaceId === ws.id) {
      setInspector(null)
      const project = remaining.find(isProjectWorkspace)
      const next =
        project && findWorkspaceChannels(channels, project.id).mainChannel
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
    if (!(await confirm(t.confirmDeleteThread, t.deleteThread))) return
    stores.thread.set((prev) => prev.filter((th) => th.id !== thread.id))
    if (active)
      navigate({
        kind: "channel",
        channelId: thread.channelId,
        threadId: mainRootThreadId(visibleThreads, thread.channelId),
      })
    try {
      const { retainedWorktreeIds } = await client.call<{
        retainedWorktreeIds: string[]
      }>("thread.delete", { threadId: thread.id })
      if (retainedWorktreeIds?.length)
        toast.show({
          tone: "warn",
          title: `${t.worktreesKept} · ${retainedWorktreeIds.length}`,
          action: {
            label: t.workspaces,
            onClick: () => navigate({ kind: "settings-workspaces" }),
          },
        })
    } catch (error) {
      stores.thread.set((prev) => upsertEntity(prev, thread))
      report(error)
    }
  }

  async function organize(
    row: SidebarRow,
    change: { archived: boolean } | { pinned: boolean },
  ) {
    const method = "archived" in change ? "setArchived" : "setPinned"
    if (row.nested) {
      const updated = await client.call<Thread>(`thread.${method}`, {
        threadId: row.target.id,
        ...change,
      })
      stores.thread.set((prev) => upsertEntity(prev, updated))
    } else {
      const updated = await client.call<Channel>(`channel.${method}`, {
        channelId: row.target.id,
        ...change,
      })
      stores.channel.set((prev) => upsertEntity(prev, updated))
    }
  }
  function openRow(row: SidebarRow) {
    navigate({
      kind: "channel",
      channelId: row.channel.id,
      threadId: row.thread?.id ?? "",
    })
  }
  async function archive(row: SidebarRow, rows: SidebarRow[]) {
    const siblings = rows.filter(
      (other) =>
        other.nested === row.nested &&
        (!row.nested || other.channel.id === row.channel.id),
    )
    const index = siblings.indexOf(row)
    const next =
      siblings[index + 1] ??
      siblings[index - 1] ??
      rows.find(
        (other) =>
          other !== row && (row.nested || other.channel.id !== row.channel.id),
      )
    await organize(row, { archived: !row.archived })
    if (
      selected === row.channel.id &&
      (!row.nested ||
        (route?.kind === "channel" && route.threadId === row.target.id))
    ) {
      setInspector(null)
      if (next) openRow(next)
      else navigate({ kind: "start", workspaceId: row.channel.workspaceId })
    }
    requestAnimationFrame(() => {
      const target = next
        ? rowButtons.current.get(rowKey(next))
        : asideRef.current?.querySelector<HTMLElement>(
            '[data-testid="sidebar-filter"]',
          )
      target?.focus()
    })
  }
  async function archiveFinished(rows: SidebarRow[]) {
    if (!(await confirm(`${labels.finished} (${rows.length})`, labels.archive)))
      return
    const archived: SidebarRow[] = []
    for (const row of rows) {
      if (!latestFinished.current.has(row.channel.id)) continue
      try {
        await organize(row, { archived: true })
        archived.push(row)
      } catch (error) {
        report(error)
      }
    }
    if (archived.length)
      toast.show({
        title: `${labels.archived} · ${archived.length}`,
        durationMs: 8000,
        action: {
          label: labels.undo,
          onClick: () => {
            for (const row of archived)
              void organize(row, { archived: false }).catch(report)
          },
        },
      })
  }

  const settingsGroups = [
    {
      title: t.settingsPersonal,
      entries: [
        {
          kind: "settings-preferences",
          label: t.generalAppearance,
          icon: SlidersHorizontal,
        },
      ],
    },
    {
      title: t.settingsWorkspace,
      entries: [
        { kind: "settings-workspaces", label: t.workspaces, icon: Folder },
        {
          kind: "settings-acp-agents",
          label: t.agentsPermissions,
          icon: Terminal,
        },
        { kind: "settings-agents", label: t.agents, icon: Bot },
      ],
    },
    {
      title: t.settingsExtensions,
      entries: [
        { kind: "settings-plugins", label: t.pluginsMcp, icon: Blocks },
      ],
    },
    {
      title: null,
      entries: [{ kind: "settings-daemon", label: t.system, icon: Server }],
    },
  ] as const
  const macDesktop = isMacDesktop()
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
      <ResizeGrip
        {...gripProps("right")}
        data-testid="sidebar-resize-handle"
        aria-label={t.sidebarResizeHint}
        className="inset-y-0 right-0 z-10"
      />
      <div
        className={`flex h-full w-full flex-col gap-2 overflow-x-hidden pb-3.5 pt-2 ${
          compactChrome ? "overflow-y-hidden" : "overflow-y-auto"
        }`}
      >
        <div
          className={`flex h-[46px] shrink-0 items-center justify-between ${
            compactChrome
              ? `-mx-2.5 border-b border-hairline ${
                  macDesktop ? "app-drag pl-[84px] pr-2.5" : "px-4"
                }`
              : macDesktop
                ? "app-drag pl-[74px] pr-1.5"
                : "px-1.5"
          }`}
          data-testid="sidebar-header"
        >
          {sidebarMode === "settings" && !compactChrome ? (
            <button
              aria-label={t.backToApp}
              className="inline-flex h-8 w-8 cursor-pointer items-center justify-center rounded-[var(--r-sm)] text-ink-primary/80 transition-colors hover:bg-hover hover:text-ink-primary"
              data-testid="sidebar-back-button"
              onClick={onBackToApp}
              title={t.backToApp}
              type="button"
            >
              <ArrowLeft aria-hidden size={16} strokeWidth={1.75} />
            </button>
          ) : !collapsed ? (
            <div className="flex items-center gap-1.5">
              <button
                aria-label={t.sidebarCollapse}
                className="inline-flex h-8 w-8 cursor-pointer items-center justify-center rounded-[var(--r-sm)] text-ink-primary/80 transition-colors hover:bg-hover hover:text-ink-primary"
                data-testid="sidebar-toggle"
                onClick={() => shellLayout?.toggleSidebar()}
                title={t.sidebarCollapse}
                type="button"
              >
                <PanelLeft aria-hidden size={16} strokeWidth={1.75} />
              </button>
              {!compactChrome && (
                <button
                  aria-label={t.search}
                  className="inline-flex h-8 w-8 cursor-pointer items-center justify-center rounded-[var(--r-sm)] text-ink-primary/80 transition-colors hover:bg-hover hover:text-ink-primary"
                  data-testid="header-search-button"
                  onClick={() => setCommandMenuOpen(true)}
                  title={`${t.search} (⌘K)`}
                  type="button"
                >
                  <Search aria-hidden size={16} strokeWidth={1.75} />
                </button>
              )}
            </div>
          ) : null}
        </div>

        {sidebarMode === "settings" ? (
          <nav className="flex min-h-0 flex-col gap-4 overflow-y-auto pt-2">
            {settingsGroups.map(({ title, entries }) => (
              <div key={entries[0].kind} className="flex flex-col gap-0.5">
                {title ? (
                  <h3 className="px-2.5 pb-1 text-xs font-medium text-ink-muted">
                    {title}
                  </h3>
                ) : (
                  <hr className="mx-2 mb-2 border-t-[0.5px] border-hairline" />
                )}
                {entries.map((entry) => {
                  const active =
                    route?.kind === entry.kind ||
                    (entry.kind === "settings-plugins" &&
                      route?.kind === "settings-plugin-panel")
                  return (
                    <button
                      className={`flex h-[34px] cursor-pointer items-center gap-2.5 rounded-[8px] px-2.5 text-left text-[14px] transition-colors ${
                        active
                          ? "bg-active font-medium text-ink-primary"
                          : "text-ink-primary/80 hover:bg-hover hover:text-ink-primary"
                      }`}
                      data-active={active}
                      aria-current={active ? "page" : undefined}
                      data-testid={`nav-${entry.kind}`}
                      key={entry.kind}
                      onClick={() => navigate({ kind: entry.kind })}
                      type="button"
                    >
                      <entry.icon
                        aria-hidden
                        className="shrink-0"
                        size={16}
                        strokeWidth={1.75}
                      />
                      <span className="truncate">{entry.label}</span>
                    </button>
                  )
                })}
              </div>
            ))}
          </nav>
        ) : (
          <>
            <nav className="flex flex-col gap-0.5">
              <button
                className={`flex h-[34px] cursor-pointer items-center gap-2.5 rounded-[8px] px-2.5 text-left text-[14px] transition-colors ${
                  route?.kind === "start"
                    ? "bg-active font-medium text-ink-primary"
                    : "font-normal text-ink-primary/80 hover:bg-hover hover:text-ink-primary"
                }`}
                data-active={route?.kind === "start"}
                data-testid="nav-new-conversation"
                onClick={() =>
                  navigate({ kind: "start", workspaceId: activeWorkspaceId })
                }
                type="button"
              >
                <Plus
                  aria-hidden
                  className="shrink-0 text-ink-muted"
                  size={16}
                  strokeWidth={1.75}
                />
                <span className="truncate">{t.newThread}</span>
              </button>

              <button
                className={`flex h-[34px] cursor-pointer items-center justify-between rounded-[8px] px-2.5 text-left text-[14px] transition-colors ${
                  route?.kind === "needs-you"
                    ? "bg-active font-medium text-ink-primary"
                    : "font-normal text-ink-primary/80 hover:bg-hover hover:text-ink-primary"
                }`}
                data-active={route?.kind === "needs-you"}
                data-testid="nav-needs-you"
                onClick={() => navigate({ kind: "needs-you" })}
                type="button"
              >
                <span className="flex min-w-0 items-center gap-2.5">
                  <Clock
                    aria-hidden
                    className="shrink-0 text-ink-muted"
                    size={16}
                    strokeWidth={1.75}
                  />
                  <span className="truncate">{t.needsYou}</span>
                </span>
                {pendingGates.length > 0 ? (
                  <span className="inline-flex h-5 shrink-0 items-center rounded-[5px] bg-status-warn px-[7px] text-[12px] font-medium leading-none text-status-warn-fg tabular-nums">
                    {pendingGates.length}
                  </span>
                ) : null}
              </button>
            </nav>
            {sidebarItems.map((item) => (
              <Button
                variant="ghost"
                size="lg"
                className="justify-start"
                data-testid={`sidebar-slot-${item.id}`}
                key={item.id}
                onClick={() => {
                  if (item.onSelect) item.onSelect()
                  else if (item.mainViewId) nav?.setMainView(item.mainViewId)
                  else if (item.mount)
                    navigate({ kind: "sidebar-item", itemId: item.id })
                }}
              >
                {item.iconMount && <SlotMount inline mount={item.iconMount} />}
                <span className="truncate">
                  {item.getLabel?.() ?? item.title}
                </span>
              </Button>
            ))}

            <SidebarBots />
            <div className="flex flex-col gap-1">
              <div className="flex items-center justify-between px-2.5 pb-[2px] pt-2 text-[12.5px] font-medium text-ink-muted">
                <span>{t.projects}</span>
                <span className="inline-flex items-center gap-1.5 tabular-nums">
                  <DropdownMenu
                    triggerTestId="sidebar-filter"
                    ariaLabel={labels.filter}
                    align="right"
                    trigger={
                      <span className="inline-flex items-center gap-1">
                        {labels[filter]}
                        <SlidersHorizontal size={12} aria-hidden />
                      </span>
                    }
                    triggerClassName="h-6 rounded px-1 text-[11px] hover:bg-hover"
                    items={[
                      ...(
                        [
                          "active",
                          "needs",
                          "unread",
                          "archived",
                          "runs",
                        ] as const
                      ).map((id) => ({
                        id,
                        label: labels[id],
                        icon: filter === id ? <Check size={12} /> : undefined,
                        onSelect: () => setFilter(id),
                      })),
                      ...(["recent", "created"] as const).map((id) => ({
                        id,
                        label: labels[id],
                        icon: sort === id ? <Check size={12} /> : undefined,
                        separatorBefore: id === "recent",
                        onSelect: () => setSort(id),
                      })),
                    ]}
                  />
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

                const runs = runsByProject.get(ws.id)
                const badge = runs && (
                  <BotActivityBadge
                    busy={runs.busy}
                    humanGateCount={runs.tasks.reduce(
                      (count, task) =>
                        count +
                        (activity.gates.get(task.childThreadId)?.length ?? 0),
                      0,
                    )}
                  />
                )
                const peers = channels.filter((ch) => ch.workspaceId === ws.id)
                const rows = projectRows.get(ws.id) ?? []
                const candidates = rows.filter(
                  (row) => !row.nested && finished.has(row.channel.id),
                )
                return (
                  <div className="flex flex-col gap-0.5" key={ws.id}>
                    <div className="group relative flex h-[32px] items-center rounded-[8px] pl-1.5 pr-2 hover:bg-hover has-[[aria-haspopup='menu'][aria-expanded='true']]:bg-hover">
                      {renaming === ws.id ? (
                        <InlineRenameInput
                          title={ws.name}
                          label={t.renameProject}
                          className="min-w-0 flex-1 rounded bg-surface px-1 text-[13.5px] text-ink-primary shadow-hairline"
                          onFinish={(name) => {
                            setRenaming(null)
                            if (name)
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
                          className="flex min-w-0 flex-1 cursor-pointer items-center gap-1.5 text-left text-[13.5px] font-medium text-ink-primary"
                          data-testid={`project-toggle-${ws.id}`}
                          onClick={() => toggleProject(ws.id)}
                          title={ws.name}
                          type="button"
                        >
                          <ChevronRight
                            aria-hidden
                            className={`shrink-0 text-ink-muted transition-transform ${
                              expanded ? "rotate-90" : ""
                            }`}
                            size={14}
                            strokeWidth={1.75}
                          />
                          <span className="truncate">{ws.name}</span>
                          {!expanded && badge && (
                            <span className="ml-auto inline-flex shrink-0 items-center group-hover:invisible group-focus-within:invisible group-has-[[aria-haspopup='menu'][aria-expanded='true']]:invisible [@media(hover:none)]:mr-11 [@media(hover:none)]:visible!">
                              {badge}
                            </span>
                          )}
                        </button>
                      )}

                      {renaming !== ws.id && (
                        <div className="absolute right-1 flex items-center gap-0.5 rounded-md pl-1 group-hover:bg-hover group-focus-within:bg-hover group-has-[[aria-haspopup='menu'][aria-expanded='true']]:bg-hover">
                          <button
                            aria-label={t.newThread}
                            className="inline-flex h-5 w-5 shrink-0 cursor-pointer items-center justify-center rounded-[5px] text-ink-muted opacity-0 transition-[opacity,background-color,color] hover:bg-active hover:text-ink-primary group-hover:opacity-100 group-focus-within:opacity-100 [@media(hover:none)]:opacity-100"
                            data-testid={`add-thread-${ws.id}`}
                            onClick={() =>
                              navigate({ kind: "start", workspaceId: ws.id })
                            }
                            title={t.newThread}
                            type="button"
                          >
                            +
                          </button>

                          {more(`project-more-${ws.id}`, [
                            {
                              id: "new-thread",
                              label: t.newThread,
                              icon: (
                                <Plus
                                  aria-hidden
                                  size={14}
                                  strokeWidth={1.75}
                                />
                              ),
                              onSelect: () =>
                                navigate({ kind: "start", workspaceId: ws.id }),
                            },
                            {
                              id: "rename",
                              label: t.renameProject,
                              icon: (
                                <Pencil
                                  aria-hidden
                                  size={14}
                                  strokeWidth={1.75}
                                />
                              ),
                              onSelect: () => setRenaming(ws.id),
                            },
                            {
                              id: "archive-finished",
                              label: labels.finished,
                              disabled: !candidates.length,
                              onSelect: () => void archiveFinished(candidates),
                            },
                            ...projectMenuItems.flatMap((slot) =>
                              slot
                                .getItems({
                                  workspaceId: ws.id,
                                  rootPath: ws.rootPath,
                                  threadId:
                                    activeWorkspaceId === ws.id &&
                                    route?.kind === "channel"
                                      ? (route.threadId ??
                                        mainRootThreadId(
                                          visibleThreads,
                                          route.channelId,
                                        ))
                                      : undefined,
                                })
                                .map((item, index) => ({
                                  ...item,
                                  separatorBefore: index === 0,
                                  id: `${slot.id}:${item.id}`,
                                  onSelect: () =>
                                    void Promise.resolve()
                                      .then(() => item.onSelect())
                                      .catch(report),
                                })),
                            ),
                            {
                              id: "remove",
                              label: t.removeProject,
                              icon: (
                                <Trash2
                                  aria-hidden
                                  size={14}
                                  strokeWidth={1.75}
                                />
                              ),
                              destructive: true,
                              separatorBefore: true,
                              onSelect: () => void removeProject(ws),
                            },
                          ])}
                        </div>
                      )}
                    </div>

                    {expanded ? (
                      <div className="flex flex-col gap-0.5 pl-2.5">
                        {rows.map((entry) => {
                          const { channel, thread, nested, target, temporary } =
                            entry
                          const id = channel.id
                          const title = nested
                            ? (thread?.title ?? target.id.slice(0, 8))
                            : conversationDisplayTitle(
                                channel,
                                thread,
                                agents,
                                t.mainThread,
                              )
                          const active =
                            route?.kind === "channel" &&
                            selected === id &&
                            (route.threadId === thread?.id ||
                              (!nested && !route.threadId))
                          const leadId =
                            thread?.activeAgentProfileId ?? channel.leadAgentId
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
                              Number(b.id === leadId) - Number(a.id === leadId),
                          )
                          const next = peers.find((c) => c.id !== id)
                          const key = rowKey(entry)
                          const organization: DropdownMenuItem[] = [
                            {
                              id: "pin",
                              label: target.pinnedAt
                                ? labels.unpin
                                : labels.pin,
                              onSelect: () =>
                                void organize(entry, {
                                  pinned: !target.pinnedAt,
                                }).catch(report),
                            },
                            {
                              id: "archive",
                              label: entry.archived
                                ? labels.unarchive
                                : labels.archive,
                              onSelect: () =>
                                void archive(entry, rows).catch(report),
                            },
                          ]
                          const items: DropdownMenuItem[] =
                            nested && thread
                              ? [
                                  ...organization,
                                  {
                                    id: "delete",
                                    label: t.deleteThread,
                                    destructive: true,
                                    onSelect: () =>
                                      void deleteThread(thread, active),
                                  },
                                ]
                              : [
                                  ...(isCompact
                                    ? members.map((agent) => ({
                                        id: `member-${agent.id}`,
                                        label: agent.name,
                                        description:
                                          agent.id === channel.leadAgentId
                                            ? t.lead
                                            : undefined,
                                        icon: (
                                          <AgentAvatar
                                            size="xs"
                                            name={agent.name}
                                            kind={agent.kind}
                                            avatar={agent.avatar}
                                            providerId={agent.providerId}
                                          />
                                        ),
                                        disabled: true,
                                        onSelect: () => {},
                                      }))
                                    : []),
                                  ...organization,
                                  {
                                    id: "add",
                                    label: t.addAgentToThread,
                                    icon: (
                                      <UserPlus
                                        aria-hidden
                                        size={14}
                                        strokeWidth={1.75}
                                      />
                                    ),
                                    onSelect: () => {
                                      const row = rowButtons.current.get(key)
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
                                    icon: (
                                      <Pencil
                                        aria-hidden
                                        size={14}
                                        strokeWidth={1.75}
                                      />
                                    ),
                                    onSelect: () => setEditing(id),
                                  },
                                  {
                                    id: "delete",
                                    label: t.deleteConversation,
                                    icon: (
                                      <Trash2
                                        aria-hidden
                                        size={14}
                                        strokeWidth={1.75}
                                      />
                                    ),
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
                            <div key={key}>
                              {temporary && (
                                <Button
                                  variant="ghost"
                                  size="sm"
                                  onClick={() => setFilter("runs")}
                                >
                                  <ArrowLeft size={12} />
                                  {labels.back}
                                </Button>
                              )}
                              {!nested && editing === id ? (
                                <InlineRenameInput
                                  title={title}
                                  label={t.renameConversation}
                                  className="min-w-0 flex-1 rounded bg-surface px-1 text-[14px] shadow-hairline"
                                  onFinish={(name) => {
                                    setEditing(null)
                                    if (name)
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
                                <ThreadRow
                                  row={entry}
                                  title={title}
                                  members={members}
                                  active={active}
                                  tree={worktrees.find(
                                    (w) => w.id === thread?.worktreeId,
                                  )}
                                  now={now}
                                  compact={isCompact}
                                  buttonRef={(node) => {
                                    if (node) rowButtons.current.set(key, node)
                                    else rowButtons.current.delete(key)
                                  }}
                                  onOpen={() => openRow(entry)}
                                  items={items}
                                />
                              )}
                              {!nested &&
                                quickAdd?.id === id &&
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
                            </div>
                          )
                        })}
                      </div>
                    ) : null}
                    {runs && (
                      <ProjectBotRuns
                        projectId={ws.id}
                        projectName={ws.name}
                        visible={expanded}
                        tasks={runs.tasks}
                        badge={badge}
                      />
                    )}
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
