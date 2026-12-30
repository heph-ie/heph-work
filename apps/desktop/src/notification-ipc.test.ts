import { EventEmitter } from "node:events"
import { mkdtempSync, rmSync } from "node:fs"
import os from "node:os"
import path from "node:path"
import { afterEach, beforeEach, expect, it, vi } from "vitest"

const origin = "http://localhost:5050"
const handlers = new Map<
  string,
  (event: unknown, ...payload: unknown[]) => unknown
>()
let userData: string
const stopDaemon = vi.fn(async () => {})
const showMessageBox = vi.fn(async () => ({
  response: 2,
  checkboxChecked: false,
}))
const app = Object.assign(new EventEmitter(), {
  requestSingleInstanceLock: vi.fn(() => true),
  setName: vi.fn(),
  getPath: () => userData,
  getLocale: () => "en",
  getFileIcon: async () => ({ isEmpty: () => false }),
  quit: vi.fn((): void => {
    app.emit("before-quit", { preventDefault: vi.fn() })
  }),
  whenReady: async () => {},
})
const ensureDaemon = vi.fn(async () => ({
  url: origin,
  token: "test",
  updatePending: false,
}))
class DaemonLauncherError extends Error {
  constructor(
    readonly code: string,
    readonly recoverable: boolean,
  ) {
    super(code)
  }
}
const restartDaemon = vi.fn(async () => ({ url: origin, token: "new+token" }))
const openExternal = vi.fn(async (_url: string) => {})
const initialLoad = vi.fn(async (_url: string) => {})
let win: MockWindow
class MockWindow extends EventEmitter {
  hide = vi.fn()
  webContents = Object.assign(new EventEmitter(), {
    isCrashed: vi.fn(() => false),
    isDestroyed: () => false,
    isLoadingMainFrame: vi.fn(() => false),
    mainFrame: {},
    send: vi.fn(),
    getURL: vi.fn(() => origin),
    setWindowOpenHandler: vi.fn(),
  })
  loadURL = vi.fn((url: string) => initialLoad(url))
  isDestroyed = vi.fn(() => false)
  isMinimized = () => true
  isFocused = () => false
  restore = vi.fn()
  show = vi.fn()
  focus = vi.fn()

  constructor() {
    super()
    win = this
  }
  get caller() {
    return { sender: this.webContents, senderFrame: this.webContents.mainFrame }
  }
}
const show = vi.fn()
let click: () => void
vi.mock("electron", () => ({
  app,
  Tray: class extends EventEmitter {
    setToolTip = vi.fn()
    setContextMenu = vi.fn()
  },
  dialog: { showMessageBox },
  shell: { openExternal },
  ipcMain: { handle: (name: string, fn: () => void) => handlers.set(name, fn) },
  Menu: { buildFromTemplate: vi.fn(), setApplicationMenu: vi.fn() },
  BrowserWindow: MockWindow,
  Notification: class {
    static isSupported() {
      return true
    }
    once(_event: string, handler: () => void) {
      click = handler
    }
    show = show
  },
}))
vi.mock("./browser-service.js", () => ({ installBrowserService: vi.fn() }))
vi.mock("./daemon-launcher.js", () => ({
  DaemonLauncherError,
  SHUTDOWN_TIMEOUT_MS: 20_000,
  defaultDaemonHomeDir: () => userData,
  DaemonLauncher: class {
    url = origin
    restartDaemon = restartDaemon
    stopDaemon = stopDaemon
    ensureDaemon = ensureDaemon
  },
}))

beforeEach(async () => {
  userData = mkdtempSync(path.join(os.tmpdir(), "heph-close-"))
  vi.resetModules()
  vi.clearAllMocks()
  app.removeAllListeners()
  handlers.clear()
  await import("./main.js")
  await vi.waitFor(() => expect(win.loadURL).toHaveBeenCalledOnce())
  vi.useFakeTimers()
})

afterEach(() => {
  vi.useRealTimers()
  rmSync(userData, { recursive: true, force: true })
})

