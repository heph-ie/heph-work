export interface DiscoverState {
  query: string
  category: string
  filter:
    | "available"
    | "all"
    | "compatible"
    | "supported"
    | "unverified"
    | "unsupported"
  sort: "recommended" | "downloads" | "stars"
}

const key = "heph.pendingPluginRestartContext"

export interface PluginRestartContext {
  endpoint?: string
  pluginsTab: "plugins" | "discover"
  selectedPluginId: string | null
  discover?: DiscoverState
}

export function savePluginRestart(context: PluginRestartContext | null) {
  try {
    if (context) sessionStorage.setItem(key, JSON.stringify(context))
    else sessionStorage.removeItem(key)
  } catch {
    // Storage may be disabled. Restart must still work.
  }
}

export function consumePluginRestart(endpoint: string) {
  try {
    const raw = sessionStorage.getItem(key)
    if (!raw) return
    sessionStorage.removeItem(key)
    const context: PluginRestartContext = JSON.parse(raw)
    if (context.endpoint !== endpoint) return
    if (context.pluginsTab !== "plugins" && context.pluginsTab !== "discover")
      return
    const state = context.discover
    if (
      state &&
      (typeof state.query !== "string" ||
        typeof state.category !== "string" ||
        ![
          "available",
          "all",
          "compatible",
          "supported",
          "unverified",
          "unsupported",
        ].includes(state.filter) ||
        !["recommended", "downloads", "stars"].includes(state.sort))
    )
      return
    return context
  } catch {
    return
  }
}
