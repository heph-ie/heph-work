import type { Scope } from "../../client/module-loader.js"

export function snapshot<T>(value: T) {
  const listeners = new Set<() => void>()
  return {
    getSnapshot: () => value,
    subscribe(fn: () => void) {
      listeners.add(fn)
      return () => listeners.delete(fn)
    },
    set(next: T) {
      if (Object.is(next, value)) return
      value = next
      for (const fn of [...listeners]) fn()
    },
  }
}
export function observe<T>(
  scope: Scope,
  source: ReturnType<typeof snapshot<T>>,
) {
  return {
    getSnapshot: source.getSnapshot,
    subscribe: (fn: () => void) => scope.track(source.subscribe(fn)),
  }
}

export interface TabDefinition {
  kind: string
  title: (address: string) => string
  multiple?: boolean
}
export interface Tab {
  id: string
  kind: string
  contentId: string
  title: string
}
class OwnerState {
  unpinned = snapshot<readonly string[]>([])
  definitions = snapshot<readonly TabDefinition[]>([])
  tabs = snapshot<readonly Tab[]>([])
  activeId?: string
  expanded = false

  open(kind: string) {
    const contentId = `sidebar://${kind}`
    const definition = this.definitions
      .getSnapshot()
      .find((d) => d.kind === kind)
    const tabs = this.tabs.getSnapshot()
    const existing = tabs.find((tab) => tab.id === kind)
    const tab = existing ?? {
      id: kind,
      kind,
      contentId,
      title: definition?.title(contentId) ?? kind,
    }
    this.activeId = kind
    this.expanded = true
    if (!existing) this.tabs.set([...tabs, tab])
  }
  close(id: string) {
    const tabs = this.tabs.getSnapshot()
    const next = tabs.filter((t) => t.id !== id)
    if (next.length === tabs.length) return
    if (this.activeId === id) this.activeId = next.at(-1)?.id
    if (!next.length) this.expanded = false
    this.tabs.set(next)
  }
}
// entries is a stable function shared only by scopes of one slot registry.
const registries = new WeakMap<object, OwnerState>()
export function ownerState(entries: object) {
  let state = registries.get(entries)
  if (!state) {
    state = new OwnerState()
    registries.set(entries, state)
  }
  return state
}