it("checks the sender, origin and main frame for every alert IPC and restores the trusted window on click", () => {
  const { webContents, caller } = win
  for (const name of [
    "heph:notify",
    "heph:badge",
    "heph:dock-bounce",
    "heph:resolve-close",
    "heph:acknowledge-close",
    "heph:daemon-update-pending",
    "heph:get-close-behavior",
    "heph:set-close-behavior",
  ]) {
    const handler = handlers.get(name)
    if (!handler) throw Error(name)
    expect(() => handler({ ...caller, senderFrame: {} })).toThrow("Unexpected")
    expect(() => handler({ ...caller, sender: {} })).toThrow("Unexpected")
    webContents.getURL.mockReturnValueOnce("https://other.invalid")
    expect(() => handler(caller)).toThrow("Unexpected")
  }
  expect(() => handlers.get("heph:badge")?.(caller, -1)).toThrow(
    "Invalid badge count",
  )
  const route = { kind: "needs-you" }
  handlers.get("heph:notify")?.(caller, {
    title: "Review",
    body: "Continue?",
    silent: true,
    route,
  })
  expect(show).toHaveBeenCalledOnce()
  click()
  expect(win.restore).toHaveBeenCalledOnce()
  expect(win.focus).toHaveBeenCalledOnce()
  expect(webContents.send).toHaveBeenCalledWith("heph:notification-click", {
    route,
  })
})

it("rejects malformed IPC origins and drops clicks after a malformed navigation", () => {
  handlers.get("heph:notify")?.(win.caller, {
    title: "Review",
    body: "Continue?",
    silent: true,
  })
  win.webContents.getURL.mockReturnValue("http://[")
  expect(() => handlers.get("heph:badge")?.(win.caller, 1)).toThrow(
    "Unexpected desktop IPC caller",
  )
  expect(click).not.toThrow()
  expect(win.focus).not.toHaveBeenCalled()
  expect(win.webContents.send).not.toHaveBeenCalled()
})

it("only sends well-formed web links to the external browser", () => {
  const [open] = win.webContents.setWindowOpenHandler.mock.calls[0]
  for (const url of ["http://[", "https://", "file:///tmp", "invalid"]) {
    expect(open({ url })).toEqual({ action: "deny" })
  }
  expect(openExternal).not.toHaveBeenCalled()
  expect(open({ url: "https://example.org/path" })).toEqual({ action: "deny" })
  expect(openExternal).toHaveBeenCalledWith("https://example.org/path")
})

it("drops the closed window even if its web contents are still reachable", () => {
  win.emit("closed")
  expect(() => handlers.get("heph:badge")?.(win.caller, 1)).toThrow(
    "Unexpected desktop IPC caller",
  )
})

function restart() {
  const invoke = handlers.get("heph:restart-daemon")
  if (!invoke) throw new Error("Missing restart handler")
  return invoke(win.caller) as Promise<void>
}

it("shares a restart until the new authenticated page finishes loading", async () => {
  const loading = Promise.withResolvers<void>()
  win.loadURL.mockReturnValueOnce(loading.promise)
  const done = vi.fn()
  const first = restart().then(done)
  await vi.runAllTimersAsync()
  expect(win.loadURL).toHaveBeenLastCalledWith(`${origin}/?token=new%2Btoken`)
  expect(done).not.toHaveBeenCalled()
  const second = restart()
  expect(restartDaemon).toHaveBeenCalledOnce()
  loading.resolve()
  await Promise.all([first, second])
  expect(done).toHaveBeenCalledOnce()
})

it("propagates a live window load failure and permits a fresh restart", async () => {
  win.loadURL.mockRejectedValueOnce(new Error("reload failed"))
  await expect(restart()).rejects.toThrow("reload failed")
  await restart()
  expect(restartDaemon).toHaveBeenCalledTimes(2)
})

it.each(["destroyed", "replaced"])(
  "skips a window %s while waiting for the daemon",
  async (reason) => {
    const pending = Promise.withResolvers<{ url: string; token: string }>()
    restartDaemon.mockReturnValueOnce(pending.promise)
    const previous = win
    const task = restart()
    if (reason === "destroyed") previous.isDestroyed.mockReturnValue(true)
    else {
      previous.isDestroyed.mockReturnValue(true)
      app.emit("activate")
      await vi.runAllTimersAsync()
      expect(win).not.toBe(previous)
      previous.emit("closed")
      expect(() => handlers.get("heph:badge")?.(win.caller, 1)).not.toThrow()
    }
    pending.resolve({ url: origin, token: "obsolete" })
    await task
    await vi.runAllTimersAsync()
    expect(previous.loadURL).toHaveBeenCalledOnce()
    expect(win.loadURL).toHaveBeenCalledOnce()
  },
)

