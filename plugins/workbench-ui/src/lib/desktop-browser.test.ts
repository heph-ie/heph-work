/** @vitest-environment jsdom */
import { afterEach, expect, it, vi } from "vitest"
import { type BrowserBridge, desktopServices } from "./desktop-browser.js"

afterEach(() => {
  vi.unstubAllGlobals()
  document.body.replaceChildren()
})

it("leaves desktop undefined in web clients", () => {
  expect(desktopServices(undefined, false, vi.fn())).toBeUndefined()
})

function setup(permissions?: readonly string[]) {
  const unsubscribe = vi.fn()
  const bridge = {
    mount: vi.fn(async () => "view"),
    navigate: vi.fn(),
    snapshot: vi.fn(),
    consoleMessages: vi.fn(),
    screenshot: vi.fn(),
    click: vi.fn(),
    type: vi.fn(),
    pressKey: vi.fn(),
    back: vi.fn(),
    forward: vi.fn(),
    reload: vi.fn(),
    stop: vi.fn(),
    requestProfileMigration: vi.fn(),
    clearProfile: vi.fn(),
    clearCookies: vi.fn(),
    subscribe: vi.fn(() => unsubscribe),
    dispose: vi.fn(),
    setBounds: vi.fn(),
    cancelPickElement: vi.fn(),
    pickElement: vi.fn(async () => ({
      pageUrl: "https://example.org",
      selector: "p",
      tagName: "p",
      comment: "Move this",
      action: "send" as const,
      elements: [{ tagName: "p", selector: "p" }],
      screenshotPng: Uint8Array.of(1, 2),
    })),
  } satisfies BrowserBridge
  const cleanup = vi.fn<(dispose: () => void) => void>()
  const desktop = desktopServices(bridge, true, cleanup, permissions)
  if (!desktop) throw Error("expected desktop")
  return {
    bridge,
    unsubscribe,
    browser: desktop.browser,
    dispose: cleanup.mock.calls[0][0],
  }
}

it("disposes views whose mount resolves after plugin teardown", async () => {
  const { bridge, browser, dispose } = setup()
  const pending = browser.mount(document.body)
  dispose()
  await expect(pending).rejects.toThrow(/disposed/)
  expect(bridge.dispose).toHaveBeenCalledWith("view")
})

it("syncs native bounds, visibility, subscriptions and PNG selections", async () => {
  const { bridge, browser, dispose, unsubscribe } = setup()
  let resize!: () => void
  let intersect!: (entries: { isIntersecting: boolean }[]) => void
  const disconnect = vi.fn()
  vi.stubGlobal(
    "ResizeObserver",
    class {
      constructor(cb: typeof resize) {
        resize = cb
      }
      observe() {}
      disconnect = disconnect
    },
  )
  vi.stubGlobal(
    "IntersectionObserver",
    class {
      constructor(cb: typeof intersect) {
        intersect = cb
      }
      observe() {}
      disconnect = disconnect
    },
  )
  const container = document.createElement("div")
  document.body.append(container)
  let rect = new DOMRect(10, 15, 80, 90)
  container.getBoundingClientRect = () => rect
  const granted = setup(["desktop.browser", "desktop.browser.control"])
  const controlled = await granted.browser.mount(container)
  await controlled.snapshot?.({ maxChars: 128 })
  expect(granted.bridge.snapshot).toHaveBeenCalledWith("view", {
    maxChars: 128,
  })
  granted.dispose()
  disconnect.mockClear()
  const view = await browser.mount(container, { persistent: false })
  expect(view.snapshot).toBeUndefined()
  expect(bridge.mount).toHaveBeenCalledWith({ persistent: false })
  await view.clearCookies?.()
  expect(bridge.clearCookies).toHaveBeenCalledWith("view")
  expect(bridge.clearProfile).not.toHaveBeenCalled()
  const bounds = (expected: unknown) =>
    expect(bridge.setBounds).toHaveBeenLastCalledWith("view", expected)
  bounds({ x: 10, y: 15, width: 80, height: 90 })
  rect = new DOMRect(10, 20, 80, 90)
  window.dispatchEvent(new Event("scroll"))
  bounds({ x: 10, y: 20, width: 80, height: 90 })
  rect = new DOMRect()
  resize()
  bounds(null)
  rect = new DOMRect(10, 15, 80, 90)
  resize()
  bounds({ x: 10, y: 15, width: 80, height: 90 })
  intersect([{ isIntersecting: false }])
  bounds(null)
  intersect([{ isIntersecting: true }])
  view.setVisible(false)
  bounds(null)
  view.setVisible(true)
  bounds({ x: 10, y: 15, width: 80, height: 90 })
  container.style.visibility = "hidden"
  resize()
  bounds(null)
  container.style.visibility = "visible"
  resize()
  container.remove()
  resize()
  bounds(null)
  view.subscribe(vi.fn())
  const options = { locale: "en", theme: "light", canSend: true } as const
  const selection = await view.pickElement(options)
  expect(bridge.pickElement).toHaveBeenCalledWith("view", options)
  expect(selection).toMatchObject({
    action: "send",
    comment: "Move this",
    elements: [{ tagName: "p", selector: "p" }],
  })
  view.cancelPickElement?.()
  expect(bridge.cancelPickElement).toHaveBeenCalledWith("view", undefined)
  view.cancelPickElement?.("pick-1")
  expect(bridge.cancelPickElement).toHaveBeenLastCalledWith("view", "pick-1")
  expect(selection?.screenshot).toMatchObject({ type: "image/png", size: 2 })
  expect(selection).not.toHaveProperty("screenshotPng")
  dispose()
  view.dispose()
  expect(bridge.dispose).toHaveBeenCalledTimes(1)
  expect(unsubscribe).toHaveBeenCalledOnce()
  expect(disconnect).toHaveBeenCalledTimes(2)
})
