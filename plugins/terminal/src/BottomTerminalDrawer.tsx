import type {
  HephClientContext,
  ReadonlyWorkbenchSnapshot,
} from "@heph/plugin-sdk/client"
import { Button } from "@heph/ui"
import { ChevronDown, Plus, Terminal, X } from "lucide-react"
import { useEffect, useRef, useState, useSyncExternalStore } from "react"
import { TerminalDrawer } from "./TerminalDrawer.js"

export const labels = {
  en: {
    terminal: "Terminal",
    toggle: "Toggle bottom terminal",
    open: "Open bottom terminal",
    add: "New terminal tab",
    hide: "Hide terminal",
    close: "Close terminal",
    main: "Main",
  },
  "zh-CN": {
    terminal: "终端",
    toggle: "展开/收起底部终端",
    open: "打开底部终端",
    add: "新建终端标签页",
    hide: "收起底部终端",
    close: "关闭终端",
    main: "主线程",
  },
}
type Target = {
  workspaceId?: string
  threadId: string
  cwd: string
  title: string
}
type Tab = Target & { id: string }

export function terminalTarget(s: ReadonlyWorkbenchSnapshot): Target | null {
  const thread = s.activeThread
  if (!thread) return null
  const channel = s.channels.find((c) => c.id === thread.channelId)
  const workspaceId = channel?.workspaceId ?? s.activeWorkspaceId ?? undefined
  const cwd =
    s.activeWorktreePath ??
    thread.repoPath ??
    s.workspaces.find((w) => w.id === workspaceId)?.rootPath
  if (!cwd) return null
  const main = labels[s.locale].main
  let title = thread.title
  if (channel?.kind === "dm")
    title =
      s.agents.find((a) => a.id === channel.leadAgentId)?.name ?? channel.name
  else if (!title || title.toLowerCase() === "main" || title === main)
    title = channel?.name.trim() || main
  return { workspaceId, threadId: thread.id, cwd, title }
}
export function formatTerminalPath(cwd: string): string {
  const path = cwd.replace(/^\/(?:Users|home)\/[^/]+(?=\/|$)/, "~")
  if (path.length <= 32) return path
  const parts = path.replace(/\/+$/, "").split("/")
  return parts.length > 2 ? `${parts[0]}/…/${parts.at(-1)}` : path
}

export function BottomTerminalDrawer({
  ctx,
  panelId,
  onTabsChange,
}: {
  ctx: HephClientContext
  panelId: string
  onTabsChange: (value: boolean) => void
}) {
  const { workbench, bottomPanel } = ctx
  const snapshot = useSyncExternalStore(
    workbench.subscribe,
    workbench.getSnapshot,
  )
  const open = useSyncExternalStore(bottomPanel.subscribe, () =>
    bottomPanel.isOpen(panelId),
  )
  const t = labels[snapshot.locale]
  const [tabs, setTabs] = useState<Tab[]>([])
  const [activeId, select] = useState("")
  const sequence = useRef(0)
  const active = tabs.find((tab) => tab.id === activeId) ?? tabs[0]

  function add(target: Target) {
    let title = target.title
    let n = tabs.length + 1
    while (!title || tabs.some((tab) => tab.title === title))
      title = `Shell ${n++}`
    const tab = { ...target, title, id: `term_${++sequence.current}` }
    setTabs([...tabs, tab])
    select(tab.id)
    onTabsChange(true)
  }

  // Reopening targets the current checkout. Navigation alone keeps the selected tab.
  const wasOpen = useRef(false)
  useEffect(() => {
    const opening = open && !wasOpen.current
    wasOpen.current = open
    if (!opening && tabs.length) return
    if (!open) return
    const target = terminalTarget(snapshot)
    if (!target) return
    const matches = (tab: Tab) =>
      tab.threadId === target.threadId && tab.cwd === target.cwd
    const existing = active && matches(active) ? active : tabs.find(matches)
    if (existing) select(existing.id)
    else add(target)
  })

  function close(tab: Tab) {
    const remaining = tabs.filter((item) => item !== tab)
    setTabs(remaining)
    if (!remaining.length) {
      onTabsChange(false)
      bottomPanel.close()
    } else if (active === tab)
      select(remaining[Math.max(0, tabs.indexOf(tab) - 1)].id)
  }
  if (!active) return null
  const visible = open && !!snapshot.activeChannelId
  return (
    <div
      className="heph-terminal"
      data-testid="bottom-terminal-drawer"
      data-open={visible}
    >
      <div className="ht-strip">
        <div className="ht-tabs" role="tablist" aria-label={t.terminal}>
          {tabs.map((tab) => (
            <div key={tab.id} className="ht-tab" data-active={tab === active}>
              <button
                type="button"
                role="tab"
                aria-selected={tab === active}
                data-testid={`terminal-tab-${tab.id}`}
                onClick={() => select(tab.id)}
              >
                <Terminal aria-hidden size={12} strokeWidth={1.75} />
                <span>{tab.title}</span>
              </button>
              <button
                type="button"
                className="ht-close"
                aria-label={t.close}
                data-testid={`terminal-tab-close-${tab.id}`}
                onClick={() => close(tab)}
              >
                <X aria-hidden size={10} strokeWidth={1.75} />
              </button>
            </div>
          ))}
        </div>
        <Button
          aria-label={t.add}
          data-testid="bottom-terminal-add-tab"
          onClick={() => add(terminalTarget(snapshot) ?? active)}
          size="icon-sm"
          variant="ghost"
        >
          <Plus aria-hidden size={14} strokeWidth={1.75} />
        </Button>
        <span className="ht-cwd" dir="rtl" title={active.cwd}>
          <bdi dir="ltr">{formatTerminalPath(active.cwd)}</bdi>
        </span>
        <Button
          aria-label={t.hide}
          data-testid="bottom-terminal-close"
          onClick={() => bottomPanel.close()}
          size="icon-sm"
          variant="ghost"
        >
          <ChevronDown aria-hidden size={14} strokeWidth={1.75} />
        </Button>
      </div>
      {tabs.map((tab) => (
        <TerminalDrawer
          key={tab.id}
          ctx={ctx}
          snapshot={snapshot}
          active={tab === active}
          cwd={tab.cwd}
          threadId={tab.threadId}
          workspaceId={tab.workspaceId}
          visible={visible}
        />
      ))}
    </div>
  )
}
