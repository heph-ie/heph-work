import {
  autoUpdate,
  computePosition,
  flip,
  offset,
  type Placement,
  shift,
  size,
} from "@floating-ui/dom"
import {
  type RefObject,
  useCallback,
  useEffectEvent,
  useLayoutEffect,
} from "react"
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
  /** For vertical menus, anchor the start edge this far inside the trigger end. */
  anchorEndInset?: number
  minWidth?: number
  matchTriggerWidth?: boolean
  maxHeight?: number
  restoreFocus?: boolean
}

const layers = new Map<HTMLElement, RefObject<HTMLElement | null>>()

// A portal is logically inside every layer that contains its trigger.
function inside(layer: HTMLElement, path: EventTarget[]): boolean {
  if (path.includes(layer)) return true
  for (const [trigger, child] of layers) {
    if (child.current && layer.contains(trigger) && inside(child.current, path))
      return true
  }
  return false
}

/** Positions a portalled layer. Call close(false) for Tab or a trigger toggle. */
export function useFloatingLayer({
  open,
  pending = false,
  triggerRef,
  layerRef,
  onClose,
  placement = "bottom-start",
  gap = 6,
  anchorEndInset,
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

  const dismiss = useEffectEvent(close)
  const active = open || pending
  useLayoutEffect(() => {
    const trigger = triggerRef.current
    if (!active || !trigger) return
    layers.set(trigger, layerRef)
    const doc = trigger.ownerDocument
    const outside = (event: MouseEvent) => {
      const path = event.composedPath()
      if (
        !path.includes(trigger) &&
        !(layerRef.current && inside(layerRef.current, path))
      )
        dismiss(false)
    }
    function handleEscape(event: KeyboardEvent) {
      if (
        event.key !== "Escape" ||
        event.defaultPrevented ||
        isImeCompositionKey(event) ||
        Array.from(layers.keys()).at(-1) !== trigger
      )
        return
      event.preventDefault()
      event.stopPropagation()
      dismiss()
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
  }, [active, triggerRef, layerRef])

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
          offset(({ rects }) => ({
            mainAxis: gap,
            crossAxis:
              anchorEndInset === undefined
                ? 0
                : rects.reference.width - anchorEndInset,
          })),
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
    anchorEndInset,
    placement,
    minWidth,
    matchTriggerWidth,
    maxHeight,
  ])
  return close
}
