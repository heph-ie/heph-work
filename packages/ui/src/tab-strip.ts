import { useCallback, useReducer } from "react"

export interface TabStripState<T> {
  tabs: readonly T[]
  selected?: string
}

type Neighbor = "next" | "previous"
// Independent tabs supply a fresh key even when their content is identical.
type Dedup = "select" | "replace" | false

export type TabStripAction<T> =
  | { type: "open"; tab: T; dedup?: Dedup }
  | { type: "select"; key?: string }
  | { type: "close"; key: string; prefer?: Neighbor }

export function tabStripReducer<T extends { key: string }>(
  state: TabStripState<T>,
  action: TabStripAction<T>,
): TabStripState<T> {
  const { tabs, selected } = state
  switch (action.type) {
    case "open": {
      const { tab, dedup = "select" } = action
      const index = dedup ? tabs.findIndex((t) => t.key === tab.key) : -1
      if (index < 0) return { tabs: [...tabs, tab], selected: tab.key }
      if (dedup === "replace")
        return { tabs: tabs.with(index, tab), selected: tab.key }
      return selected === tab.key ? state : { tabs, selected: tab.key }
    }
    case "select":
      if (
        selected === action.key ||
        (action.key !== undefined &&
          !tabs.some((tab) => tab.key === action.key))
      )
        return state
      return { tabs, selected: action.key }
    case "close": {
      const index = tabs.findIndex((tab) => tab.key === action.key)
      if (index < 0) return state
      const next = tabs[index + 1]
      const previous = tabs[index - 1]
      const neighbor =
        action.prefer === "previous" ? (previous ?? next) : (next ?? previous)
      return {
        tabs: tabs.toSpliced(index, 1),
        selected: selected === action.key ? neighbor?.key : selected,
      }
    }
  }
}

export function useTabStripReducer<T extends { key: string }>(
  dedup: Dedup = "select",
  prefer: Neighbor = "next",
) {
  const [{ tabs, selected }, dispatch] = useReducer(tabStripReducer<T>, {
    tabs: [],
  })
  const open = useCallback(
    (tab: T) => dispatch({ type: "open", tab, dedup }),
    [dedup],
  )
  return {
    tabs,
    active: tabs.find((tab) => tab.key === selected),
    open,
    select: (key?: string) => dispatch({ type: "select", key }),
    close: (index: number) => {
      const tab = tabs[index]
      if (tab) dispatch({ type: "close", key: tab.key, prefer })
    },
  }
}
