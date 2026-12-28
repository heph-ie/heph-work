import { useResizablePanel } from "@heph/ui"
import { useCallback, useState, useSyncExternalStore } from "react"
import { useApp } from "../app-context.js"
import type { BottomPanelSpec } from "../client-kernel.js"
import { useUiSlots } from "../hooks.js"
import { TypedStorage } from "../lib/async-resource.js"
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
    const initial = clamp(panel.defaultHeight ?? 240)
    return TypedStorage.get(
      key,
      (raw) => (Number.isFinite(Number(raw)) ? clamp(Number(raw)) : initial),
      initial,
    )
  })
  const { dragging, gripProps } = useResizablePanel({
    edge: "top",
    size: height,
    min,
    max,
    onResize: (value) => setHeight(clamp(value)),
    onResizeEnd: (value) => TypedStorage.set(key, String(clamp(value))),
  })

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
        {...gripProps}
        aria-label={panel.title}
        className="top-0 right-2 left-2 z-20"
        data-testid={`bottom-panel-resize-${panel.id}`}
      />
      <SlotMount className="h-full min-h-0" mount={mount} />
    </section>
  )
}
