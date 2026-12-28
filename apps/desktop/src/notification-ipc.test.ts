import { expect, it, vi } from "vitest"

const origin = "http://localhost:5050"
const handlers = new Map<string, (event: unknown, payload?: unknown) => void>()
const webContents = {
  mainFrame: {},
  send: vi.fn(),
  getURL: vi.fn(() => origin),
  setWindowOpenHandler: vi.fn(),
}
const win = {
  webContents,
  loadURL: vi.fn(),
  isDestroyed: () => false,
  isMinimized: () => true,
  isFocused: () => false,
  restore: vi.fn(),
  show: vi.fn(),
  focus: vi.fn(),
}
const show = vi.fn()
let click: () => void
vi.mock("electron", () => ({
  app: { setName: vi.fn(), on: vi.fn(), whenReady: async () => {} },
  ipcMain: { handle: (name: string, fn: () => void) => handlers.set(name, fn) },
  Menu: { buildFromTemplate: vi.fn(), setApplicationMenu: vi.fn() },
  BrowserWindow: class {
    constructor() {
      Object.assign(this, win)
    }
  },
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
    async ensureDaemon() {
      return { url: origin, token: "test" }
    }
  },
}))

it("checks the sender, origin and main frame for every alert IPC and restores the trusted window on click", async () => {
  await import("./main.js")
  await vi.waitFor(() => expect(win.loadURL).toHaveBeenCalledOnce())
  const caller = { sender: webContents, senderFrame: webContents.mainFrame }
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
