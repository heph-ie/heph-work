import type { SubagentInspector } from "../routes.js"
import { providerKey } from "./provider-subagents.js"

type Tabs = { keys: string[]; active?: SubagentInspector }
const sessions = new WeakMap<object, Map<string, Tabs>>()

export function subagentTabs(stores: object, parent: string) {
  return sessions.get(stores)?.get(parent)
}

export function rememberedSubagent(stores: object, parent: string) {
  return subagentTabs(stores, parent)?.active
}

export function rememberTabs(stores: object, parent: string, tabs: Tabs) {
  let parents = sessions.get(stores)
  if (!parents) {
    parents = new Map()
    sessions.set(stores, parents)
  }
  if (tabs.keys.length) parents.set(parent, tabs)
  else parents.delete(parent)
}

export function subagentKey(route: SubagentInspector) {
  if (route.origin === "list") return undefined
  return route.origin === "provider"
    ? `provider:${providerKey(route.provider)}`
    : `heph:${route.taskId}`
}

export type TabRoster = {
  keys: string[]
  managedReady: boolean
  providerReady: boolean
}

// The snapshot and lazy provider history arrive independently. Once a
// source has populated, an empty update from it can represent a deletion.
export function reconcileTabs(
  saved: TabRoster,
  roster: ReadonlyMap<string, unknown>,
  selected: string | undefined,
  hydrated: boolean,
): TabRoster {
  const available = Array.from(roster.keys())
  const managedReady =
    hydrated &&
    (saved.managedReady || available.some((key) => key.startsWith("heph:")))
  const providerReady =
    hydrated &&
    (saved.providerReady ||
      available.some((key) => key.startsWith("provider:")))
  const keys = saved.keys.filter(
    (key) =>
      roster.has(key) ||
      !(key.startsWith("provider:") ? providerReady : managedReady),
  )
  if (selected && roster.has(selected) && !keys.includes(selected))
    keys.push(selected)
  return saved.managedReady === managedReady &&
    saved.providerReady === providerReady &&
    keys.length === saved.keys.length &&
    keys.every((key, i) => key === saved.keys[i])
    ? saved
    : { keys, managedReady, providerReady }
}
