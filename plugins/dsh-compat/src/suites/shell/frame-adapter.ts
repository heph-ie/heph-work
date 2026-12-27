/// <reference lib="dom" />
interface Store<T> {
  getSnapshot(): T
  subscribe(listener: () => void): () => void
}
export interface RuntimeShellLayout {
  sidebarCollapsed?: Store<boolean>
  toggleSidebar(): void
  setChromeMode?(mode: "shared-compact" | "default"): void
}
export interface RuntimeNav {
  mainView?: Store<string | null>
  setMainView?(id: string): void
  closeMainView(): void
}
const collapsed = "data-sidebar-collapsed"
const top = "--dsh-frame-chrome-top"
const clearance = "--dsh-frame-top-clearance"

export function createFrameAdapter({
  shellLayout,
  nav,
}: {
  shellLayout?: RuntimeShellLayout
  nav?: RuntimeNav
}) {
  const html = document.documentElement
  const cleanups: Array<() => void> = []
  let disposed = false
  function preserve(element: Element, name: string) {
    const value = element.getAttribute(name)
    cleanups.push(() => {
      if (value === null) element.removeAttribute(name)
      else element.setAttribute(name, value)
    })
  }
  const desktop = (
    window as Window & { __HEPH_DESKTOP__?: { platform?: string } }
  ).__HEPH_DESKTOP__
  if (desktop?.platform === "darwin") {
    preserve(html, "data-platform")
    html.dataset.platform = "darwin"
    const { style } = html
    const hadStyle = html.hasAttribute("style")
    cleanups.push(() => {
      if (!hadStyle && !style.length) html.removeAttribute("style")
    })
    for (const name of [top, clearance]) {
      const value = style.getPropertyValue(name)
      const priority = style.getPropertyPriority(name)
      cleanups.push(() => style.setProperty(name, value, priority))
    }
    style.setProperty(clearance, "48px")
    function measure() {
      for (const id of ["compact-chrome-bar", "sidebar-header"]) {
        const bottom = document
          .querySelector(`[data-testid="${id}"]`)
          ?.getBoundingClientRect().bottom
        if (bottom && bottom > 0 && Number.isFinite(bottom)) {
          style.setProperty(top, `${bottom}px`)
          return
        }
      }
      style.setProperty(top, "54px")
    }
    measure()
    window.addEventListener("resize", measure)
    cleanups.push(() => window.removeEventListener("resize", measure))
  }

  const sidebar = shellLayout?.sidebarCollapsed
  const panel = nav?.mainView
  const listeners = new Set<() => void>()
  // Keep referential stability for useSyncExternalStore between host changes.
  const read = () =>
    Object.freeze({
      selectedPanelId: panel?.getSnapshot() ?? null,
      sidebarCollapsed: sidebar?.getSnapshot() ?? false,
    })
  let snapshot = read()
  function mirror() {
    for (const el of [html, document.body])
      el.toggleAttribute(collapsed, snapshot.sidebarCollapsed)
  }
  function refresh() {
    const next = read()
    if (
      next.selectedPanelId === snapshot.selectedPanelId &&
      next.sidebarCollapsed === snapshot.sidebarCollapsed
    )
      return
    snapshot = next
    if (sidebar) mirror()
    for (const fn of listeners) fn()
  }
  if (sidebar) {
    preserve(html, collapsed)
    preserve(document.body, collapsed)
    mirror()
    cleanups.push(sidebar.subscribe(refresh))
  }
  if (panel) cleanups.push(panel.subscribe(refresh))
  function subscribe(listener: () => void) {
    if (!disposed) listeners.add(listener)
    return () => {
      listeners.delete(listener)
    }
  }
  const layout = {
    subscribe,
    panelInfo: { getSnapshot: () => snapshot, subscribe },
    toggleSidebar() {
      shellLayout?.toggleSidebar()
    },
    selectPanel(id: string | null) {
      if (id === null) nav?.closeMainView()
      else {
        if (typeof id !== "string" || !id.trim())
          throw new TypeError("Invalid panel id")
        nav?.setMainView?.(id)
      }
    },
  }
  const owners = new Set<string>()
  function requestCompactChrome(ownerId: string) {
    if (disposed || owners.has(ownerId)) return () => {}
    owners.add(ownerId)
    if (owners.size === 1) shellLayout?.setChromeMode?.("shared-compact")
    let active = true
    return () => {
      if (!active) return
      active = false
      if (owners.delete(ownerId) && !owners.size)
        shellLayout?.setChromeMode?.("default")
    }
  }
  const overlays = new Map<Element, () => void>()
  function registerOverlayElement(
    ownerId: string,
    element: Element,
    opts?: { chromeMode?: "shared-compact" | "full-bleed" },
  ) {
    if (disposed) return () => {}
    overlays.get(element)?.()
    const release =
      opts?.chromeMode === "shared-compact"
        ? requestCompactChrome(ownerId)
        : undefined
    const off = () => {
      if (overlays.get(element) !== off) return
      overlays.delete(element)
      release?.()
    }
    overlays.set(element, off)
    return off
  }
  // Imperative plugins can mount a fixed frame below the desktop title bar
  // without using a slot. Only inspect frames created during their own mount.
  function observeMountedFrames(
    ownerId: string,
    existing: Set<HTMLIFrameElement>,
  ) {
    if (disposed || desktop?.platform !== "darwin") return () => {}
    const stops: Array<() => void> = []
    for (const iframe of Array.from(document.querySelectorAll("iframe"))) {
      const panel = iframe.parentElement
      if (
        !panel ||
        existing.has(iframe) ||
        getComputedStyle(panel).position !== "fixed"
      )
        continue
      const id = `frame:${ownerId}:${stops.length}`
      let release: (() => void) | undefined
      function sync() {
        if (!panel || disposed) return
        const rect = panel.getBoundingClientRect()
        const inset = Number.parseFloat(html.style.getPropertyValue(top))
        const visible =
          iframe.isConnected &&
          !panel.hidden &&
          getComputedStyle(panel).visibility !== "hidden" &&
          Math.abs(rect.top - inset) <= 1 &&
          Math.abs(rect.left) <= 1 &&
          Math.abs(rect.right - window.innerWidth) <= 1 &&
          Math.abs(rect.bottom - window.innerHeight) <= 1
        if (visible) release ??= requestCompactChrome(id)
        else {
          release?.()
          release = undefined
        }
      }
      const resize = new ResizeObserver(sync)
      resize.observe(panel)
      const attrs = new MutationObserver(sync)
      attrs.observe(panel, { attributeFilter: ["class", "hidden", "style"] })
      sync()
      stops.push(() => {
        attrs.disconnect()
        resize.disconnect()
        release?.()
      })
    }
    const off = () => {
      for (const stop of stops.splice(0)) stop()
    }
    cleanups.push(off)
    return off
  }
  function dispose() {
    if (disposed) return
    disposed = true
    listeners.clear()
    overlays.clear()
    owners.clear()
    for (const cleanup of cleanups.reverse()) cleanup()
    shellLayout?.setChromeMode?.("default")
  }
  return {
    layout,
    requestCompactChrome,
    registerOverlayElement,
    observeMountedFrames,
    dispose,
  }
}
export type FrameAdapter = ReturnType<typeof createFrameAdapter>
