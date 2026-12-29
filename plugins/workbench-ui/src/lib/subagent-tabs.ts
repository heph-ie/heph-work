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
