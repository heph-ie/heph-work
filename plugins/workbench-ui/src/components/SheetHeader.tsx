import { PanelLeft, Search } from "lucide-react"
import type { ReactNode } from "react"
import { useContext, useMemo } from "react"
import { useApp } from "../app-context.js"
import { useStore, useUiSlots } from "../hooks.js"
import { isMacDesktop } from "../lib/desktop.js"
import { createStore } from "../stores.js"
import { OpenInMenu } from "./OpenInMenu.js"
import { CompactChrome } from "./OverlayHost.js"

/**
 * Single 46px borderless-feeling sheet header (App Shell Inset).
 * Consolidates sidebar expand (only when collapsed), route title & live
 * status, connection banners, plugin topbar pills/views, global Needs-you
 * pill, and view-specific right controls into one crisp hairline bar.
 */
export function SheetHeader({
  left,
  actions,
  borderless = false,
}: {
  left: ReactNode
  actions?: ReactNode
  borderless?: boolean
}) {
  const {
    client,
    stores,
    ui,
    nav,
    sidebarCollapsed,
    shellLayout,
    t,
    route,
    navigate,
    inspector,
    setCommandMenuOpen,
  } = useApp()
  const compact = useContext(CompactChrome)
  const daemon = useStore(stores.daemon)
  const gates = useStore(stores.gate)
  const fallbackMainView = useMemo(() => createStore<string | null>(null), [])
  const mainViewStore = nav?.mainView ?? fallbackMainView

  const pendingGates = gates.filter((gate) => gate.status === "pending")
  const topbarPills = useUiSlots(ui, "topbarPill")
  const mainViews = useUiSlots(ui, "mainView")
  const unconfigured = daemon.endpoint === null || daemon.state === "idle"
  const offline = daemon.state === "auth_failed" || daemon.state === "offline"
  const isThreadRoute = route?.kind === "channel"
  const channels = useStore(stores.channel)
  const workspaces = useStore(stores.workspace)
  const channelWorkspaceId =
    route?.kind === "channel"
      ? channels.find((channel) => channel.id === route.channelId)?.workspaceId
      : undefined
  const activeWorkspaceId = workspaces.find(
    (workspace) => workspace.id === channelWorkspaceId,
  )?.id
  const chromeReserveWidth =
    inspector !== null ? "w-5" : isThreadRoute ? "w-[128px]" : "w-[56px]"

  const macDesktop = isMacDesktop()
  return (
    <header
      className={`flex h-[46px] shrink-0 items-center justify-between gap-2 overflow-hidden ${
        macDesktop ? "app-drag" : ""
      } ${
        macDesktop && sidebarCollapsed ? "pl-[76px]" : "pl-5"
      } ${borderless ? "" : "border-b border-hairline"}`}
    >
      <div className="flex min-w-0 flex-1 items-center gap-2.5 overflow-x-auto [scrollbar-width:none]">
        {sidebarCollapsed && !compact ? (
          <div className="flex shrink-0 items-center gap-1.5">
            <button
              aria-label={t.sidebarExpand}
              className="inline-flex h-8 w-8 shrink-0 cursor-pointer items-center justify-center rounded-[var(--r-sm)] text-ink-primary/80 transition-colors hover:bg-hover hover:text-ink-primary"
              data-testid="sidebar-toggle"
              onClick={() => shellLayout?.toggleSidebar()}
              title={t.sidebarExpand}
              type="button"
            >
              <PanelLeft aria-hidden size={16} strokeWidth={1.75} />
            </button>
            {!compact && (
              <button
                aria-label={t.search}
                className="inline-flex h-8 w-8 shrink-0 cursor-pointer items-center justify-center rounded-[var(--r-sm)] text-ink-primary/80 transition-colors hover:bg-hover hover:text-ink-primary"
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
        {!compact && (
          <>
            {left}
            {unconfigured ? (
              <button
                className="shrink-0 cursor-pointer rounded-[var(--r-sm)] bg-status-warn px-2 py-1 text-[12px] font-medium text-status-warn-fg"
                data-testid="connect-banner"
                onClick={() => navigate({ kind: "settings-daemon" })}
                type="button"
              >
                {t.connectPrompt} · {t.connect}
              </button>
            ) : offline ? (
              <button
                className="shrink-0 cursor-pointer rounded-[var(--r-sm)] bg-status-fail px-2 py-1 text-[12px] font-medium text-status-fail-fg"
                data-testid="auth-retry"
                onClick={() => client.retry()}
                type="button"
              >
                {t.authFailed} · {t.connect}
              </button>
            ) : null}
            {daemon.missedEvents ? (
              <span className="shrink-0 text-[11px] text-status-warn-fg">
                {t.missedEvents}
              </span>
            ) : null}
          </>
        )}
      </div>
      {!compact && (
        <div className="flex h-full shrink-0 items-center">
          <div className="flex shrink-0 items-center gap-2">
            {topbarPills.map((pill) => (
              <button
                className={`inline-flex h-6 cursor-pointer items-center rounded-[var(--r-sm)] px-2 text-[12px] font-medium transition-colors ${
                  pill.active
                    ? "bg-accent-soft text-accent-text"
                    : "text-ink-secondary hover:bg-hover hover:text-ink-primary"
                }`}
                data-testid={`topbar-pill-${pill.id}`}
                key={pill.id}
                onClick={() => pill.onToggle?.()}
                type="button"
              >
                {pill.label}
              </button>
            ))}
            {mainViews.map((view) => (
              <button
                className="inline-flex h-6 cursor-pointer items-center rounded-[var(--r-sm)] px-2 text-[12px] font-medium text-ink-secondary transition-colors hover:bg-hover hover:text-ink-primary"
                data-testid={`main-view-${view.id}`}
                key={view.id}
                onClick={() => mainViewStore.set(() => view.id)}
                type="button"
              >
                {view.title}
              </button>
            ))}
            {pendingGates.length > 0 && route?.kind !== "needs-you" ? (
              <button
                className="inline-flex h-5 cursor-pointer items-center gap-1 rounded-[5px] bg-status-warn px-[7px] text-[12px] font-medium text-status-warn-fg tabular-nums transition-opacity hover:opacity-90"
                data-testid="global-needs-you-badge"
                onClick={() => navigate({ kind: "needs-you" })}
                type="button"
              >
                <span
                  aria-hidden
                  className="h-1.5 w-1.5 rounded-full"
                  style={{ background: "var(--status-warn-dot)" }}
                />
                {t.needsYou} {pendingGates.length}
              </button>
            ) : null}
            {activeWorkspaceId && (
              <div className="app-no-drag">
                <OpenInMenu
                  workspaceId={activeWorkspaceId}
                  compact
                  testId="header-open-in-menu"
                />
              </div>
            )}
            {actions}
          </div>
          <div
            aria-hidden
            className={`app-no-drag chrome-reserve h-full shrink-0 ${chromeReserveWidth}`}
            data-testid="sheet-header-chrome-reserve"
          />
        </div>
      )}
    </header>
  )
}
