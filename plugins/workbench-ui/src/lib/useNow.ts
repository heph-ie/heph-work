import { useEffect, useState } from "react"

const listeners = new Set<(now: number) => void>()
let timer: ReturnType<typeof setInterval> | undefined

function tick() {
  const now = Date.now()
  for (const update of listeners) update(now)
}

/** Disabled consumers retain their last tick without keeping the clock alive. */
export function useNow(enabled = true) {
  const [now, setNow] = useState(Date.now)
  useEffect(() => {
    if (!enabled) return
    setNow(Date.now())
    listeners.add(setNow)
    timer ??= setInterval(tick, 1000)
    return () => {
      listeners.delete(setNow)
      if (listeners.size === 0) {
        clearInterval(timer)
        timer = undefined
      }
    }
  }, [enabled])
  return now
}
