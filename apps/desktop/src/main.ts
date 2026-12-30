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
import {
  type DaemonAttachResult,
  DaemonLauncher,
  DaemonLauncherError,
  defaultDaemonHomeDir,
} from "./daemon-launcher.js"
import {
  CloseController,
  ClosePreference,
  QuitController,
} from "./lifecycle.js"

const here = path.dirname(fileURLToPath(import.meta.url))
app.setName("Heph Work")
let launcher: DaemonLauncher
let quit: QuitController
let updatePending = false
if (!app.requestSingleInstanceLock()) {
  app.quit()
} else {
  const envPort = Number(process.env.HEPH_PORT)
  launcher = new DaemonLauncher({
    homeDir: defaultDaemonHomeDir(),
    port: Number.isInteger(envPort) && envPort > 0 ? envPort : undefined,
    profile: "desktop",
  })
  quit = new QuitController(launcher, app)
  app.on("before-quit", (event) => void quit.beforeQuit(event))
  app.on("second-instance", activate)
  void app.whenReady().then(startDesktop)
}

let preference: ClosePreference
let closeController: CloseController | undefined
let tray: Tray | undefined
let mainWindow: BrowserWindow | null = null

function isCurrentWindow(win: BrowserWindow) {
  return win === mainWindow && !win.isDestroyed()
}

async function loadWorkbench(win: BrowserWindow, daemon: DaemonAttachResult) {
  if (!isCurrentWindow(win)) return
  const { url, token } = daemon
  updatePending = Boolean(daemon.updatePending)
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
  if (quit.quitting || !preference) return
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
          ? "最小化会让守护进程和任务在后台继续运行，退出应用会停止由桌面端托管的本地守护进程。"
          : "Minimizing keeps the daemon and tasks running in the background. Quitting stops the desktop-managed daemon.",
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
  let force = false
  let win: BrowserWindow | undefined
  while (!quit.quitting) {
    try {
      const daemon = await (force
        ? launcher.restartDaemon()
        : launcher.ensureDaemon())
      if (quit.quitting || (win && !isCurrentWindow(win))) return
      win ??= buildWindow()
      await loadWorkbench(win, daemon)
      return
    } catch (error) {
      if (quit.quitting) return
      const zh = app.getLocale().startsWith("zh")
      const reason = error instanceof DaemonLauncherError ? error : undefined
      const message = {
        auth_failed: zh
          ? "守护进程鉴权失败，请检查本地令牌。"
          : "Daemon authentication failed. Check the local token.",
        version_mismatch: zh
          ? "守护进程版本不兼容，请重启或更新守护进程。"
          : "Incompatible daemon. Restart or update the daemon.",
        busy_timeout: zh ? "守护进程无响应。" : "The daemon is not responding.",
        starting: zh
          ? "守护进程仍在启动，请稍后重试。"
          : "The daemon is still starting. Try again shortly.",
        unowned: zh
          ? "请在启动守护进程的终端中重启它。"
          : "Restart the daemon from its terminal.",
        startup_failed: zh
          ? "无法启动守护进程，请检查日志。"
          : "Could not start the daemon. Check the log.",
      }[reason?.code ?? "startup_failed"]
      const buttons = zh ? ["重试", "退出"] : ["Retry", "Quit"]
      const detail = [path.join(defaultDaemonHomeDir(), "daemon.log")]
      if (reason?.recoverable) {
        buttons.push(zh ? "强制重启" : "Force restart")
        detail.unshift(
          zh
            ? "强制重启将中断当前任务。"
            : "A forced restart interrupts active work.",
        )
      }
      const { response } = await dialog.showMessageBox({
        type: "warning",
        message,
        detail: detail.join("\n"),
        buttons,
        defaultId: 0,
        cancelId: 1,
      })
      if (quit.quitting) return
      if (response === 1) {
        app.quit()
        return
      }
      force = response === 2 && !!reason?.recoverable
    }
  }
}

function buildWindow() {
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
  return win
}

function startDesktop() {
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
  ipcMain.handle("heph:daemon-update-pending", (event) => {
    trustedWindow(event)
    return updatePending
  })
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
}
