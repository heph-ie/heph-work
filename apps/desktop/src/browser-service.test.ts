import { EventEmitter } from "node:events"
import { readFileSync } from "node:fs"
import { runInNewContext } from "node:vm"
import type { BrowserWindow } from "electron"
import ts from "typescript"
import { describe, expect, it, vi } from "vitest"
import { installBrowserService } from "./browser-service.js"

const mocks = vi.hoisted(() => ({
  handle: vi.fn(),
  on: vi.fn(),
  off: vi.fn(),
  removeHandler: vi.fn(),
  fromPartition: vi.fn(),
}))
vi.mock("electron", () => ({
  ipcMain: mocks,
  session: mocks,
  WebContentsView: class {
    webContents = guest()
    visible = false
    constructor(readonly options: unknown) {}
    getVisible() {
      return this.visible
    }
    setVisible(value: boolean) {
      this.visible = value
    }
    setBounds = vi.fn()
  },
}))

function guest() {
  return Object.assign(new EventEmitter(), {
    mainFrame: {},
    session: { clearStorageData: vi.fn() },
    setWindowOpenHandler: vi.fn(),
    isDestroyed: () => false,
    close: vi.fn(),
    send: vi.fn(),
    focus: vi.fn(),
    isLoadingMainFrame: () => false,
    getURL: () => "https://example.org",
    getTitle: () => "Example",
    isLoading: () => false,
    navigationHistory: { canGoBack: () => false, canGoForward: () => false },
    loadURL: vi.fn(),
    capturePage: vi.fn(),
  })
}

function setup(origin = "http://localhost:1234") {
  const profile = Object.assign(new EventEmitter(), {
    setPermissionRequestHandler: vi.fn(),
    setPermissionCheckHandler: vi.fn(),
    setDevicePermissionHandler: vi.fn(),
    webRequest: { onBeforeRequest: vi.fn() },
    clearStorageData: vi.fn(),
  })
  mocks.fromPartition.mockReturnValue(profile)
  const webContents = Object.assign(new EventEmitter(), {
    mainFrame: { url: `${origin}/` },
    send: vi.fn(),
    getZoomFactor: () => 1.5,
  })
  const win = Object.assign(new EventEmitter(), {
    webContents,
    isDestroyed: () => false,
    contentView: { addChildView: vi.fn(), removeChildView: vi.fn() },
  })
  installBrowserService(win as unknown as BrowserWindow, origin)
  const handler = mocks.handle.mock.calls.findLast(
    ([name]) => name === "heph:browser",
  )?.[1]
  const pickHandler = mocks.handle.mock.calls.findLast(
    ([name]) => name === "heph:browser-pick",
  )?.[1]
  const cancelHandler = mocks.on.mock.calls.findLast(
    ([name]) => name === "heph:browser-pick-cancel",
  )?.[1]
  const caller = { sender: webContents, senderFrame: webContents.mainFrame }
  function invoke(...args: unknown[]) {
    return handler(caller, ...args)
  }
  const id = invoke("mount", "", { profileId: "project" })
  const view = win.contentView.addChildView.mock.calls[0][0]
  return {
    invoke,
    pick: (options?: unknown) => pickHandler(caller, id, options),
    cancel: (requestId = view.webContents.send.mock.lastCall[1].requestId) =>
      cancelHandler(caller, id, requestId),
    handler,
    caller,
    id,
    view,
    win,
    profile,
    wc: view.webContents as ReturnType<typeof guest>,
  }
}

function runPreload(ipcRenderer: unknown, href = "http://localhost:1234/") {
  const { outputText } = ts.transpileModule(
    readFileSync(new URL("./preload.cts", import.meta.url), "utf8"),
    {
      compilerOptions: {
        module: ts.ModuleKind.CommonJS,
        target: ts.ScriptTarget.ES2024,
      },
    },
  )
  const location = new URL(href)
  const history = {
    state: { route: "thread" },
    replaceState(state: { route: string }, _title: string, url: string) {
      this.state = state
      location.href = new URL(url, location).href
    },
  }
  const exposeInMainWorld = vi.fn()
  runInNewContext(outputText, {
    exports: {},
    URL,
    URLSearchParams,
    window: { location, history },
    process: { platform: "darwin" },
    require: () => ({ contextBridge: { exposeInMainWorld }, ipcRenderer }),
  })
  return { exposeInMainWorld, history, location }
}

