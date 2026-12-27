import type {
  MessageRendererSpec,
  UiMount,
  UiService,
} from "@core/workbench-ui"
import { supportedClientSlotNames } from "../contracts/registry.js"
import type { FrameAdapter } from "../suites/shell/index.js"
import type { LocaleRuntime } from "./locale.js"
import type { Scope as PluginScope } from "./module-loader.js"
import type { FrontendRuntime } from "./module-registry.js"

const supported = new Set(supportedClientSlotNames())
type Ui = Pick<UiService, "register">
type Dispose = () => void
type Props = Record<string, unknown>
type Element = ReturnType<FrontendRuntime["react"]["createElement"]>
type Component = (props: Props) => Element | null
interface Options {
  name: string
  id?: string
  key?: string
  label?: unknown
  title?: unknown
  locale?: string
  priority?: number
  order?: number
  chromeMode?: "shared-compact" | "full-bleed"
  inject?: (owner: Props) => Props
  ownerProps?: Props
  store?: unknown
  children?: Props
}
interface Entry extends Options {
  options: Options
  component: Component
  id: string
}
interface Projection {
  entry: Entry
  icon?: Entry
  dispose: Dispose
}
interface Scope {
  extend?(meta: object): { ui: Ui }
  fiber?: { isLive: boolean }
}

