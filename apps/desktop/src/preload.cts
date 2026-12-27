import electron = require("electron")

/**
 * CommonJS preload script (`.cts` -> `dist/preload.cjs`) required by Electron's
 * default sandboxed renderer (`contextIsolation: true`, `sandbox: true`).
 * Injects both the daemon bootstrap and desktop platform metadata.
 */
const params = new URLSearchParams(window.location.search)
const token = params.get("token")
const url = `${window.location.protocol}//${window.location.host}`

electron.contextBridge.exposeInMainWorld("__HEPH_DAEMON__", {
  url,
  token: token ?? "",
})

electron.contextBridge.exposeInMainWorld("__HEPH_DESKTOP__", {
  platform: process.platform,
  isDesktop: true,
  restartDaemon: () =>
    electron.ipcRenderer.invoke("heph:restart-daemon") as Promise<{
      url: string
      token: string
    }>,
})