it("ignores a navigation aborted by window destruction mid-reload", async () => {
  const loading = Promise.withResolvers<void>()
  win.loadURL.mockReturnValueOnce(loading.promise)
  const task = restart()
  await vi.runAllTimersAsync()
  expect(win.loadURL).toHaveBeenCalledTimes(2)
  win.isDestroyed.mockReturnValue(true)
  loading.reject(new Error("aborted"))
  await expect(task).resolves.toBeUndefined()
})

function invoke(name: string, ...args: unknown[]) {
  const handler = handlers.get(`heph:${name}`)
  if (!handler) throw new Error(name)
  return handler(win.caller, ...args)
}

function requestClose() {
  const preventDefault = vi.fn()
  win.emit("close", { preventDefault })
  expect(preventDefault).toHaveBeenCalledOnce()
}

it("asks once, honors cancel and remembers minimize across Dock activation", async () => {
  expect(invoke("get-close-behavior")).toBe("ask")
  expect(() => invoke("set-close-behavior", "invalid")).toThrow("Invalid")
  requestClose()
  requestClose()
  const { send } = win.webContents
  expect(send).toHaveBeenCalledOnce()
  expect(send).toHaveBeenCalledWith("heph:close-requested", expect.any(String))
  const [, id] = send.mock.calls[0]
  invoke("acknowledge-close", id)
  await vi.runAllTimersAsync()
  expect(showMessageBox).not.toHaveBeenCalled()
  invoke("resolve-close", id, "cancel", true)
  expect(invoke("get-close-behavior")).toBe("ask")
  requestClose()
  invoke("resolve-close", id, "quit", true)
  expect(app.quit).not.toHaveBeenCalled()
  invoke("resolve-close", send.mock.calls[1][1], "minimize", true)
  expect(invoke("get-close-behavior")).toBe("minimize")
  expect(win.hide).toHaveBeenCalledOnce()
  const hidden = win
  app.emit("activate")
  await vi.runAllTimersAsync()
  expect(win).toBe(hidden)
  expect(win.show).toHaveBeenCalledOnce()
  expect(win.focus).toHaveBeenCalledOnce()
  requestClose()
  expect(win.hide).toHaveBeenCalledTimes(2)
  expect(send).toHaveBeenCalledTimes(2)
  expect(stopDaemon).not.toHaveBeenCalled()
})

it.each(["saved", "dialog"])(
  "quits through before-quit using the %s choice",
  async (source) => {
    if (source === "saved") invoke("set-close-behavior", "quit")
    requestClose()
    if (source === "dialog")
      invoke(
        "resolve-close",
        win.webContents.send.mock.calls[0][1],
        "quit",
        true,
      )
    await vi.runAllTimersAsync()
    expect(invoke("get-close-behavior")).toBe("quit")
    expect(stopDaemon).toHaveBeenCalledOnce()
    expect(app.quit).toHaveBeenCalledTimes(2)
    const preventDefault = vi.fn()
    win.emit("close", { preventDefault })
    expect(preventDefault).not.toHaveBeenCalled()
  },
)

it.each(["timeout", "unresponsive", "crash", "loading", "reload", "repeat"])(
  "falls back to a native dialog on %s",
  async (reason) => {
    if (reason === "loading")
      win.webContents.isLoadingMainFrame.mockReturnValue(true)
    showMessageBox.mockResolvedValueOnce({ response: 0, checkboxChecked: true })
    requestClose()
    if (reason !== "timeout" && reason !== "loading") {
      invoke("acknowledge-close", win.webContents.send.mock.calls[0][1])
      if (reason === "repeat") requestClose()
      if (reason === "unresponsive") win.emit("unresponsive")
      if (reason === "reload")
        win.webContents.emit("did-start-navigation", {
          isMainFrame: true,
          isSameDocument: false,
        })
      if (reason === "crash") {
        win.webContents.isCrashed.mockReturnValue(true)
        win.webContents.emit("render-process-gone")
      }
    }
    await vi.runAllTimersAsync()
    expect(showMessageBox).toHaveBeenCalledOnce()
    expect(win.hide).toHaveBeenCalledOnce()
    expect(invoke("get-close-behavior")).toBe("minimize")
    expect(stopDaemon).not.toHaveBeenCalled()
  },
)