export function createSlots(
  runtime: FrontendRuntime,
  ui: Ui | undefined,
  selectPanel: (id: string | null) => void,
  locale: LocaleRuntime,
  ctx?: Scope,
  frameAdapter?: Pick<FrameAdapter, "requestCompactChrome">,
) {
  const { react, reactDOMClient } = runtime
  const h = react.createElement
  const registrations = new Set<Entry>()
  const projections = new Map<string, Projection>()
  const listeners = new Set<{
    name?: string
    notify: Dispose
    scope: PluginScope
  }>()
  let nextId = 0
  let nextMount = 0

  class Boundary extends react.Component<{ children?: Element }> {
    state = { failed: false }
    static getDerivedStateFromError() {
      return { failed: true }
    }
    render() {
      return this.state.failed ? null : this.props.children
    }
  }

  function Content({ entry, owner }: { entry: Entry; owner: Props }) {
    react.useSyncExternalStore(locale.subscribe, locale.getSnapshot)
    return h(entry.component, {
      t: locale.bind(entry.locale ?? entry.id),
      ...entry.ownerProps,
      ...owner,
      ...entry.inject?.(owner),
    })
  }

  function project(entry: Entry, icon?: Entry): Projection {
    const { name, id, order } = entry
    const unmounts = new Set<Dispose>()
    // UiService registers its undo through this.ctx.effect. Capture just this
    // registration on a derived Cordis context so a shadowed slot can leave
    // immediately without disposing the whole plugin fiber.
    const scoped =
      ctx?.extend?.({
        effect(setup: () => Dispose) {
          const undo = setup()
          unmounts.add(undo)
          return undo
        },
      }).ui ?? ui
    let disposed = false
    const dispose = () => {
      disposed = true
      for (const undo of [...unmounts]) {
        try {
          undo()
        } catch (error) {
          console.error("DSH slot cleanup failed", name, id, error)
        }
      }
      unmounts.clear()
    }
    function mountFor(item: Entry, owner: Props = {}): UiMount {
      return (container) => {
        if (disposed) return
        // SlotMount clears its container synchronously during a React commit.
        // Keep an independent node so React can finish teardown off that stack.
        const surface = document.createElement("div")
        surface.dataset.compatSurface = item.name
        const root = reactDOMClient.createRoot(surface)
        let release: Dispose | undefined
        const unmount = () => {
          if (!unmounts.delete(unmount)) return
          surface.remove()
          queueMicrotask(() => root.unmount())
          release?.()
        }
        unmounts.add(unmount)
        try {
          container.append(surface)
          if (
            item.name === "shell.overlay" &&
            item.chromeMode === "shared-compact"
          ) {
            release = frameAdapter?.requestCompactChrome(
              `shell.overlay:${item.id}:${++nextMount}`,
            )
          }
          root.render(h(Boundary, null, h(Content, { entry: item, owner })))
        } catch (error) {
          unmount()
          throw error
        }
        return unmount
      }
    }
    const getLabel = () => {
      try {
        const label = entry.label ?? entry.title ?? id
        return locale.resolveText(typeof label === "function" ? label() : label)
      } catch (error) {
        console.error("DSH slot label failed", name, id, error)
        return id
      }
    }
    const base = { id, order, title: getLabel(), getLabel }
    const mount = mountFor(entry)
    const render: MessageRendererSpec["render"] = (container, message) => {
      const node = message.card?.payload ?? message
      return mountFor(entry, { node, message, call: node })(container)
    }
    let undo: unknown
    try {
      switch (name) {
        case "settings.section":
          undo = scoped?.register("settingsPanel", {
            ...base,
            namespace: id,
            mount,
            iconMount: icon && mountFor(icon, { size: 16 }),
          })
          break
        case "sidebar.panellist":
          undo = scoped?.register("sidebarItem", {
            ...base,
            mainViewId: id,
            onSelect: () => selectPanel(id),
            iconMount: mountFor(entry, { size: 16 }),
          })
          break
        case "main":
          undo = scoped?.register("mainView", { ...base, mount })
          break
        case "shell.overlay":
          undo = scoped?.register("overlay", {
            id,
            order,
            mount,
            chromeMode: entry.chromeMode,
          })
          break
        case "sidebar.right.pane.tab":
          undo = scoped?.register("inspectorTab", { ...base, mount })
          break
        case "conversation.input.dock":
          undo = scoped?.register("composerAction", { ...base, mount })
          break
        case "conversation.chat.node":
          undo = scoped?.register("messageRenderer", {
            id: `${name}:${id}`,
            order,
            agentId: entry.key ?? "*",
            render,
          })
          break
        case "conversation.chat.commandview":
        case "tool.call.toolview":
          undo = scoped?.register("messageRenderer", {
            id: `${name}:${id}`,
            order,
            render,
            match: {
              kind: name === "tool.call.toolview" ? "tool" : "command",
              name: entry.key ?? id,
            },
          })
          break
      }
    } catch (error) {
      dispose()
      throw error
    }
    if (typeof undo === "function") unmounts.add(() => undo())
    return { entry, icon, dispose }
  }

  function entries(name?: string) {
    return [...registrations].filter(
      (entry) => name === undefined || entry.name === name,
    )
  }
  function entriesOfSlot(name: string) {
    const winners = new Map<string, Entry>()
    const candidates = entries(name)
    for (const item of candidates) {
      const current = winners.get(item.id)
      if (!current || (item.priority ?? 0) < (current.priority ?? 0))
        winners.set(item.id, item)
    }
    // Preserve registration order of the actual winners when display orders tie.
    return candidates
      .filter((item) => winners.get(item.id) === item)
      .sort((a, b) => (a.order ?? 0) - (b.order ?? 0))
  }
  function update({ name, id }: Entry) {
    const slot = name === "settings.section.icon" ? "settings.section" : name
    const key = `${slot}:${id}`
    const previous = projections.get(key)
    const winner = entriesOfSlot(slot).find((item) => item.id === id)
    const icon =
      slot === "settings.section"
        ? entriesOfSlot("settings.section.icon").find((item) => item.id === id)
        : undefined
    if (previous?.entry !== winner || previous?.icon !== icon) {
      projections.delete(key)
      previous?.dispose()
      if (winner && ctx?.fiber?.isLive !== false)
        projections.set(key, project(winner, icon))
    }
    for (const listener of [...listeners]) {
      if (
        !listener.scope.disposed &&
        listeners.has(listener) &&
        (listener.name === undefined || listener.name === name)
      ) {
        try {
          listener.notify()
        } catch (error) {
          console.error("DSH slot listener failed", name, error)
        }
      }
    }
  }

  return (scope: PluginScope) => {
    return {
      entries,
      entriesOfSlot,
      subscribe(nameOrNotify: string | Dispose, notify?: Dispose) {
        const listener =
          typeof nameOrNotify === "string"
            ? { scope, name: nameOrNotify, notify: notify ?? (() => {}) }
            : { scope, notify: nameOrNotify }
        listeners.add(listener)
        return scope.track(() => listeners.delete(listener))
      },
      inject(name: string, callback: () => unknown) {
        if (scope.disposed || !supported.has(name)) return
        return scope.own(callback())
      },
      register(options: Options, component: Component) {
        if (scope.disposed || !supported.has(options.name)) return
        const entry = {
          ...options,
          options,
          component,
          id: options.key ?? options.id ?? `dsh-${++nextId}`,
        }
        registrations.add(entry)
        const remove = scope.track(() => {
          registrations.delete(entry)
          update(entry)
        })
        try {
          update(entry)
        } catch (error) {
          remove()
          throw error
        }
        return remove
      },
    }
  }
}
