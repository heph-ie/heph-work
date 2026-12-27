import { useEffect, useRef } from "react"
import type { UiMount } from "../client-kernel.js"

export function SlotMount({
  mount,
  className,
  inline,
}: {
  mount: UiMount
  className?: string
  inline?: boolean
}) {
  const host = useRef<HTMLDivElement>(null)
  useEffect(() => {
    const node = host.current
    if (!node) return
    const cleanup = mount(node)
    return () => {
      // A plugin root may finish unmounting after React commits this effect.
      if (cleanup) cleanup()
      else node.replaceChildren()
    }
  }, [mount])
  const Host = inline ? "span" : "div"
  return <Host className={className} ref={host} />
}
