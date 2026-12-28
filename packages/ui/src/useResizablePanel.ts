import { type PointerEvent, useRef, useState } from "react"
import { isImeCompositionKey } from "./ime.js"
import type { ResizeGripProps } from "./ResizeGrip.js"

export interface ResizablePanelOptions {
  /** The panel edge carrying the grip. */
  edge: "left" | "right" | "top" | "bottom"
  size: number
  min: number
  max: number
  step?: number
  /** Pointer multiplier. Use 2 for a centered column. */
  scale?: number
  onResize: (size: number) => void
  onResizeEnd?: (size: number) => void
}

type DragEvent = PointerEvent<HTMLDivElement>

export function useResizablePanel({
  edge,
  size,
  min,
  max,
  step = 16,
  scale = 1,
  onResize,
  onResizeEnd,
}: ResizablePanelOptions) {
  const vertical = edge === "left" || edge === "right"
  const direction = edge === "left" || edge === "top" ? -1 : 1
  const coordinate = vertical ? "clientX" : "clientY"
  const clamp = (value: number) => Math.min(max, Math.max(min, value))
  const current = clamp(size)
  const [dragging, setDragging] = useState(false)
  const drag = useRef<{
    id: number
    start: number
    size: number
    last: number
  } | null>(null)
  function finish(event: DragEvent) {
    const active = drag.current
    if (!active || active.id !== event.pointerId) return
    drag.current = null
    setDragging(false)
    // Pointer up and cancellation implicitly release capture.
    onResizeEnd?.(active.last)
  }
  const gripProps: ResizeGripProps = {
    orientation: vertical ? "vertical" : "horizontal",
    dragging,
    tabIndex: 0,
    style: { touchAction: "none" },
    "aria-valuemin": min,
    "aria-valuemax": max,
    "aria-valuenow": current,
    onPointerDown(event) {
      if (event.button !== 0 || drag.current) return
      event.currentTarget.setPointerCapture(event.pointerId)
      drag.current = {
        id: event.pointerId,
        start: event[coordinate],
        size: current,
        last: current,
      }
      setDragging(true)
    },
    onPointerMove(event) {
      const active = drag.current
      if (!active || active.id !== event.pointerId) return
      active.last = clamp(
        active.size + direction * scale * (event[coordinate] - active.start),
      )
      onResize(active.last)
    },
    onPointerUp: finish,
    onPointerCancel: finish,
    onLostPointerCapture: finish,
    onKeyDown(event) {
      if (drag.current || isImeCompositionKey(event)) return
      const [back, forward] = vertical
        ? ["ArrowLeft", "ArrowRight"]
        : ["ArrowUp", "ArrowDown"]
      if (event.key !== back && event.key !== forward) return
      event.preventDefault()
      const next = clamp(
        current + direction * (event.key === forward ? step : -step),
      )
      onResize(next)
      onResizeEnd?.(next)
    },
  }
  return { dragging, gripProps }
}
