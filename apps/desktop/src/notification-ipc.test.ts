import { EventEmitter } from "node:events"
import { afterEach, beforeEach, expect, it, vi } from "vitest"

const origin = "http://localhost:5050"
const handlers = new Map<
  string,
  (event: unknown, payload?: unknown) => unknown
>()
const app = Object.assign(new EventEmitter(), {
  setName: vi.fn(),
  whenReady: async () => {},
})
const restartDaemon = vi.fn(async () => ({ url: origin, token: "new+token" }))
const openExternal = vi.fn(async (_url: string) => {})
let win: MockWindow
class MockWindow extends EventEmitter {
  webContents = {
    mainFrame: {},
    send: vi.fn(),
    getURL: vi.fn(() => origin),
    setWindowOpenHandler: vi.fn(),
  }
  loadURL = vi.fn(async (_url: string) => {})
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
  static getAllWindows() {
    return []
  }
  get caller() {
    return { sender: this.webContents, senderFrame: this.webContents.mainFrame }
  }
}
const show = vi.fn()
let click: () => void
vi.mock("electron", () => ({
  app,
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
  defaultDaemonHomeDir: () => "/tmp",
  DaemonLauncher: class {
    url = origin
    restartDaemon = restartDaemon
    async ensureDaemon() {
      return { url: origin, token: "test" }
    }
  },
}))

beforeEach(async () => {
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
})

it("checks the sender, origin and main frame for every alert IPC and restores the trusted window on click", () => {
  const { webContents, caller } = win
  for (const name of ["heph:notify", "heph:badge", "heph:dock-bounce"]) {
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
