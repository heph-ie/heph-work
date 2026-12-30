import { type ReactNode, useState } from "react"

export function StreamViewport({
  children,
}: {
  children: (overlay: HTMLDivElement | null) => ReactNode
}) {
  const [overlay, setOverlay] = useState<HTMLDivElement | null>(null)
  return (
    <div className="relative min-h-0 flex-1">
      <div className="h-full overflow-y-auto" data-testid="stream-viewport">
        {children(overlay)}
      </div>
      <div
        ref={setOverlay}
        className="pointer-events-none absolute inset-x-0 bottom-3 z-20 flex justify-center"
      />
    </div>
  )
}
