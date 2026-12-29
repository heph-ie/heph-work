import path from "node:path"
import { fileURLToPath } from "node:url"
import {
  app,
  BrowserWindow,
  dialog,
  ipcMain,
  Menu,
  Notification,
  shell,
} from "electron"
import { installBrowserService } from "./browser-service.js"
import { DaemonLauncher, defaultDaemonHomeDir } from "./daemon-launcher.js"
import { onWindowAllClosed, quitAndStopDaemon } from "./lifecycle.js"

/**
 * Electron thin shell (spec §4.1): the window is disposable — closing,
 * refreshing or restarting it must never interrupt daemon-hosted turns,
 * PTYs or CLI processes. The daemon is detached and adopted, never
 * owned. Red Line #5: window close and normal quit keep the daemon
 * alive on ALL platforms. Stopping or restarting requires explicit action.
 */

const here = path.dirname(fileURLToPath(import.meta.url))
app.setName("Heph Work")
const envPort = Number(process.env.HEPH_PORT)
const launcher = new DaemonLauncher({
  homeDir: defaultDaemonHomeDir(),
  port: Number.isInteger(envPort) && envPort > 0 ? envPort : undefined,
  profile: "desktop",
})

let mainWindow: BrowserWindow | null = null

function isCurrentWindow(win: BrowserWindow) {
  return win === mainWindow && !win.isDestroyed()
}

async function loadWorkbench(
  win: BrowserWindow,
  { url, token }: { url: string; token: string },
) {
  if (!isCurrentWindow(win)) return
  try {
    // The preload consumes the credential and removes it from the URL.
    await win.loadURL(`${url}/?token=${encodeURIComponent(token)}`)
  } catch (error) {
    // Closing the window mid-navigation aborts loadURL.
    if (isCurrentWindow(win)) throw error
  }
}

function buildMenu(): void {
  const menu = Menu.buildFromTemplate([
    {
      label: "Heph Work",
      submenu: [
        { role: "about" },
        { type: "separator" },
        {
          label: "Quit & Stop Daemon",
          click: () => {
            void quitAndStopDaemon(launcher, app)
          },
        },
        { type: "separator" },
        { role: "quit" },
      ],
    },
    { role: "editMenu" },
    { role: "viewMenu" },
    { role: "windowMenu" },
  ])
  Menu.setApplicationMenu(menu)
}

let opening: Promise<void> | undefined

function createWindow(): Promise<void> {
  opening ??= openWindow().finally(() => {
    opening = undefined
  })
  return opening
}

async function openWindow(): Promise<void> {
  let daemon: { url: string; token: string }
  try {
    daemon = await launcher.ensureDaemon()
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error)
    dialog.showErrorBox(
      "Heph Work failed to start daemon",
      `${message}\n\nCheck ${path.join(defaultDaemonHomeDir(), "daemon.log")} for details.`,
    )
    app.quit()
    return
  }
  const win = new BrowserWindow({
    width: 1440,
    height: 900,
    minWidth: 960,
    minHeight: 600,
    title: "Heph Work",
    ...(process.platform === "darwin"
      ? {
          titleBarStyle: "hiddenInset" as const,
          trafficLightPosition: { x: 16, y: 25 },
        }
      : {}),
    webPreferences: {
      preload: path.join(here, "preload.cjs"),
      contextIsolation: true,
      nodeIntegration: false,
    },
  })
  mainWindow = win
  win.once("closed", () => {
    if (mainWindow === win) mainWindow = null
  })
  installBrowserService(win, launcher.url)
  win.webContents.setWindowOpenHandler(({ url: targetUrl }) => {
    const target = URL.parse(targetUrl)
    if (target?.protocol === "http:" || target?.protocol === "https:") {
      void shell.openExternal(target.href).catch(() => {
        console.warn("Unable to open external link")
      })
    }
    return { action: "deny" }
  })
  await loadWorkbench(win, daemon)
}

app.whenReady().then(() => {
  let restarting: Promise<void> | undefined
  function trustedWindow(event: Electron.IpcMainInvokeEvent) {
    const win = mainWindow
    if (
      !win ||
      win.isDestroyed() ||
      event.sender !== win.webContents ||
      event.senderFrame !== win.webContents.mainFrame ||
      URL.parse(win.webContents.getURL())?.origin !== launcher.url
    ) {
      throw new Error("Unexpected desktop IPC caller")
    }
    return win
  }

  ipcMain.handle("heph:notify", (event, payload) => {
    const win = trustedWindow(event)
    if (!Notification.isSupported()) return
    const { title, body, silent, route } = payload
    if (
      typeof title !== "string" ||
      typeof body !== "string" ||
      typeof silent !== "boolean"
    ) {
      throw new TypeError("Invalid notification")
    }
    const notification = new Notification({ title, body, silent })
    notification.once("click", () => {
      if (
        !isCurrentWindow(win) ||
        URL.parse(win.webContents.getURL())?.origin !== launcher.url
      )
        return
      if (win.isMinimized()) win.restore()
      win.show()
      win.focus()
      win.webContents.send("heph:notification-click", { route })
    })
    notification.show()
  })
  ipcMain.handle("heph:badge", (event, count: number) => {
    trustedWindow(event)
    if (!Number.isSafeInteger(count) || count < 0)
      throw new TypeError("Invalid badge count")
    if (process.platform === "darwin")
      app.dock?.setBadge(count > 0 ? String(count) : "")
    if (process.platform === "linux") app.setBadgeCount(count)
  })
  ipcMain.handle("heph:dock-bounce", (event) => {
    const win = trustedWindow(event)
    if (process.platform === "darwin" && !win.isFocused())
      app.dock?.bounce("informational")
  })
  ipcMain.handle("heph:restart-daemon", async (event) => {
    const win = trustedWindow(event)
    restarting ??= launcher
      .restartDaemon()
      .then((daemon) => loadWorkbench(win, daemon))
      .finally(() => {
        restarting = undefined
      })
    return restarting
  })
  buildMenu()
  void createWindow()
  app.on("activate", () => {
    if (BrowserWindow.getAllWindows().length === 0) {
      void createWindow()
    }
  })
})

// Red Line #5: window close ≠ daemon death, on every platform. Just
// drop the window; the detached daemon keeps running.
app.on("window-all-closed", () => {
  onWindowAllClosed(app)
})
