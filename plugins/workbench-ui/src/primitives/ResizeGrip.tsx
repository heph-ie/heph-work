import type { ResizeGripProps } from "@heph/ui"
import {
  type MouseEvent as ReactMouseEvent,
  useEffect,
  useRef,
  useState,
} from "react"
import { isImeCompositionKey } from "../lib/ime.js"

export { ResizeGrip, type ResizeGripProps } from "@heph/ui"

// Preview directly on the panel once per frame. A drag writes preferences
// only on release, even if the window loses focus before the last frame.
export function useWidthResize({
  width,
  min,
  max,
  defaultWidth,
  step = 16,
  scale = 1,
  measure = () => ({ width, max }),
  preview,
  commit,
}: {
  width: number
  min: number
  max: number
  defaultWidth: number
  step?: number
  scale?: number
  measure?: (mode: "drag" | "key") => { width: number; max: number }
  preview: (width: number) => void
  commit: (width: number) => void
}) {
  const [dragging, setDragging] = useState(false)
  const stop = useRef<(() => void) | null>(null)
  useEffect(() => () => stop.current?.(), [])

  function gripProps(edge: "left" | "right"): ResizeGripProps {
    const direction = edge === "left" ? -1 : 1
    const clamp = (value: number, limit: number) =>
      Math.min(max, limit, Math.max(min, Math.round(value)))
    function start(event: ReactMouseEvent<HTMLDivElement>, pointerId?: number) {
      if (event.button !== 0 || stop.current) return
      event.preventDefault()
      const grip = event.currentTarget
      const startX = event.clientX
      const initial = measure("drag")
      const listeners = new AbortController()
      const options = { signal: listeners.signal }
      let frame: number | null = null
      let pending: number | null = null
      function move(e: MouseEvent) {
        if ("pointerId" in e && e.pointerId !== pointerId) return
        const delta = direction * scale * (e.clientX - startX)
        pending = clamp(initial.width + delta, initial.max)
        if (frame === null)
          frame = requestAnimationFrame(() => {
            frame = null
            if (pending !== null) preview(pending)
          })
      }
      function cleanup() {
        listeners.abort()
        if (frame !== null) cancelAnimationFrame(frame)
        if (pointerId !== undefined && grip.hasPointerCapture?.(pointerId))
          grip.releasePointerCapture(pointerId)
        stop.current = null
      }
      function finish() {
        cleanup()
        if (pending !== null) {
          preview(pending)
          commit(pending)
        }
        setDragging(false)
      }
      function endPointer(e: PointerEvent) {
        if (pointerId === undefined || e.pointerId === pointerId) finish()
      }
      if (pointerId !== undefined) {
        grip.setPointerCapture?.(pointerId)
        grip.addEventListener("lostpointercapture", endPointer, options)
      }
      stop.current = cleanup
      setDragging(true)
      window.addEventListener(
        pointerId === undefined ? "mousemove" : "pointermove",
        move,
        options,
      )
      window.addEventListener("pointerup", endPointer, options)
      window.addEventListener("pointercancel", endPointer, options)
      window.addEventListener("mouseup", finish, options)
      window.addEventListener("blur", finish, options)
    }
    return {
      orientation: "vertical",
      dragging,
      tabIndex: 0,
      style: { touchAction: "none" },
      "aria-valuemin": min,
      "aria-valuemax": max,
      "aria-valuenow": width,
      onPointerDown: (e) => start(e, e.pointerId),
      onMouseDown: (e) => start(e),
      onDoubleClick: () => commit(defaultWidth),
      onKeyDown(event) {
        if (stop.current || isImeCompositionKey(event)) return
        const key = event.key
        if (key !== "ArrowLeft" && key !== "ArrowRight" && key !== "Home")
          return
        event.preventDefault()
        if (key === "Home") return commit(defaultWidth)
        const current = measure("key")
        const delta = direction * (key === "ArrowRight" ? step : -step)
        commit(clamp(current.width + delta, current.max))
      },
    }
  }
  return { dragging, gripProps }
}
