import type { LocaleRuntime } from "../../client/locale.js"
import type { Scope } from "../../client/module-loader.js"
import type { createSlots } from "../../client/slots.js"
import type { FrameAdapter } from "../shell/index.js"
import { unsupported } from "../unsupported.js"
import { observe, ownerState, snapshot, type TabDefinition } from "./state.js"

type Slots = ReturnType<ReturnType<typeof createSlots>>
type Component = Parameters<Slots["register"]>[1]
const panelsSlot = "sidebar.panellist"
const rightSlot = "sidebar.right.pane.tab"
const toolSlot = "tool.call.toolview"
interface OwnerContext {
  slots: Slots
  scope: Scope
  layout: FrameAdapter["layout"]
  locale: LocaleRuntime
}
export function createOwners({ slots, layout, scope, locale }: OwnerContext) {
  const state = ownerState(slots.entries)
  const renderer = {
    ...slots,
    mount: () => unsupported("uiRenderer.mount"),
    install: () => unsupported("renderer.install"),
    provideRoot: () => unsupported("renderer.provideRoot"),
  }
  const readPanels = () =>
    slots.entriesOfSlot(panelsSlot).map(({ id, label, order }) => ({
      id,
      order: order ?? 0,
      label: locale.resolveText(
        typeof label === "function" ? label() : (label ?? id),
      ),
    }))
  const panels = snapshot(readPanels())
  const sync = () => {
    const next = readPanels()
    const current = panels.getSnapshot()
    if (
      next.length === current.length &&
      next.every(
        ({ id, label, order }, i) =>
          id === current[i].id &&
          label === current[i].label &&
          order === current[i].order,
      )
    )
      return
    panels.set(next)
  }
  slots.subscribe(panelsSlot, sync)
  scope.track(locale.subscribe(sync))
  const sidebar = {
    panels: observe(scope, panels),
    panelInfo: layout.panelInfo,
    entryPins: observe(scope, state.unpinned),
    toggleSidebar: layout.toggleSidebar,
    selectPanel: layout.selectPanel,
    setPinned(id: string, pinned: boolean) {
      const ids = state.unpinned.getSnapshot()
      if (scope.disposed || id === "plugins" || pinned !== ids.includes(id))
        return
      state.unpinned.set(
        pinned ? ids.filter((entry) => entry !== id) : [...ids, id],
      )
    },
    registerPanel(
      options: { id: string; label?: unknown; order?: number },
      component: Component,
    ) {
      if (!options.id.trim()) throw new TypeError("Missing sidebar panel id")
      return slots.register({ ...options, name: panelsSlot }, component)
    },
    replaceRoot: () => unsupported("sidebar.replaceRoot"),
  }
  const definitions = observe(scope, state.definitions)
  const sidebarRightTabs = {
    entries: definitions.getSnapshot,
    subscribe: definitions.subscribe,
    get: (kind: string) =>
      definitions.getSnapshot().find((d) => d.kind === kind),
    register(definition: TabDefinition) {
      if (!definition.kind.trim() || typeof definition.title !== "function")
        throw new TypeError("Invalid tab definition")
      if (definition.multiple) unsupported("sidebarRightTabs.multiple")
      if (sidebarRightTabs.get(definition.kind))
        throw new Error("Duplicate tab kind")
      state.definitions.set([...definitions.getSnapshot(), definition])
      return scope.track(() => {
        state.definitions.set(
          definitions.getSnapshot().filter((d) => d !== definition),
        )
        state.close(definition.kind)
      })
    },
    claim: () => unsupported("sidebarRightTabs.claim"),
  }
  const sidebarRight = {
    tabs: sidebarRightTabs,
    registerTab: (key: string, component: Component) =>
      slots.register({ name: rightSlot, key }, component),
    openTab(
      kind: string,
      options?: {
        preferNewPane?: boolean
        paneId?: string
        replaceTab?: string
      },
    ) {
      if (options?.preferNewPane || options?.paneId || options?.replaceTab)
        unsupported("sidebarRight.placement")
      if (
        !sidebarRightTabs.get(kind) &&
        !slots.entriesOfSlot(rightSlot).some((e) => e.id === kind)
      )
        throw new Error(`Unknown sidebar tab: ${kind}`)
      if (!scope.disposed) state.open(kind)
    },
    active: () => state.tabs.getSnapshot().find((t) => t.id === state.activeId),
    close: (id: string) => state.close(id),
    focus(id: string) {
      if (state.tabs.getSnapshot().some((t) => t.id === id)) state.open(id)
    },
    hide(id: string) {
      if (state.activeId === id) state.expanded = false
    },
    toggleExpanded() {
      if (state.activeId) state.expanded = !state.expanded
    },
    isExpanded: () =>
      state.expanded && layout.panelInfo.getSnapshot().selectedPanelId === null,
    split: () => unsupported("sidebarRight.split"),
    float: () => unsupported("sidebarRight.float"),
    dock: () => unsupported("sidebarRight.dock"),
    openResource: () => unsupported("sidebarRight.openResource"),
    openContent: () => unsupported("sidebarRight.openContent"),
  }
  const toolUi = {
    registerToolView(
      key: string,
      component: Component,
      options?: { priority?: number; locale?: string },
    ) {
      if (!key.trim()) throw new TypeError("Missing tool name")
      return slots.register({ ...options, name: toolSlot, key }, component)
    },
    getToolView: (key: string) =>
      slots.entriesOfSlot(toolSlot).find((e) => e.id === key)?.component,
    renderToolView: (key: string, props: Record<string, unknown>) =>
      slots.renderSlot(
        toolSlot,
        { ...props, toolName: key },
        { entryKey: key },
      ),
    executeTool: () => unsupported("toolUi.executeTool"),
  }
  return { renderer, sidebar, sidebarRight, sidebarRightTabs, toolUi }
}
