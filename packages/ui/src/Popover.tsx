import { type ReactNode, useRef } from "react"
import { createPortal } from "react-dom"
import { type FloatingLayerOptions, useFloatingLayer } from "./floating.js"

export interface PopoverProps
  extends Omit<FloatingLayerOptions, "layerRef" | "pending"> {
  children: ReactNode
  className?: string
}

/** Controlled, non-modal portal. The trigger owns its expanded state. */
export function Popover({
  children,
  className = "",
  ...options
}: PopoverProps) {
  const layerRef = useRef<HTMLDivElement>(null)
  useFloatingLayer({ ...options, layerRef })
  if (!options.open || typeof document === "undefined") return null
  return createPortal(
    <div ref={layerRef} className={`fixed z-50 overflow-auto ${className}`}>
      {children}
    </div>,
    document.body,
  )
}
