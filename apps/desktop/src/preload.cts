import electron = require("electron")

/**
 * CommonJS preload script (`.cts` -> `dist/preload.cjs`) required by Electron's
 * default sandboxed renderer (`contextIsolation: true`, `sandbox: true`).
 * Injects both the daemon bootstrap and desktop platform metadata.
 */
const page = new URL(window.location.href)
const token = page.searchParams.get("token")
if (token !== null) {
  page.searchParams.delete("token")
  window.history.replaceState(window.history.state, "", page.href)
}

electron.contextBridge.exposeInMainWorld("__HEPH_DAEMON__", {
  url: page.origin,
  token: token ?? "",
})

electron.contextBridge.exposeInMainWorld("__HEPH_DESKTOP__", {
  platform: process.platform,
  isDesktop: true,
  getCloseBehavior: () =>
    electron.ipcRenderer.invoke("heph:get-close-behavior"),
  setCloseBehavior: (value: string) =>
    electron.ipcRenderer.invoke("heph:set-close-behavior", value),
  acknowledgeClose: (id: string) =>
    electron.ipcRenderer.invoke("heph:acknowledge-close", id),
  resolveClose: (id: string, action: string, remember: boolean) =>
    electron.ipcRenderer.invoke("heph:resolve-close", id, action, remember),
  onCloseRequested(listener: (id: string | null) => void) {
    const handle = (_event: Electron.IpcRendererEvent, id: string | null) =>
      listener(id)
    electron.ipcRenderer.on("heph:close-requested", handle)
    return () => {
      electron.ipcRenderer.off("heph:close-requested", handle)
    }
  },
  notify: (payload: unknown) =>
    electron.ipcRenderer.invoke("heph:notify", payload),
  setBadgeCount: (count: number) =>
    electron.ipcRenderer.invoke("heph:badge", count),
  bounceDock: () => electron.ipcRenderer.invoke("heph:dock-bounce"),
  getPathForFile: (file: File) => electron.webUtils.getPathForFile(file),
  onNotificationClick(listener: (payload: unknown) => void) {
    const handle = (_event: Electron.IpcRendererEvent, payload: unknown) =>
      listener(payload)
    electron.ipcRenderer.on("heph:notification-click", handle)
    return () => {
      electron.ipcRenderer.off("heph:notification-click", handle)
    }
  },
  daemonUpdatePending: () =>
    electron.ipcRenderer.invoke(
      "heph:daemon-update-pending",
    ) as Promise<boolean>,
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
    const picks = new Map<string, string>()
    return {
      migrationSupported: false,
      mount: (options?: import("./browser-service.js").MountOptions) =>
        invoke("mount", "", options),
      navigate: (id: string, url: string, expectedOrigin?: string) =>
        invoke("navigate", id, { url, expectedOrigin }),
      snapshot: (id: string, options?: unknown) =>
        invoke("snapshot", id, options),
      consoleMessages: (id: string, options?: unknown) =>
        invoke("consoleMessages", id, options),
      screenshot: (id: string, options?: unknown) =>
        invoke("screenshot", id, options),
      click: (id: string, options?: unknown) => invoke("click", id, options),
      type: (id: string, options?: unknown) => invoke("type", id, options),
      pressKey: (id: string, options?: unknown) =>
        invoke("pressKey", id, options),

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
      pickElement: async (
        id: string,
        options?: import("./browser-service.js").PickElementOptions,
      ) => {
        if (picks.has(id)) return null
        const requestId = options?.requestId || crypto.randomUUID()
        picks.set(id, requestId)
        try {
          return await electron.ipcRenderer.invoke("heph:browser-pick", id, {
            ...options,
            requestId,
          })
        } finally {
          if (picks.get(id) === requestId) picks.delete(id)
        }
      },
      cancelPickElement: (id: string, requestId = picks.get(id)) => {
        if (!requestId || requestId !== picks.get(id)) return
        picks.delete(id)
        electron.ipcRenderer.send("heph:browser-pick-cancel", id, requestId)
      },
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
