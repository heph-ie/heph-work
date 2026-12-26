import { useEffect, useRef, useState } from "react"
import { useApp } from "../app-context.js"
import { Button } from "../primitives/Button.js"
import type { BottomTerminalState } from "../routes.js"
import { TerminalDrawer } from "./TerminalDrawer.js"

export const BOTTOM_TERMINAL_HEIGHT_STORAGE_KEY = "heph.bottomTerminalHeight"
export const BOTTOM_TERMINAL_MIN_HEIGHT = 160
export const BOTTOM_TERMINAL_MAX_HEIGHT = 520
export const BOTTOM_TERMINAL_DEFAULT_HEIGHT = 240

export function clampBottomTerminalHeight(height: number): number {
  if (!Number.isFinite(height)) {
    return BOTTOM_TERMINAL_DEFAULT_HEIGHT
  }
  return Math.min(
    BOTTOM_TERMINAL_MAX_HEIGHT,
    Math.max(BOTTOM_TERMINAL_MIN_HEIGHT, Math.round(height)),
  )
}

function readStoredHeight(): number {
  try {
    const raw = window.localStorage.getItem(BOTTOM_TERMINAL_HEIGHT_STORAGE_KEY)
    if (raw === null) {
      return BOTTOM_TERMINAL_DEFAULT_HEIGHT
    }
    const parsed = Number.parseFloat(raw)
    return Number.isFinite(parsed)
      ? clampBottomTerminalHeight(parsed)
      : BOTTOM_TERMINAL_DEFAULT_HEIGHT
  } catch {
    return BOTTOM_TERMINAL_DEFAULT_HEIGHT
  }
}

function persistHeight(height: number): void {
  try {
    window.localStorage.setItem(
      BOTTOM_TERMINAL_HEIGHT_STORAGE_KEY,
      String(clampBottomTerminalHeight(height)),
    )
  } catch {
    // Ignore storage quota or private-mode restrictions.
  }
}

function TerminalTabIcon({ active }: { active: boolean }) {
  return (
    <svg
      aria-hidden="true"
      className={`h-3 w-3 shrink-0 ${
        active ? "text-ink-primary" : "text-ink-muted"
      }`}
      fill="none"
      stroke="currentColor"
      strokeLinecap="round"
      strokeLinejoin="round"
      strokeWidth="1.5"
      viewBox="0 0 16 16"
    >
      <path d="M3 5l3 3-3 3M8 11h5" />
    </svg>
  )
}

function TabCloseIcon() {
  return (
    <svg
      aria-hidden="true"
      className="h-2.5 w-2.5"
      fill="none"
      stroke="currentColor"
      strokeLinecap="round"
      strokeWidth="1.6"
      viewBox="0 0 16 16"
    >
      <path d="M4.5 4.5l7 7M11.5 4.5l-7 7" />
    </svg>
  )
}

function PlusIcon() {
  return (
    <svg
      aria-hidden="true"
      className="h-3.5 w-3.5"
      fill="none"
      stroke="currentColor"
      strokeLinecap="round"
      strokeWidth="1.5"
      viewBox="0 0 16 16"
    >
      <path d="M8 3.5v9M3.5 8h9" />
    </svg>
  )
}

function ChevronDownIcon() {
  return (
    <svg
      aria-hidden="true"
      className="h-3.5 w-3.5"
      fill="none"
      stroke="currentColor"
      strokeLinecap="round"
      strokeLinejoin="round"
      strokeWidth="1.5"
      viewBox="0 0 16 16"
    >
      <path d="M4 6l4 4 4-4" />
    </svg>
  )
}

/**
 * Vertically resizable, keep-alive multi-tab bottom terminal drawer
 * (`160px–520px`, persisted under `localStorage["heph.bottomTerminalHeight"]`)
 * with smooth CSS Grid `grid-rows-[1fr] ↔ grid-rows-[0fr]` slide animation
 * and `inert` isolation when hidden so mounted PTYs stay alive.
 */
