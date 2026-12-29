import type {
  BrowserState,
  DesktopBrowserService,
  DesktopBrowserView,
  ElementSelection,
  PickElementOptions,
} from "@heph/plugin-sdk/client"
import {
  bindDesktopControls,
  type DesktopControlBridge,
} from "@heph/plugin-sdk/client"

type Bounds = { x: number; y: number; width: number; height: number }
export interface BrowserBridge
  extends DesktopControlBridge,
    Pick<DesktopBrowserService, "requestProfileMigration" | "clearProfile"> {
  mount(
    options?: Parameters<DesktopBrowserService["mount"]>[1],
  ): Promise<string>
  navigate(id: string, url: string, expectedOrigin?: string): Promise<void>
  back(id: string): Promise<void>
  forward(id: string): Promise<void>
  reload(id: string): Promise<void>
  clearCookies(id: string): Promise<void>
  stop(id: string): Promise<void>
  setBounds(id: string, bounds: Bounds | null): void
  subscribe(id: string, listener: (state: BrowserState) => void): () => void
  cancelPickElement(id: string, requestId?: string): void
  pickElement(
    id: string,
    options?: PickElementOptions,
  ): Promise<
    | (Omit<ElementSelection, "screenshot"> & { screenshotPng?: Uint8Array })
    | null
  >
  dispose(id: string): void
}
declare global {
  interface Window {
    hephDesktop?: { consumeBrowser(): BrowserBridge | undefined }
  }
}

function trackBounds(
  container: HTMLElement,
  send: (bounds: Bounds | null) => void,
) {
  let visible = true
  let intersecting = true
  let previous: string | undefined
  function sync() {
    const rect = container.getBoundingClientRect()
    const style = getComputedStyle(container)
    const show =
      visible &&
      intersecting &&
      container.isConnected &&
      !document.hidden &&
      style.visibility === "visible" &&
      style.display !== "none" &&
      (container.checkVisibility?.({
        opacityProperty: true,
        visibilityProperty: true,
      }) ??
        true) &&
      rect.right > 0 &&
      rect.bottom > 0 &&
      rect.left < innerWidth &&
      rect.top < innerHeight &&
      rect.width >= 1 &&
      rect.height >= 1
    const bounds = show
      ? {
          x: Math.round(rect.left),
          y: Math.round(rect.top),
          width: Math.round(rect.width),
          height: Math.round(rect.height),
        }
      : null
    const key = JSON.stringify(bounds)
    if (previous !== key) {
      previous = key
      send(bounds)
    }
  }
  const resize = new ResizeObserver(sync)
  const intersection = new IntersectionObserver((entries) => {
    const last = entries.at(-1)
    if (last) intersecting = last.isIntersecting
    sync()
  })
  resize.observe(container)
  intersection.observe(container)
  window.addEventListener("scroll", sync, true)
  window.addEventListener("resize", sync)
  document.addEventListener("visibilitychange", sync)
  // Position-only layout shifts and transforms can bypass both observers.
  let frame: number
  function tick() {
    sync()
    frame = requestAnimationFrame(tick)
  }
  tick()
  return {
    setVisible(value: boolean) {
      visible = value
      sync()
    },
    dispose() {
      cancelAnimationFrame(frame)
      resize.disconnect()
      intersection.disconnect()
      window.removeEventListener("scroll", sync, true)
      window.removeEventListener("resize", sync)
      document.removeEventListener("visibilitychange", sync)
    },
  }
}

export function desktopServices(
  bridge: BrowserBridge | undefined,
  canInspect: boolean,
  onDispose: (cleanup: () => void) => void,
  permissions?: readonly string[],
): { readonly browser: DesktopBrowserService } | undefined {
  if (!bridge) return
  const views = new Set<DesktopBrowserView>()
  let disposed = false
  onDispose(() => {
    disposed = true
    for (const view of views) view.dispose()
  })
  return {
    browser: {
      requestProfileMigration: (...args) =>
        bridge.requestProfileMigration(...args),
      clearProfile: (id) => bridge.clearProfile(id),
      async mount(container, options) {
        const id = await bridge.mount(options)
        if (disposed) {
          bridge.dispose(id)
          throw new Error("Plugin disposed")
        }
        const bounds = trackBounds(container, (rect) =>
          bridge.setBounds(id, rect),
        )
        const subscriptions = new Set<() => void>()
        const view: DesktopBrowserView = {
          ...bindDesktopControls(bridge, id, permissions),
          navigate: (...args) => bridge.navigate(id, ...args),
          back: () => bridge.back(id),
          forward: () => bridge.forward(id),
          reload: () => bridge.reload(id),
          clearCookies: () => bridge.clearCookies(id),
          stop: () => bridge.stop(id),
          setVisible: bounds.setVisible,
          subscribe(listener) {
            if (!views.has(view)) return () => {}
            const unsubscribe = bridge.subscribe(id, listener)
            subscriptions.add(unsubscribe)
            return () => {
              if (subscriptions.delete(unsubscribe)) unsubscribe()
            }
          },
          cancelPickElement(requestId) {
            if (canInspect && views.has(view))
              bridge.cancelPickElement(id, requestId)
          },
          async pickElement(options) {
            if (!canInspect)
              throw new Error("Missing permission: desktop.browser.inspect")
            const result = await bridge.pickElement(id, options)
            if (!result) return null
            const { screenshotPng, ...selection } = result
            if (!screenshotPng) return selection
            return {
              ...selection,
              screenshot: new Blob([new Uint8Array(screenshotPng)], {
                type: "image/png",
              }),
            }
          },
          dispose() {
            if (!views.delete(view)) return
            bounds.dispose()
            for (const unsubscribe of subscriptions) unsubscribe()
            subscriptions.clear()
            bridge.dispose(id)
          },
        }
        views.add(view)
        return view
      },
    },
  }
}
