// @vitest-environment jsdom
import { createRequire } from "node:module"
import type { ClientFrontendRuntime, UiMount } from "@core/workbench-ui"
import { afterEach, expect, it, vi } from "vitest"
import { LocaleRuntime } from "../../client/locale.js"
import { createScope } from "../../client/module-loader.js"
import { createSlots } from "../../client/slots.js"
import { createFrameAdapter } from "../../suites/shell/index.js"

function store<T>(value: T) {
  const listeners = new Set<() => void>()
  return {
    listeners,
    getSnapshot: () => value,
    subscribe(fn: () => void) {
      listeners.add(fn)
      return () => listeners.delete(fn)
    },
    set(next: T) {
      value = next
      for (const fn of listeners) fn()
    },
  }
}
const html = document.documentElement
const collapsed = "data-sidebar-collapsed"
const top = "--dsh-frame-chrome-top"
const clearance = "--dsh-frame-top-clearance"
afterEach(() => {
  vi.unstubAllGlobals()
  document.body.replaceChildren()
  for (const el of [html, document.body]) el.removeAttribute(collapsed)
  html.removeAttribute("data-platform")
  html.removeAttribute("style")
})
it("measures desktop chrome on resize and restores inline overrides", () => {
  vi.stubGlobal("__HEPH_DESKTOP__", { platform: "darwin" })
  html.dataset.platform = "previous"
  html.style.setProperty(top, "12px", "important")
  const header = document.createElement("header")
  header.dataset.testid = "sidebar-header"
  document.body.append(header)
  const frame = createFrameAdapter({})
  expect(html.dataset.platform).toBe("darwin")
  expect(html.style.getPropertyValue(clearance)).toBe("48px")
  expect(html.style.getPropertyValue(top)).toBe("54px")
  header.getBoundingClientRect = () => new DOMRect(0, 8, 100, 60)
  window.dispatchEvent(new Event("resize"))
  expect(html.style.getPropertyValue(top)).toBe("68px")
  frame.dispose()
  window.dispatchEvent(new Event("resize"))
  expect(html.dataset.platform).toBe("previous")
  expect(html.style.getPropertyValue(top)).toBe("12px")
  expect(html.style.getPropertyPriority(top)).toBe("important")
  expect(html.style.getPropertyValue(clearance)).toBe("")
})
it("follows host stores and releases subscriptions without changing controls", () => {
  document.body.setAttribute(collapsed, "old")
  const button = document.createElement("button")
  button.setAttribute("aria-label", "Toggle sidebar")
  document.body.append(button)
  const sidebarCollapsed = store(false)
  const mainView = store<string | null>(null)
  const frame = createFrameAdapter({
    shellLayout: {
      sidebarCollapsed,
      toggleSidebar: () => sidebarCollapsed.set(true),
    },
    nav: {
      mainView,
      setMainView: mainView.set,
      closeMainView: () => mainView.set(null),
    },
  })
  const { layout } = frame
  const notify = vi.fn()
  const off = layout.subscribe(notify)
  expect(document.body.hasAttribute(collapsed)).toBe(false)
  layout.toggleSidebar()
  for (const el of [html, document.body])
    expect(el.hasAttribute(collapsed)).toBe(true)
  expect(button.getAttribute("aria-label")).toBe("Toggle sidebar")
  layout.selectPanel("logs")
  expect(layout.panelInfo.getSnapshot()).toEqual({
    selectedPanelId: "logs",
    sidebarCollapsed: true,
  })
  expect(notify).toHaveBeenCalledTimes(2)
  off()
  layout.selectPanel(null)
  expect(layout.panelInfo.getSnapshot().selectedPanelId).toBeNull()
  expect(notify).toHaveBeenCalledTimes(2)
  expect(() => layout.selectPanel(" ")).toThrow()
  frame.dispose()
  expect(html.hasAttribute(collapsed)).toBe(false)
  expect(document.body.getAttribute(collapsed)).toBe("old")
  expect(mainView.listeners.size + sidebarCollapsed.listeners.size).toBe(0)
})
function compact() {
  const setChromeMode = vi.fn()
  const frame = createFrameAdapter({
    shellLayout: { toggleSidebar: vi.fn(), setChromeMode },
  })
  return { frame, setChromeMode }
}
it("shares chrome only with newly mounted fixed frames covering the desktop content area", async () => {
  vi.stubGlobal("__HEPH_DESKTOP__", { platform: "darwin" })
  const observed = new Map<Element, () => void>()
  vi.stubGlobal(
    "ResizeObserver",
    class {
      constructor(private readonly notify: () => void) {}
      observe(element: Element) {
        observed.set(element, this.notify)
      }
      disconnect() {
        for (const [element, fn] of observed) {
          if (fn === this.notify) observed.delete(element)
        }
      }
    },
  )
  const { frame, setChromeMode } = compact()
  function mount(width: number) {
    const panel = document.createElement("section")
    panel.style.position = "fixed"
    const child = document.createElement("iframe")
    panel.append(child)
    document.body.append(panel)
    panel.getBoundingClientRect = () =>
      new DOMRect(0, 54, width, window.innerHeight - 54)
    return { panel, child }
  }
  const existing = mount(window.innerWidth)
  mount(240)
  const { panel } = mount(window.innerWidth)
  panel.hidden = true
  const stop = frame.observeMountedFrames("preview", new Set([existing.child]))
  expect(setChromeMode).not.toHaveBeenCalled()
  panel.hidden = false
  await Promise.resolve()
  expect(setChromeMode).toHaveBeenLastCalledWith("shared-compact")
  panel.hidden = true
  await Promise.resolve()
  expect(setChromeMode).toHaveBeenLastCalledWith("default")
  panel.hidden = false
  await Promise.resolve()
  expect(setChromeMode).toHaveBeenLastCalledWith("shared-compact")
  const measure = panel.getBoundingClientRect
  panel.getBoundingClientRect = () => new DOMRect(0, 54, 100, 100)
  observed.get(panel)?.()
  expect(setChromeMode).toHaveBeenLastCalledWith("default")
  panel.getBoundingClientRect = measure
  observed.get(panel)?.()
  expect(setChromeMode).toHaveBeenLastCalledWith("shared-compact")
  stop()
  expect(observed.size).toBe(0)
  expect(setChromeMode).toHaveBeenLastCalledWith("default")
  panel.hidden = true
  await Promise.resolve()
  panel.hidden = false
  await Promise.resolve()
  expect(setChromeMode).toHaveBeenCalledTimes(6)
  frame.dispose()
})
it("arbitrates independent owners and explicit overlays", () => {
  const { frame, setChromeMode } = compact()
  const a = frame.requestCompactChrome("ownerA")
  const b = frame.requestCompactChrome("ownerB")
  a()
  a()
  expect(setChromeMode.mock.calls).toEqual([["shared-compact"]])
  b()
  expect(setChromeMode).toHaveBeenLastCalledWith("default")
  const release = frame.registerOverlayElement(
    "panel",
    document.createElement("div"),
    { chromeMode: "shared-compact" },
  )
  expect(setChromeMode).toHaveBeenLastCalledWith("shared-compact")
  frame.dispose()
  release()
  expect(setChromeMode.mock.calls).toEqual([
    ["shared-compact"],
    ["default"],
    ["shared-compact"],
    ["default"],
  ])
})
const load = createRequire(import.meta.resolve("@core/workbench-ui"))
const runtime: ClientFrontendRuntime = {
  react: load("react"),
  reactDOM: load("react-dom"),
  reactDOMClient: load("react-dom/client"),
  jsxRuntime: load("react/jsx-runtime"),
  icons: load("lucide-react"),
  ui: load("../node_modules/@heph/ui/dist/index.js"),
}
it("filters injections and restores shadowed slots in display order", () => {
  const scope = createScope()
  const slots = createSlots(
    runtime,
    undefined,
    vi.fn(),
    new LocaleRuntime(),
  )(scope)
  const cb = vi.fn()
  slots.inject("unknown", cb)
  expect(cb).not.toHaveBeenCalled()
  const name = "main"
  slots.register({ name, id: "a", order: 1 }, () => null)
  slots.register({ name, id: "b", order: 2 }, () => null)
  const off = slots.register(
    { name, id: "b", priority: -1, order: 0 },
    () => null,
  )
  const ids = () => slots.entriesOfSlot(name).map((x) => x.id)
  expect(ids()).toEqual(["b", "a"])
  off?.()
  expect(ids()).toEqual(["a", "b"])
  slots.register({ name, id: "a", order: 2, priority: -1 }, () => null)
  expect(ids()).toEqual(["b", "a"])
  scope.dispose()
  expect(ids()).toEqual([])
})
it("removes scoped listeners while other scopes keep registering", () => {
  const forScope = createSlots(runtime, undefined, vi.fn(), new LocaleRuntime())
  const first = createScope()
  const second = createScope()
  const listener = vi.fn()
  const cleanup = vi.fn()
  const slots = forScope(first)
  slots.subscribe("main", listener)
  slots.inject("main", () => cleanup)
  slots.register({ name: "main" }, () => null)
  first.dispose()
  forScope(second).register({ name: "main" }, () => null)
  expect(listener).toHaveBeenCalledOnce()
  expect(cleanup).toHaveBeenCalledOnce()
  second.dispose()
})
it.each(["off", "scope", "unmount"])(
  "unwinds mounted overlays, portals and effects via %s",
  async (mode) => {
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true)
    const { frame, setChromeMode } = compact()
    const scope = createScope()
    const mounts = new Set<UiMount>()
    const slots = createSlots(
      runtime,
      {
        register(_, spec) {
          if ("mount" in spec && spec.mount) {
            const mount = spec.mount
            mounts.add(mount)
            return () => mounts.delete(mount)
          }
        },
      },
      vi.fn(),
      new LocaleRuntime(),
      undefined,
      frame,
    )(scope)
    const { act, useEffect, createElement } = runtime.react
    const cleanup = vi.fn()
    const listener = vi.fn()
    const unsubscribe = slots.subscribe(listener)
    const off = slots.register(
      { name: "shell.overlay", chromeMode: "shared-compact" },
      (props) => {
        useEffect(() => cleanup, [])
        return createElement(
          runtime.react.Fragment,
          null,
          runtime.reactDOM.createPortal(
            createElement("span", null, typeof props.renderFactorySlot),
            document.body,
          ),
        )
      },
    )
    unsubscribe()
    const container = document.createElement("div")
    document.body.append(container)
    const [mount] = mounts
    let unmount: ReturnType<UiMount>
    await act(async () => {
      unmount = mount(container)
    })
    expect(document.body.textContent).toBe("undefined")
    expect(setChromeMode).toHaveBeenLastCalledWith("shared-compact")
    await act(async () => {
      if (mode === "unmount") unmount?.()
      else if (mode === "off") off?.()
      else scope.dispose()
    })
    expect(setChromeMode).toHaveBeenLastCalledWith("default")
    scope.dispose()
    expect(mounts.size).toBe(0)
    expect(cleanup).toHaveBeenCalledOnce()
    expect(listener).toHaveBeenCalledOnce()
    expect(container.childNodes.length).toBe(0)
    expect(document.body.children.length).toBe(1)
    frame.dispose()
  },
)
