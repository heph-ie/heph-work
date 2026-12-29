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
  Tray,
} from "electron"
import { installBrowserService } from "./browser-service.js"
import { DaemonLauncher, defaultDaemonHomeDir } from "./daemon-launcher.js"
import {
  CloseController,
  ClosePreference,
  QuitController,
} from "./lifecycle.js"

const here = path.dirname(fileURLToPath(import.meta.url))
app.setName("Heph Work")
const envPort = Number(process.env.HEPH_PORT)
const launcher = new DaemonLauncher({
  homeDir: defaultDaemonHomeDir(),
  port: Number.isInteger(envPort) && envPort > 0 ? envPort : undefined,
  profile: "desktop",
})

const quit = new QuitController(launcher, app)
app.on("before-quit", (event) => void quit.beforeQuit(event))

let preference: ClosePreference
let closeController: CloseController | undefined
let tray: Tray | undefined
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
        { role: "close", accelerator: "CommandOrControl+W" },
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

function restore(win: BrowserWindow) {
  if (win.isMinimized()) win.restore()
  win.show()
  win.focus()
}

function activate() {
  if (quit.quitting) return
  if (mainWindow && isCurrentWindow(mainWindow)) restore(mainWindow)
  else void createWindow()
}

async function installTray() {
  if (process.platform === "darwin") return
  try {
    const icon = await app.getFileIcon(process.execPath, { size: "small" })
    if (quit.quitting || icon.isEmpty()) return
    tray = new Tray(icon)
    tray.setToolTip("Heph Work")
    tray.on("click", activate)
    tray.setContextMenu(
      Menu.buildFromTemplate([
        { label: "Heph Work", click: activate },
        { role: "quit" },
      ]),
    )
  } catch (error) {
    console.warn("Desktop tray unavailable", error)
  }
}

function installCloseHandler(win: BrowserWindow) {
  const controller = new CloseController(preference, {
    quitting: () => quit.quitting || !isCurrentWindow(win),
    minimize: () => {
      if (process.platform === "darwin" || tray) win.hide()
      else win.minimize()
    },
    quit: () => app.quit(),
    send: (id) => {
      const page = win.webContents
      if (
        page.isDestroyed() ||
        page.isCrashed() ||
        page.isLoadingMainFrame() ||
        URL.parse(page.getURL())?.origin !== launcher.url
      )
        return false
      try {
        page.send("heph:close-requested", id)
        return true
      } catch {
        return false
      }
    },
    askNative: async () => {
      const zh = app.getLocale().startsWith("zh")
      const { response, checkboxChecked } = await dialog.showMessageBox(win, {
        message: zh ? "关闭 Heph Work？" : "Close Heph Work?",
        detail: zh
          ? "最小化会让守护进程和任务在后台继续运行，退出应用会停止本地守护进程。"
          : "Minimizing keeps the daemon and tasks running in the background. Quitting stops the local daemon.",
        buttons: zh
          ? ["最小化到后台", "退出应用", "取消"]
          : ["Minimize to background", "Quit app", "Cancel"],
        defaultId: 0,
        cancelId: 2,
        checkboxLabel: zh ? "记住我的选择" : "Remember my choice",
      })
      return {
        choice:
          response === 0 ? "minimize" : response === 1 ? "quit" : "cancel",
        remember: checkboxChecked,
      }
    },
  })
  closeController = controller
  win.on("close", (event) => controller.close(event))
  const fallback = () => void controller.fallback()
  win.on("unresponsive", fallback)
  win.webContents.on("render-process-gone", fallback)
  win.webContents.on("did-start-navigation", (details) => {
    if (details.isMainFrame && !details.isSameDocument) fallback()
  })
  win.once("closed", () => {
    controller.dispose()
    if (mainWindow === win) {
      mainWindow = null
      closeController = undefined
    }
  })
}

async function openWindow(): Promise<void> {
  let daemon: { url: string; token: string }
  try {
    daemon = await launcher.ensureDaemon()
  } catch (error) {
    if (quit.quitting) return
    const message = error instanceof Error ? error.message : String(error)
    dialog.showErrorBox(
      "Heph Work failed to start daemon",
      `${message}\n\nCheck ${path.join(defaultDaemonHomeDir(), "daemon.log")} for details.`,
    )
    app.quit()
    return
  }
  if (quit.quitting) return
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
  installCloseHandler(win)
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

  preference = new ClosePreference(
    path.join(app.getPath("userData"), "close-behavior.json"),
  )
  ipcMain.handle("heph:get-close-behavior", (event) => {
    trustedWindow(event)
    return preference.get()
  })
  ipcMain.handle("heph:set-close-behavior", (event, value) => {
    trustedWindow(event)
    preference.set(value)
  })
  ipcMain.handle("heph:acknowledge-close", (event, id) => {
    trustedWindow(event)
    closeController?.acknowledge(id)
  })
  ipcMain.handle("heph:resolve-close", (event, id, action, remember) => {
    trustedWindow(event)
    closeController?.resolve(id, action, remember)
  })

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
      restore(win)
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
    if (quit.quitting) throw new Error("Application is quitting")
    restarting ??= launcher
      .restartDaemon()
      .then((daemon) => loadWorkbench(win, daemon))
      .finally(() => {
        restarting = undefined
      })
    return restarting
  })
  if (quit.quitting) return
  buildMenu()
  void installTray()
  void createWindow()
  app.on("activate", activate)
})