export function BottomTerminalDrawer({
  state,
  onHide,
  onSelectTab,
  onAddTab,
  onCloseTab,
}: {
  state: BottomTerminalState
  onHide: () => void
  onSelectTab: (tabId: string) => void
  onAddTab: () => void
  onCloseTab: (tabId: string) => void
}) {
  const { t } = useApp()
  const [height, setHeight] = useState<number>(() => readStoredHeight())
  const [dragging, setDragging] = useState(false)

  const heightRef = useRef(height)
  heightRef.current = height
  const dragCleanupRef = useRef<(() => void) | null>(null)

  useEffect(() => {
    return () => {
      dragCleanupRef.current?.()
    }
  }, [])

  if (state.tabs.length === 0) {
    return null
  }

  const activeTab =
    state.tabs.find((tab) => tab.id === state.activeTabId) ?? state.tabs[0]

  function startResize(event: React.MouseEvent<HTMLDivElement>) {
    event.preventDefault()
    dragCleanupRef.current?.()
    const startY = event.clientY
    const startHeight = heightRef.current
    setDragging(true)

    const onMove = (moveEvent: MouseEvent) => {
      const next = clampBottomTerminalHeight(
        startHeight + (startY - moveEvent.clientY),
      )
      heightRef.current = next
      setHeight(next)
    }
    const cleanup = () => {
      window.removeEventListener("mousemove", onMove)
      window.removeEventListener("mouseup", onUp)
      if (dragCleanupRef.current === cleanup) {
        dragCleanupRef.current = null
      }
    }
    const onUp = () => {
      cleanup()
      setDragging(false)
      persistHeight(heightRef.current)
    }
    dragCleanupRef.current = cleanup
    window.addEventListener("mousemove", onMove)
    window.addEventListener("mouseup", onUp)
  }

  function onResizeKeyDown(event: React.KeyboardEvent<HTMLDivElement>) {
    if (event.key !== "ArrowUp" && event.key !== "ArrowDown") {
      return
    }
    event.preventDefault()
    const delta = event.key === "ArrowUp" ? 16 : -16
    const next = clampBottomTerminalHeight(heightRef.current + delta)
    heightRef.current = next
    setHeight(next)
    persistHeight(next)
  }

  return (
    <div
      className={`grid shrink-0 overflow-clip ${
        state.open ? "grid-rows-[1fr]" : "grid-rows-[0fr]"
      } ${dragging ? "" : "panel-slide-y"}`}
      data-height={height}
      data-open={state.open}
      data-resizing={dragging || undefined}
      data-testid="bottom-terminal-drawer"
      inert={!state.open || undefined}
    >
      <div className="min-h-0 overflow-hidden">
        <section
          aria-label={t.terminal}
          className={`relative flex flex-col border-t border-hairline bg-surface ${
            dragging ? "select-none" : ""
          }`}
          data-height={height}
          style={{ height }}
        >
          {/* Top-edge drag divider: moving up increases drawer height. */}
          {/* biome-ignore lint/a11y/useSemanticElements: interactive resize handle uses separator role */}
          <div
            aria-label={t.terminalResize}
            aria-orientation="horizontal"
            aria-valuemax={BOTTOM_TERMINAL_MAX_HEIGHT}
            aria-valuemin={BOTTOM_TERMINAL_MIN_HEIGHT}
            aria-valuenow={height}
            className="group absolute top-0 right-2 left-2 z-20 flex h-2 cursor-row-resize items-start justify-center focus-visible:outline-none"
            data-testid="bottom-terminal-resize-handle"
            onKeyDown={onResizeKeyDown}
            onMouseDown={startResize}
            role="separator"
            tabIndex={0}
          >
            <span
              className={`h-[2px] w-full rounded-full transition-colors ${
                dragging
                  ? "bg-accent"
                  : "bg-transparent group-hover:bg-border-strong"
              }`}
            />
          </div>

          {/* Compact 34px Codeg-style TerminalTabBar header. */}
          <div className="flex h-[34px] shrink-0 items-center justify-between gap-2 border-b border-hairline bg-tray/40 px-2">
            <div className="flex min-w-0 flex-1 items-center gap-1">
              <div
                aria-label={t.terminal}
                className="flex min-w-0 items-center gap-0.5 overflow-x-auto"
                role="tablist"
              >
                {state.tabs.map((tab, index) => {
                  const isActive = tab.id === activeTab?.id
                  const label = tab.title || `Shell ${index + 1}`
                  return (
                    <div
                      className={`group flex h-[26px] max-w-[180px] shrink-0 items-center rounded-[var(--r-sm)] transition-colors ${
                        isActive
                          ? "bg-surface text-ink-primary shadow-hairline"
                          : "text-ink-muted hover:bg-hover/70 hover:text-ink-secondary"
                      }`}
                      key={tab.id}
                    >
                      <button
                        aria-selected={isActive}
                        className="flex h-full min-w-0 flex-1 items-center gap-1.5 pr-1 pl-2 text-left text-[11.5px] font-medium"
                        data-testid={`terminal-tab-${tab.id}`}
                        onClick={() => onSelectTab(tab.id)}
                        role="tab"
                        type="button"
                      >
                        <TerminalTabIcon active={isActive} />
                        <span className="truncate">{label}</span>
                      </button>
                      <button
                        aria-label={t.closeTerminalTab}
                        className={`mr-1 flex h-4 w-4 shrink-0 items-center justify-center rounded-[4px] text-ink-muted transition-colors hover:bg-hover hover:text-ink-primary ${
                          isActive
                            ? "opacity-75 hover:opacity-100"
                            : "opacity-0 group-focus-within:opacity-75 group-hover:opacity-75 hover:opacity-100"
                        }`}
                        data-testid={`terminal-tab-close-${tab.id}`}
                        onClick={(event) => {
                          event.stopPropagation()
                          onCloseTab(tab.id)
                        }}
                        type="button"
                      >
                        <TabCloseIcon />
                      </button>
                    </div>
                  )
                })}
              </div>

              <Button
                aria-label={t.newTerminalTab}
                data-testid="bottom-terminal-add-tab"
                onClick={onAddTab}
                size="icon-sm"
                variant="ghost"
              >
                <PlusIcon />
              </Button>
            </div>

            <div className="flex shrink-0 items-center gap-1.5">
              {activeTab?.cwd ? (
                <span
                  className="max-w-[260px] truncate rounded-[var(--r-sm)] bg-hover/70 px-1.5 py-0.5 font-mono text-[10.5px] text-ink-muted"
                  title={activeTab.cwd}
                >
                  {activeTab.cwd}
                </span>
              ) : null}

              <Button
                aria-label={t.hideTerminal}
                data-testid="bottom-terminal-close"
                onClick={onHide}
                size="icon-sm"
                variant="ghost"
              >
                <ChevronDownIcon />
              </Button>
            </div>
          </div>

          <div className="flex min-h-0 flex-1 flex-col overflow-hidden">
            {state.tabs.map((tab) => (
              <TerminalDrawer
                active={tab.id === activeTab?.id}
                channelId={state.channelId}
                cwd={tab.cwd}
                embedded
                key={tab.id}
                onClose={() => onCloseTab(tab.id)}
                threadId={tab.threadId}
                title={tab.title}
                visible={state.open}
                workspaceId={state.workspaceId}
              />
            ))}
          </div>
        </section>
      </div>
    </div>
  )
}