it("exits the secondary process without discovering or stopping any daemon", async () => {
  vi.resetModules()
  vi.clearAllMocks()
  app.removeAllListeners()
  handlers.clear()
  app.requestSingleInstanceLock.mockReturnValueOnce(false)
  await import("./main.js")
  expect(app.quit).toHaveBeenCalledOnce()
  expect(handlers.size).toBe(0)
  expect(ensureDaemon).not.toHaveBeenCalled()
  expect(stopDaemon).not.toHaveBeenCalled()
})

it("restores the existing window on second launch and clears deferred upgrade after restart", async () => {
  app.emit("second-instance")
  expect(win.restore).toHaveBeenCalledOnce()
  expect(win.show).toHaveBeenCalledOnce()
  expect(win.focus).toHaveBeenCalledOnce()
  expect(ensureDaemon).toHaveBeenCalledOnce()
  win.emit("closed")
  ensureDaemon.mockResolvedValueOnce({
    url: origin,
    token: "old",
    updatePending: true,
  })
  app.emit("second-instance")
  await vi.runAllTimersAsync()
  expect(invoke("daemon-update-pending")).toBe(true)
  await restart()
  expect(invoke("daemon-update-pending")).toBe(false)
})

it("only offers forced recovery for a verified, managed daemon", async () => {
  win.emit("closed")
  ensureDaemon
    .mockRejectedValueOnce(new DaemonLauncherError("auth_failed", false))
    .mockRejectedValueOnce(new DaemonLauncherError("busy_timeout", true))
  showMessageBox.mockResolvedValueOnce({ response: 0, checkboxChecked: false })
  app.emit("activate")
  await vi.runAllTimersAsync()
  expect(showMessageBox).toHaveBeenNthCalledWith(
    1,
    expect.objectContaining({
      buttons: ["Retry", "Quit"],
      message: expect.stringContaining("authentication"),
    }),
  )
  expect(showMessageBox).toHaveBeenNthCalledWith(
    2,
    expect.objectContaining({
      buttons: ["Retry", "Quit", "Force restart"],
      message: expect.stringContaining("not responding"),
    }),
  )
  expect(restartDaemon).toHaveBeenCalledOnce()
  expect(win.loadURL).toHaveBeenCalledWith(`${origin}/?token=new%2Btoken`)
})

it("retries a failed initial navigation without leaking the token or opening another window", async () => {
  win.emit("closed")
  initialLoad.mockRejectedValueOnce(new Error("failed to load ?token=private"))
  showMessageBox.mockResolvedValueOnce({ response: 0, checkboxChecked: false })
  app.emit("activate")
  await vi.runAllTimersAsync()
  expect(showMessageBox).toHaveBeenCalledOnce()
  expect(JSON.stringify(showMessageBox.mock.calls)).not.toContain(
    "token=private",
  )
  expect(win.loadURL).toHaveBeenCalledTimes(2)
  expect(restartDaemon).not.toHaveBeenCalled()
})

it("allows quitting after an incompatible standalone daemon refuses attachment", async () => {
  win.emit("closed")
  ensureDaemon.mockRejectedValueOnce(
    new DaemonLauncherError("version_mismatch", false),
  )
  showMessageBox.mockResolvedValueOnce({ response: 1, checkboxChecked: false })
  app.emit("activate")
  await vi.runAllTimersAsync()
  expect(showMessageBox).toHaveBeenCalledWith(
    expect.objectContaining({
      buttons: ["Retry", "Quit"],
      message: expect.stringContaining("Incompatible daemon"),
    }),
  )
  expect(restartDaemon).not.toHaveBeenCalled()
  expect(app.quit).toHaveBeenCalledTimes(2)
})
