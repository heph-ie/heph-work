import { contextBridge } from "electron"

/**
 * Injects the daemon bootstrap into the renderer. main.tsx prefers
 * `globalThis.__HEPH_DAEMON__` over the `?token=` URL (which the shell
 * uses only as a transport into this bridge).
 */
const params = new URLSearchParams(window.location.search)
const token = params.get("token")
const url = `${window.location.protocol}//${window.location.host}`

contextBridge.exposeInMainWorld("__HEPH_DAEMON__", {
  url,
  token: token ?? "",
})