describe("browser service", () => {
  it("enforces the shared origin in the main process and resets on navigation", async () => {
    const { wc, id, invoke } = setup()
    const expectedOrigin = wc.getURL()
    wc.emit("did-navigate")
    expect(() =>
      invoke("navigate", id, { url: "https://other.test", expectedOrigin }),
    ).toThrow("browser_cross_origin_blocked")
    expect(() =>
      invoke("navigate", id, {
        url: "https://other.test",
        expectedOrigin: "https://other.test",
      }),
    ).toThrow("browser_cross_origin_blocked")
    expect(wc.loadURL).not.toHaveBeenCalled()
    invoke("navigate", id, { url: `${expectedOrigin}/next`, expectedOrigin })
    expect(wc.loadURL).toHaveBeenCalledWith(`${expectedOrigin}/next`)
    wc.emit("console-message", {
      level: "error",
      frame: wc.mainFrame,
      message: "Uncaught error",
    })
    expect(
      invoke("consoleMessages", id, { expectedOrigin }).messages,
    ).toHaveLength(1)
    wc.emit("did-start-navigation", { isMainFrame: true })
    await expect(invoke("screenshot", id, { expectedOrigin })).rejects.toThrow(
      "browser_unavailable",
    )
    wc.emit("did-navigate")
    expect(invoke("consoleMessages", id, { expectedOrigin }).messages).toEqual(
      [],
    )
    for (const action of ["click", "type", "pressKey"])
      expect(await invoke(action, id, { generation: "old" })).toEqual({
        ok: false,
        error: "browser_stale_ref",
      })
  })

  it("strips credentials, query and fragment from picked URLs", () => {
    const source = readFileSync(
      new URL("./browser-guest.cts", import.meta.url),
      "utf8",
    )
    const { outputText } = ts.transpileModule(source, {
      compilerOptions: {
        module: ts.ModuleKind.CommonJS,
        target: ts.ScriptTarget.ES2024,
      },
    })
    const href =
      "https://user:pass@example.org:8080/path?sig=abc&X-Amz-Signature=xyz&session=123&pwd=secret#frag"
    const result = runInNewContext(`${outputText}\npageUrl()`, {
      require: () => ({ ipcRenderer: { on: vi.fn() } }),
      exports: {},
      window: { addEventListener: vi.fn() },
      location: { href },
      URL,
    })
    expect(result).toBe("https://example.org:8080/path")
  })

  it.each([
    ["http://127.0.0.1:1234", "ws://127.0.0.1:1234", true],
    ["http://localhost:1234", "wss://LOCALHOST:1234", true],
    ["http://localhost:1234", "https://localhost:1234", true],
    ["http://localhost", "ws://localhost", true],
    ["https://localhost", "wss://localhost", true],
    ["https://localhost", "ws://localhost", false],
    ["http://localhost:1234", "ws://localhost:1235", false],
  ] as const)("protects %s against requests to %s", (origin, url, cancel) => {
    const { profile } = setup(origin)
    const callback = vi.fn()
    profile.webRequest.onBeforeRequest.mock.lastCall?.[0](
      { resourceType: url.startsWith("ws") ? "webSocket" : "xhr", url },
      callback,
    )
    expect(callback).toHaveBeenCalledWith({ cancel })
  })

  it("authenticates sender, top frame and origin", () => {
    const { handler, caller, invoke, id } = setup()
    for (const field of ["sender", "senderFrame"]) {
      expect(() => handler({ ...caller, [field]: {} }, "dispose", id)).toThrow(
        "Unexpected",
      )
    }
    caller.senderFrame.url = "https://example.org"
    expect(() => invoke("dispose", id)).toThrow("Unexpected")
  })

  it("rejects malformed browser callers and ignores their cancellation events", () => {
    const { caller, invoke, id, pick, cancel, wc } = setup()
    caller.senderFrame.url = "http://["
    expect(() => invoke("dispose", id)).toThrow("Unexpected browser caller")
    expect(pick).toThrow("Unexpected browser caller")
    expect(() => cancel("request")).not.toThrow()
    expect(wc.close).not.toHaveBeenCalled()
  })

  it("rejects malformed navigation URLs before comparing origins", () => {
    const { invoke, id, wc } = setup()
    wc.emit("did-navigate")
    expect(() =>
      invoke("navigate", id, { url: "http://[", expectedOrigin: wc.getURL() }),
    ).toThrow("Forbidden browser URL")
    expect(wc.loadURL).not.toHaveBeenCalled()
  })

  it("isolates sessions and blocks unsafe navigation, redirects, popups and downloads", () => {
    const { invoke, id, view, profile, wc, win } = setup()
    const partition = view.options.webPreferences.partition
    expect(view.options.webPreferences).toMatchObject({
      sandbox: true,
      contextIsolation: true,
      nodeIntegration: false,
      webSecurity: true,
      partition: expect.stringMatching(/^persist:heph-browser-[a-f0-9]{16}$/),
      preload: expect.stringMatching(/browser-guest\.cjs$/),
    })
    invoke("clearProfile", "project")
    expect(mocks.fromPartition).toHaveBeenLastCalledWith(partition)
    expect(profile.clearStorageData).toHaveBeenCalledOnce()
    expect(profile.clearStorageData).toHaveBeenCalledWith({
      storages: ["cookies"],
    })
    const ephemeralId = invoke("mount", "", {
      profileId: "project",
      persistent: false,
    })
    const ephemeral = win.contentView.addChildView.mock.calls[1][0]
    invoke("clearCookies", ephemeralId)
    expect(ephemeral.webContents.session.clearStorageData).toHaveBeenCalledWith(
      { storages: ["cookies"] },
    )
    expect(profile.clearStorageData).toHaveBeenCalledOnce()
    expect(ephemeral.options.webPreferences.partition).toMatch(/^heph-browser-/)
    for (const url of [
      "file:///tmp/a",
      "javascript:alert(1)",
      "http://localhost:1234/path",
      "data:text/html,hi",
    ]) {
      expect(() => invoke("navigate", id, url)).toThrow("Forbidden")
      const preventDefault = vi.fn()
      wc.emit("will-redirect", { url, preventDefault })
      wc.emit("will-frame-navigate", { url, preventDefault })
      expect(preventDefault).toHaveBeenCalledTimes(2)
    }
    invoke("navigate", id, "https://example.org")
    expect(wc.loadURL).toHaveBeenCalledWith("https://example.org/")
    expect(wc.setWindowOpenHandler.mock.calls[0][0]()).toEqual({
      action: "deny",
    })
    expect(profile.setPermissionCheckHandler.mock.calls[0][0]()).toBe(false)
    const preventDefault = vi.fn()
    profile.emit("will-download", { preventDefault })
    expect(preventDefault).toHaveBeenCalledOnce()
  })

  it("refreshes daemon protection for shared sessions and reports unsupported migration", async () => {
    const { profile, win, invoke } = setup()
    expect(() => invoke("requestProfileMigration", "")).toThrow(
      "Invalid profile",
    )
    expect(await invoke("requestProfileMigration", "profile")).toEqual({
      status: "unsupported",
    })
    installBrowserService(
      win as unknown as BrowserWindow,
      "http://localhost:5678",
    )
    win.webContents.mainFrame.url = "http://localhost:5678/"
    mocks.handle.mock.lastCall?.[1](
      { sender: win.webContents, senderFrame: win.webContents.mainFrame },
      "mount",
      "",
    )
    const callback = vi.fn()
    profile.webRequest.onBeforeRequest.mock.lastCall?.[0](
      { resourceType: "xhr", url: "http://localhost:5678/api" },
      callback,
    )
    expect(callback).toHaveBeenCalledWith({ cancel: true })
  })

  it("exposes the first token and strips every copy before the workbench loads", () => {
    const { exposeInMainWorld, location, history } = runPreload(
      {},
      "http://localhost:1234/work?token=a%2Bb&tab=files&token=ignored#diff",
    )
    expect(exposeInMainWorld).toHaveBeenCalledWith("__HEPH_DAEMON__", {
      url: "http://localhost:1234",
      token: "a+b",
    })
    expect(location.href).toBe("http://localhost:1234/work?tab=files#diff")
    expect(history.state).toEqual({ route: "thread" })
  })

  it("scopes preload cancellation and promise cleanup to a single pick", async () => {
    const a = Promise.withResolvers<null>()
    const b = Promise.withResolvers<null>()
    const ipcRenderer = {
      invoke: vi
        .fn()
        .mockReturnValueOnce(a.promise)
        .mockReturnValueOnce(b.promise),
      send: vi.fn(),
    }
    const { exposeInMainWorld } = runPreload(ipcRenderer)
    const bridge = exposeInMainWorld.mock.lastCall?.[1].consumeBrowser()
    expect(bridge.migrationSupported).toBe(false)
    const first = bridge.pickElement("view", { requestId: "a" })
    bridge.cancelPickElement("view", "a")
    const next = bridge.pickElement("view", { requestId: "b" })
    a.resolve(null)
    await first
    bridge.cancelPickElement("view", "a")
    expect(ipcRenderer.send).toHaveBeenCalledTimes(1)
    bridge.cancelPickElement("view")
    expect(ipcRenderer.send).toHaveBeenLastCalledWith(
      "heph:browser-pick-cancel",
      "view",
      "b",
    )
    b.resolve(null)
    await next
  })

  it("rejects stale picker cancellations, picks and hide acknowledgements", async () => {
    const { wc, id, invoke, pick, cancel } = setup()
    invoke("setBounds", id, { x: 0, y: 0, width: 100, height: 100 })
    const sender = { senderFrame: wc.mainFrame }
    const first = pick()
    const a = wc.send.mock.lastCall?.[1]
    expect(a).toMatchObject({
      requestId: expect.any(String),
      navigationGeneration: 0,
    })
    cancel(a.requestId)
    expect(await first).toBeNull()
    const second = pick()
    const b = wc.send.mock.lastCall?.[1]
    expect(b.requestId).not.toEqual(a.requestId)
    cancel(a.requestId)
    wc.emit("ipc-message", sender, "heph:browser-picked", {
      ...a,
      cancelled: true,
    })
    wc.emit("ipc-message", sender, "heph:browser-picked", a)
    wc.emit("ipc-message", sender, "heph:browser-picked", {
      ...b,
      navigationGeneration: 1,
    })
    expect(wc.send).toHaveBeenCalledTimes(3)
    wc.emit("ipc-message", sender, "heph:browser-picked", b)
    expect(wc.send).toHaveBeenLastCalledWith(
      "heph:browser-pick-hide-overlay",
      b,
    )
    wc.emit("ipc-message", sender, "heph:browser-hidden", a)
    expect(wc.capturePage).not.toHaveBeenCalled()
    wc.emit("did-start-navigation", { isMainFrame: true })
    expect(await second).toBeNull()
    expect(pick(b)).toBeNull()
  })

  it("publishes crash and recovery snapshots and ignores events after disposal", async () => {
    const { wc, id, invoke, pick, win } = setup()
    invoke("setBounds", id, { x: 0, y: 0, width: 100, height: 100 })
    const result = pick()
    wc.send.mockImplementation(() => {
      throw new Error("renderer unavailable")
    })
    wc.emit("render-process-gone", {}, { reason: "oom" })
    expect(await result).toBeNull()
    wc.emit("did-stop-loading")
    const send = win.webContents.send
    expect(send).toHaveBeenLastCalledWith(
      "heph:browser-state",
      id,
      expect.objectContaining({
        status: "crashed",
        crashedReason: "oom",
        migrationSupported: false,
        navigationGeneration: 1,
      }),
    )
    expect(pick()).toBeNull()
    invoke("navigate", id, "https://example.org/")
    wc.emit("did-start-navigation", { isMainFrame: true })
    wc.emit("did-navigate")
    expect(send).toHaveBeenLastCalledWith(
      "heph:browser-state",
      id,
      expect.objectContaining({ status: "ready", navigationGeneration: 2 }),
    )
    invoke("dispose", id)
    send.mockClear()
    wc.emit("did-navigate")
    expect(send).not.toHaveBeenCalled()
    expect(pick).toThrow("Unknown")
  })

  it("waits for the isolated guest to paint before cropping and restoring", async () => {
    const { wc, view, id, invoke, pick } = setup()
    const rect = { x: -4, y: 5, width: 30, height: 10 }
    invoke("setBounds", id, rect)
    expect(view.setBounds).toHaveBeenCalledWith({
      x: -6,
      y: 8,
      width: 45,
      height: 15,
    })
    const toPNG = vi.fn(() => Buffer.from([1, 2]))
    const crop = vi.fn(() => ({ toPNG }))
    wc.capturePage.mockResolvedValue({
      getSize: () => ({ width: 200, height: 100 }),
      getScaleFactors: () => [2],
      crop,
    })
    const token = { requestId: "one", navigationGeneration: 0 }
    const options = { ...token, locale: "zh-CN", theme: "dark", canSend: false }
    const result = pick(options)
    expect(wc.send).toHaveBeenCalledWith("heph:browser-pick-start", options)
    const elements = [
      { tagName: "button", selector: "#save", componentName: "Save" },
      { tagName: "span", selector: "#info" },
    ]
    const selection = {
      ...token,
      ...elements[0],
      pageUrl: "https://example.org/",
      comment: "Fix spacing",
      action: "copy",
      elements,
    }
    const sender = { senderFrame: wc.mainFrame }
    wc.emit("ipc-message", sender, "heph:browser-picked", {
      rect,
      viewport: { width: 100, height: 50 },
      ...selection,
    })
    expect(wc.send).toHaveBeenLastCalledWith(
      "heph:browser-pick-hide-overlay",
      token,
    )
    wc.emit(
      "ipc-message",
      { senderFrame: {} },
      "heph:browser-hidden",
      wc.send.mock.lastCall?.[1],
    )
    expect(wc.capturePage).not.toHaveBeenCalled()
    wc.emit(
      "ipc-message",
      sender,
      "heph:browser-hidden",
      wc.send.mock.lastCall?.[1],
    )
    expect(await result).toEqual({
      ...selection,
      screenshotPng: new Uint8Array([1, 2]),
    })
    expect(crop).toHaveBeenCalledWith({ x: 0, y: 10, width: 52, height: 20 })
    expect(toPNG).toHaveBeenCalledWith({ scaleFactor: 2 })
    expect(wc.send).toHaveBeenLastCalledWith(
      "heph:browser-pick-restore-overlay",
      expect.objectContaining({ requestId: expect.any(String) }),
    )
  })

  it("authenticates pick and cancel, and allows an immediate restart", async () => {
    const { wc, id, invoke, caller, pick, cancel, win } = setup()
    invoke("setBounds", id, { x: 0, y: 0, width: 100, height: 100 })
    const result = pick()
    const url = caller.senderFrame.url
    caller.senderFrame.url = "https://example.org"
    expect(pick).toThrow("Unexpected")
    cancel()
    expect(wc.send).toHaveBeenCalledTimes(1)
    caller.senderFrame.url = url
    cancel()
    expect(await result).toBeNull()
    expect(wc.send).toHaveBeenLastCalledWith(
      "heph:browser-pick-cancel",
      expect.objectContaining({ requestId: expect.any(String) }),
    )
    const next = pick()
    win.emit("closed")
    expect(await next).toBeNull()
    expect(wc.send).toHaveBeenCalledTimes(4)
    expect(mocks.off).toHaveBeenCalledWith(
      "heph:browser-pick-cancel",
      mocks.on.mock.lastCall?.[1],
    )
    expect(mocks.removeHandler).toHaveBeenCalledWith("heph:browser-pick")
  })

  it("ignores an old capture finishing after a restart", async () => {
    const { wc, id, invoke, pick, cancel } = setup()
    invoke("setBounds", id, { x: 0, y: 0, width: 100, height: 100 })
    const capture = Promise.withResolvers<never>()
    wc.capturePage.mockReturnValue(capture.promise)
    const sender = { senderFrame: wc.mainFrame }
    const result = pick()
    wc.emit(
      "ipc-message",
      sender,
      "heph:browser-picked",
      wc.send.mock.lastCall?.[1],
    )
    wc.emit(
      "ipc-message",
      sender,
      "heph:browser-hidden",
      wc.send.mock.lastCall?.[1],
    )
    cancel()
    expect(await result).toBeNull()
    const next = pick()
    capture.reject(new Error("discarded"))
    await new Promise<void>((resolve) => setImmediate(resolve))
    expect(wc.send).toHaveBeenLastCalledWith(
      "heph:browser-pick-start",
      expect.objectContaining({ requestId: expect.any(String) }),
    )
    cancel()
    expect(await next).toBeNull()
  })

  it("allows five minutes for annotations", async () => {
    vi.useFakeTimers()
    try {
      const { wc, id, invoke, pick } = setup()
      invoke("setBounds", id, { x: 0, y: 0, width: 100, height: 100 })
      const result = pick()
      vi.advanceTimersByTime(299_999)
      expect(wc.send).toHaveBeenCalledTimes(1)
      vi.advanceTimersByTime(1)
      expect(wc.send).toHaveBeenLastCalledWith(
        "heph:browser-pick-cancel",
        expect.objectContaining({ requestId: expect.any(String) }),
      )
      expect(await result).toBeNull()
    } finally {
      vi.useRealTimers()
    }
  })

  it("restores the overlay after a failed capture", async () => {
    const { wc, id, invoke, pick } = setup()
    invoke("setBounds", id, { x: 0, y: 0, width: 100, height: 100 })
    wc.capturePage.mockRejectedValue(new Error("capture failed"))
    const result = pick()
    const sender = { senderFrame: wc.mainFrame }
    wc.emit(
      "ipc-message",
      sender,
      "heph:browser-picked",
      wc.send.mock.lastCall?.[1],
    )
    wc.emit(
      "ipc-message",
      sender,
      "heph:browser-hidden",
      wc.send.mock.lastCall?.[1],
    )
    expect(await result).toBeNull()
    expect(wc.capturePage).toHaveBeenCalledOnce()
    expect(wc.send).toHaveBeenLastCalledWith(
      "heph:browser-pick-restore-overlay",
      expect.objectContaining({ requestId: expect.any(String) }),
    )
  })

  it.each(["reload", "close", "dispose"])(
    "cancels active picks and releases child views on %s",
    async (reason) => {
      const { win, id, invoke, wc, pick } = setup()
      invoke("setBounds", id, { x: 0, y: 0, width: 100, height: 100 })
      const result = pick()
      if (reason === "reload")
        win.webContents.emit("did-start-navigation", {
          isMainFrame: true,
          isSameDocument: false,
        })
      else if (reason === "close") win.emit("closed")
      else invoke("dispose", id)
      expect(await result).toBeNull()
      expect(wc.close).toHaveBeenCalledOnce()
      expect(() => invoke("reload", id)).toThrow("Unknown")
    },
  )
})
