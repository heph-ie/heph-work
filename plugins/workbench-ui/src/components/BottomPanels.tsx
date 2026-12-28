import {
  useCallback,
  useEffect,
  useRef,
  useState,
  useSyncExternalStore,
} from "react"
import { useApp } from "../app-context.js"
import type { BottomPanelSpec } from "../client-kernel.js"
import { useUiSlots } from "../hooks.js"
import { ResizeGrip } from "../primitives/ResizeGrip.js"
import { SlotMount } from "./SlotMount.js"
import { usePanelSelection } from "./usePanelSelection.js"

type Selection = { panelId: string; params?: Record<string, unknown> }

export function BottomPanels({ isThreadRoute }: { isThreadRoute: boolean }) {
  const { ui } = useApp()
  const panels = useUiSlots(ui, "bottomPanel")
  const controller = ui?.bottomPanel
  const state = useSyncExternalStore(
    controller?.subscribe ?? (() => () => {}),
    controller?.getState ?? (() => null),
  )
  return panels.map((panel) => (
    <BottomPanel
      key={panel.id}
      panel={panel}
      selection={state?.panelId === panel.id ? state : null}
      isThreadRoute={isThreadRoute}
    />
  ))
}

function BottomPanel({
  panel,
  selection,
  isThreadRoute,
}: {
  panel: BottomPanelSpec
  selection: Selection | null
  isThreadRoute: boolean
}) {
  // Route changes hide the active panel without disconnecting its effects.
  // keepAlive also retains it after close or a switch to another panel.
  const retained = usePanelSelection(selection, panel.keepAlive)
  if (!retained) return null
  const visible =
    !!selection && (panel.visibleWhen !== "thread" || isThreadRoute)
  return (
    <PanelDrawer panel={panel} visible={visible} params={retained.params} />
  )
}

function PanelDrawer({
  panel,
  visible,
  params,
}: {
  panel: BottomPanelSpec
  visible: boolean
  params?: Record<string, unknown>
}) {
  const mount = useCallback(
    (container: HTMLElement) => panel.mount(container, params),
    [panel, params],
  )
  const key = `heph.bottomPanelHeight.${panel.id}`
  const min = panel.minHeight ?? 160
  const max = Math.max(min, panel.maxHeight ?? 520)
  const clamp = (value: number) =>
    Math.max(min, Math.min(max, Math.round(value)))
  const [height, setHeight] = useState(() => {
    try {
      const raw = window.localStorage.getItem(key)
      if (raw !== null && Number.isFinite(Number(raw)))
        return clamp(Number(raw))
    } catch {
      // Storage can be unavailable in private mode.
    }
    return clamp(panel.defaultHeight ?? 240)
  })
  const [dragging, setDragging] = useState(false)
  const drag = useRef<AbortController | null>(null)
  useEffect(() => {
    if (!visible) setDragging(false)
    return () => drag.current?.abort()
  }, [visible])

  function persist(value: number) {
    try {
      window.localStorage.setItem(key, String(value))
    } catch {
      // Resizing still works if storage is unavailable.
    }
  }

  function startResize(event: React.MouseEvent<HTMLDivElement>) {
    event.preventDefault()
    drag.current?.abort()
    drag.current = new window.AbortController()
    const { signal } = drag.current
    const startY = event.clientY
    let next = height
    setDragging(true)
    window.addEventListener(
      "mousemove",
      (move) => {
        next = clamp(height + startY - move.clientY)
        setHeight(next)
      },
      { signal },
    )
    window.addEventListener(
      "mouseup",
      () => {
        drag.current?.abort()
        setDragging(false)
        persist(next)
      },
      { signal },
    )
  }

  return (
    <section
      aria-label={panel.title}
      className={`relative shrink-0 overflow-hidden border-t border-hairline bg-surface ${dragging ? "select-none" : ""}`}
      data-testid={`bottom-panel-${panel.id}`}
      data-height={height}
      data-open={visible}
      inert={!visible || undefined}
      hidden={!visible}
      style={{ height }}
    >
      <ResizeGrip
        dragging={dragging}
        aria-label={panel.title}
        orientation="horizontal"
        aria-valuemax={max}
        aria-valuemin={min}
        aria-valuenow={height}
        className="top-0 right-2 left-2 z-20"
        data-testid={`bottom-panel-resize-${panel.id}`}
        onKeyDown={(event) => {
          if (event.key !== "ArrowUp" && event.key !== "ArrowDown") return
          event.preventDefault()
          const next = clamp(height + (event.key === "ArrowUp" ? 16 : -16))
          setHeight(next)
          persist(next)
        }}
        onMouseDown={startResize}
        tabIndex={0}
      />
      <SlotMount className="h-full min-h-0" mount={mount} />
    </section>
  )
}
