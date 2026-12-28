import {
  autoUpdate,
  computePosition,
  flip,
  offset,
  type Placement,
  shift,
  size,
} from "@floating-ui/dom"
import { type RefObject, useCallback, useLayoutEffect } from "react"
import { isImeCompositionKey } from "./ime.js"

export interface FloatingLayerOptions {
  open: boolean
  /** Keep dismissal active while waiting for a delayed tooltip. */
  pending?: boolean
  triggerRef: RefObject<HTMLElement | null>
  layerRef: RefObject<HTMLElement | null>
  onClose: () => void
  placement?: Placement
  gap?: number
  minWidth?: number
  matchTriggerWidth?: boolean
  maxHeight?: number
  restoreFocus?: boolean
}

const layers = new Set<HTMLElement>()

/** Positions a portalled layer. Call close(false) for Tab or a trigger toggle. */
export function useFloatingLayer({
  open,
  pending = false,
  triggerRef,
  layerRef,
  onClose,
  placement = "bottom-start",
  gap = 6,
  minWidth,
  matchTriggerWidth = false,
  maxHeight,
  restoreFocus = true,
}: FloatingLayerOptions) {
  const close = useCallback(
    (refocus = restoreFocus) => {
      onClose()
      if (refocus) triggerRef.current?.focus()
    },
    [onClose, restoreFocus, triggerRef],
  )

  const active = open || pending
  useLayoutEffect(() => {
    const trigger = triggerRef.current
    if (!active || !trigger) return
    layers.add(trigger)
    const doc = trigger.ownerDocument
    const outside = (event: MouseEvent) => {
      const path = event.composedPath()
      if (
        !path.includes(trigger) &&
        !(layerRef.current && path.includes(layerRef.current))
      )
        close(false)
    }
    function handleEscape(event: KeyboardEvent) {
      if (
        event.key !== "Escape" ||
        event.defaultPrevented ||
        isImeCompositionKey(event) ||
        Array.from(layers).at(-1) !== trigger
      )
        return
      event.preventDefault()
      event.stopPropagation()
      close()
    }
    doc.addEventListener("pointerdown", outside, true)
    doc.addEventListener("mousedown", outside, true)
    doc.addEventListener("keydown", handleEscape, true)
    return () => {
      layers.delete(trigger)
      doc.removeEventListener("pointerdown", outside, true)
      doc.removeEventListener("mousedown", outside, true)
      doc.removeEventListener("keydown", handleEscape, true)
    }
  }, [active, triggerRef, layerRef, close])

  useLayoutEffect(() => {
    const trigger = triggerRef.current
    const layer = layerRef.current
    if (!open || !trigger || !layer) return
    const { style } = layer
    style.position = "fixed"
    if (minWidth) style.width = "max-content"
    style.left = "-9999px"
    style.top = "0px"
    const padding = 8
    let generation = 0
    const cleanup = autoUpdate(trigger, layer, () => {
      const current = ++generation
      void computePosition(trigger, layer, {
        strategy: "fixed",
        placement,
        middleware: [
          offset(gap),
          flip({ padding }),
          shift({ padding }),
          size({
            padding,
            apply({ availableWidth, availableHeight, rects }) {
              if (current !== generation) return
              const width = Math.max(
                minWidth ?? 0,
                matchTriggerWidth ? rects.reference.width : 0,
              )
              if (width)
                style.minWidth = `${availableWidth > 0 ? Math.min(width, availableWidth) : width}px`
              if (width && availableWidth > 0)
                style.maxWidth = `${availableWidth}px`
              if (availableHeight > 0)
                style.maxHeight = `${Math.min(maxHeight ?? Infinity, availableHeight)}px`
            },
          }),
        ],
      }).then(({ x, y }) => {
        if (current !== generation) return
        style.left = `${x}px`
        style.top = `${y}px`
      })
    })
    return () => {
      generation++
      cleanup()
    }
  }, [
    open,
    triggerRef,
    layerRef,
    gap,
    placement,
    minWidth,
    matchTriggerWidth,
    maxHeight,
  ])
  return close
}
