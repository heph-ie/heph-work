import { Clock, PanelLeft, Search } from "lucide-react"
import type { ReactNode } from "react"
import { useContext, useMemo } from "react"
import { useApp, usePluginInspector } from "../app-context.js"
import { useStore, useUiSlots } from "../hooks.js"
import { isMacDesktop } from "../lib/desktop.js"
import { createStore } from "../stores.js"
import { DaemonUpdateNotice } from "./DaemonUpdateNotice.js"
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
  hideConnectBanner = false,
  borderless = false,
}: {
  left: ReactNode
  actions?: ReactNode
  hideConnectBanner?: boolean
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
  const sidebarItems = useUiSlots(ui, "sidebarItem")
  const sidebarMainViewIds = useMemo(
    () =>
      new Set(
        sidebarItems
          .map((item) => item.mainViewId)
          .filter((id): id is string => Boolean(id)),
      ),
    [sidebarItems],
  )
  const mainViews = useUiSlots(ui, "mainView").filter(
    (view) => !sidebarMainViewIds.has(view.id),
  )
  const unconfigured = daemon.endpoint === null || daemon.state === "idle"
  const offline = daemon.state === "auth_failed" || daemon.state === "offline"
  const isThreadRoute = route?.kind === "channel"
  const inspectorOpen = usePluginInspector() !== null || inspector !== null
  const chromeReserveWidth = inspectorOpen
    ? "w-5"
    : isThreadRoute
      ? "w-[128px]"
      : "w-[56px]"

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
            {!hideConnectBanner && unconfigured ? (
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
            <DaemonUpdateNotice />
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
            {sidebarCollapsed && pendingGates.length > 0 ? (
              <button
                aria-label={`${t.needsYou} (${pendingGates.length})`}
                title={`${t.needsYou} (${pendingGates.length})`}
                className="relative inline-flex size-8 cursor-pointer items-center justify-center rounded-[var(--r-sm)] text-ink-secondary hover:bg-hover hover:text-ink-primary"
                data-testid="global-needs-you-badge"
                onClick={() => navigate({ kind: "needs-you" })}
                type="button"
              >
                <Clock aria-hidden size={16} />
                <span
                  aria-hidden
                  className="absolute -right-1 top-0 rounded-full bg-status-warn px-1 text-[10px] font-medium text-status-warn-fg tabular-nums"
                >
                  {pendingGates.length}
                </span>
              </button>
            ) : null}
            {actions}
          </div>
          <div
            aria-hidden
            className={`app-no-drag chrome-reserve h-full shrink-0 ${chromeReserveWidth}`}
            style={
              !inspectorOpen
                ? { marginRight: "var(--heph-edge-extra, 0px)" }
                : undefined
            }
            data-testid="sheet-header-chrome-reserve"
          />
        </div>
      )}
    </header>
  )
}
