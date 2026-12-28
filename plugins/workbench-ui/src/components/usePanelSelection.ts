import { useState } from "react"

// Mount lazily. A keep-alive panel reopened from its icon retains the
// resource it was displaying until a new navigation supplies params.
export function usePanelSelection<
  T extends { params?: Record<string, unknown> },
>(selection: T | null, keepAlive?: boolean) {
  const [last, setLast] = useState(selection)
  if (!keepAlive) return selection
  if (!selection || (last && !selection.params)) return last
  if (selection !== last) setLast(selection)
  return selection
}
