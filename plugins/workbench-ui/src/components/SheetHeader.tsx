import type { ReactNode } from "react"
import { useMemo } from "react"
import { useApp } from "../app-context.js"
import { useStore } from "../hooks.js"
import { createStore } from "../stores.js"

function ExpandSidebarIcon() {
  return (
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
  )
}

function SearchIcon() {
  return (
    <svg
      aria-hidden
      fill="none"
      height="14"
      stroke="currentColor"
      strokeWidth="1.45"
      viewBox="0 0 16 16"
      width="14"
    >
      <circle cx="7.2" cy="7.2" r="4.8" />
      <path d="M11 11l3 3" strokeLinecap="round" />
    </svg>
  )
}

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
    shellLayout,
    t,
    route,
    navigate,
    inspector,
    setCommandMenuOpen,
    setDaemonSwitcherOpen,
  } = useApp()
  const daemon = useStore(stores.daemon)
  const gates = useStore(stores.gate)
  const fallbackCollapsed = useMemo(() => createStore(false), [])
  const sidebarCollapsed = useStore(
    shellLayout?.sidebarCollapsed ?? fallbackCollapsed,
  )
  const fallbackMainView = useMemo(() => createStore<string | null>(null), [])
  const mainViewStore = nav?.mainView ?? fallbackMainView

  const pendingGates = gates.filter((gate) => gate.status === "pending")
  const topbarPills = ui?.get("topbarPill") ?? []
  const mainViews = ui?.get("mainView") ?? []
  const unconfigured = daemon.endpoint === null || daemon.state === "idle"
  const offline = daemon.state === "auth_failed" || daemon.state === "offline"
  const isThreadRoute = route?.kind === "channel" || route?.kind === "dm"
  const chromeReserveWidth =
    inspector !== null ? "w-0" : isThreadRoute ? "w-[96px]" : "w-[36px]"

  return (
    <header
      className={`flex h-[46px] shrink-0 items-center justify-between gap-2 overflow-hidden px-5 ${borderless ? "" : "border-b border-hairline"}`}
    >
      <div className="flex min-w-0 flex-1 items-center gap-2.5 overflow-x-auto [scrollbar-width:none]">
        {sidebarCollapsed ? (
          <div className="flex shrink-0 items-center gap-1">
            <button
              aria-label={t.sidebarExpand}
              className="inline-flex h-6 w-6 shrink-0 cursor-pointer items-center justify-center rounded-[var(--r-sm)] text-ink-secondary transition-colors hover:bg-hover hover:text-ink-primary"
              data-testid="sidebar-toggle"
              onClick={() => shellLayout?.toggleSidebar()}
              title={t.sidebarExpand}
              type="button"
            >
              <ExpandSidebarIcon />
            </button>
            <button
              aria-label={t.search}
              className="inline-flex h-6 w-6 shrink-0 cursor-pointer items-center justify-center rounded-[var(--r-sm)] text-ink-secondary transition-colors hover:bg-hover hover:text-ink-primary"
              data-testid="header-search-button"
              onClick={() => setCommandMenuOpen(true)}
              title={t.search}
              type="button"
            >
              <SearchIcon />
            </button>
          </div>
        ) : null}
        {left}
        {unconfigured ? (
          <button
            className="shrink-0 cursor-pointer rounded-[var(--r-sm)] bg-status-warn px-2 py-1 text-[12px] font-medium text-status-warn-fg"
            data-testid="connect-banner"
            onClick={() => setDaemonSwitcherOpen(true)}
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
      </div>
      <div className="flex shrink-0 items-center">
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
          {actions}
        </div>
        <div
          aria-hidden
          className={`chrome-reserve shrink-0 ${chromeReserveWidth}`}
          data-testid="sheet-header-chrome-reserve"
        />
      </div>
    </header>
  )
}
