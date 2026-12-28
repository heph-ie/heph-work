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
    electron.ipcRenderer.invoke("heph:restart-daemon") as Promise<void>,
})

function invoke(action: string, id: string, arg?: unknown) {
  return electron.ipcRenderer.invoke("heph:browser", action, id, arg)
}

let browserConsumed = false
electron.contextBridge.exposeInMainWorld("hephDesktop", {
  consumeBrowser() {
    if (browserConsumed) return
    browserConsumed = true
    return {
      mount: (options?: import("./browser-service.js").MountOptions) =>
        invoke("mount", "", options),
      navigate: (id: string, url: string) => invoke("navigate", id, url),
      back: (id: string) => invoke("back", id),
      forward: (id: string) => invoke("forward", id),
      reload: (id: string) => invoke("reload", id),
      stop: (id: string) => invoke("stop", id),
      setBounds: (id: string, bounds: Electron.Rectangle | null) => {
        void invoke("setBounds", id, bounds).catch(() => {})
      },
      subscribe: (id: string, listener: (state: unknown) => void) => {
        const handle = (
          _event: Electron.IpcRendererEvent,
          key: string,
          state: unknown,
        ) => {
          if (key === id) listener(state)
        }
        electron.ipcRenderer.on("heph:browser-state", handle)
        return () => {
          electron.ipcRenderer.off("heph:browser-state", handle)
        }
      },
      pickElement: (
        id: string,
        options?: import("./browser-service.js").PickElementOptions,
      ) => electron.ipcRenderer.invoke("heph:browser-pick", id, options),
      cancelPickElement: (id: string) =>
        electron.ipcRenderer.send("heph:browser-pick-cancel", id),
      dispose: (id: string) => {
        void invoke("dispose", id).catch(() => {})
      },
      requestProfileMigration: (
        profileId: string,
        options?: { siteHost?: string },
      ) => invoke("requestProfileMigration", profileId, options),
      clearCookies: (id: string) => invoke("clearCookies", id),
      clearProfile: (profileId: string) => invoke("clearProfile", profileId),
    }
  },
})
