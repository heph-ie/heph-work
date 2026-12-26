import type { HTMLAttributes } from "react"

export type ResizeGripProps = Omit<HTMLAttributes<HTMLDivElement>, "title"> & {
  orientation: "vertical" | "horizontal"
  dragging?: boolean
  sticky?: boolean
  "data-testid"?: string
}

export function ResizeGrip({
  orientation,
  dragging,
  sticky,
  className = "",
  ...props
}: ResizeGripProps) {
  const vertical = orientation === "vertical"
  return (
    // biome-ignore lint/a11y/useSemanticElements: interactive panel splitter
    <div
      {...props}
      role="separator"
      aria-orientation={orientation}
      className={`group absolute flex justify-center ${sticky ? "items-start" : "items-center"} ${vertical ? "w-3 cursor-col-resize" : "h-3 cursor-row-resize"} ${className}`}
    >
      <span
        aria-hidden
        className={`pointer-events-none shrink-0 rounded-full transition-colors duration-[var(--t-fast)] ${vertical ? "w-1 h-8" : "h-1 w-8"} ${sticky ? "sticky top-1/2 -translate-y-1/2" : ""} ${dragging ? "bg-accent" : "bg-transparent group-hover:bg-[var(--border-strong)]"}`}
      />
    </div>
  )
}
