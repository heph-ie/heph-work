import { createHash, randomUUID } from "node:crypto"
import path from "node:path"
import {
  type BrowserWindow,
  type IpcMainEvent,
  type IpcMainInvokeEvent,
  ipcMain,
  type Rectangle,
  type Session,
  type Size,
  session,
  type WebContents,
  WebContentsView,
} from "electron"
import { browserControl } from "./browser-control.js"

export interface MountOptions {
  profileId?: string
  persistent?: boolean
  userAgentMode?: "default" | "chromium"
}

function validateProfile(profileId: string) {
  if (typeof profileId !== "string" || !profileId.trim())
    throw new Error("Invalid profile")
}

function partitionFor(profileId = "default") {
  validateProfile(profileId)
  return (
    "persist:heph-browser-" +
    createHash("sha256").update(profileId).digest("hex").slice(0, 16)
  )
}

function effectivePort(url: URL) {
  if (url.port) return url.port
  if (url.protocol === "http:" || url.protocol === "ws:") return "80"
  if (url.protocol === "https:" || url.protocol === "wss:") return "443"
  return ""
}

function isSameHostAndPort(candidateUrl: URL, daemonUrl: URL) {
  return (
    candidateUrl.hostname.toLowerCase() === daemonUrl.hostname.toLowerCase() &&
    effectivePort(candidateUrl) === effectivePort(daemonUrl)
  )
}

function allowed(target: URL | null, daemonUrl: URL): target is URL {
  return (
    target !== null &&
    (target.protocol === "http:" || target.protocol === "https:") &&
    !isSameHostAndPort(target, daemonUrl)
  )
}

const configured = new WeakSet<Session>()
function isolate(profile: Session, daemonUrl: URL) {
  // Electron replaces the previous listener. A persistent session can outlive
  // a window and must always protect the active daemon host and port.
  profile.webRequest.onBeforeRequest((details, callback) => {
    const frame =
      details.resourceType === "mainFrame" ||
      details.resourceType === "subFrame"
    const target = URL.parse(details.url)
    const daemon = target !== null && isSameHostAndPort(target, daemonUrl)
    callback({ cancel: daemon || (frame && !allowed(target, daemonUrl)) })
  })
  if (configured.has(profile)) return
  configured.add(profile)
  profile.setPermissionRequestHandler((_wc, _permission, callback) =>
    callback(false),
  )
  profile.setPermissionCheckHandler(() => false)
  profile.setDevicePermissionHandler(() => false)
  profile.on("will-download", (event) => event.preventDefault())
}

function chromiumUA() {
  const platform =
    process.platform === "darwin"
      ? "Macintosh; Intel Mac OS X 10_15_7"
      : process.platform === "win32"
        ? "Windows NT 10.0; Win64; x64"
        : "X11; Linux x86_64"
  return `Mozilla/5.0 (${platform}) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/${process.versions.chrome.split(".")[0]}.0.0.0 Safari/537.36`
}

export interface PickerToken {
  requestId: string
  navigationGeneration: number
}

export interface PickElementOptions extends Partial<PickerToken> {
  locale?: "en" | "zh-CN"
  theme?: "light" | "dark"
  canSend?: boolean
}

interface PickItem {
  tagName: string
  selector: string
  componentName?: string
  source?: { file: string; line?: number; column?: number }
  htmlPreview?: string
  styles?: Record<string, string>
}

interface Pick extends PickItem, PickerToken {
  viewport: Size
  rect: Rectangle
  pageUrl: string
  pageTitle?: string
  comment?: string
  action: "attach" | "send" | "copy"
  elements: PickItem[]
}

async function capture(
  wc: WebContents,
  { rect, viewport, ...selection }: Pick,
) {
  const image = await wc.capturePage()
  const { width, height } = image.getSize()
  const sx = width / viewport.width
  const sy = height / viewport.height
  const x = Math.max(0, Math.floor(rect.x * sx))
  const y = Math.max(0, Math.floor(rect.y * sy))
  const right = Math.min(width, Math.ceil((rect.x + rect.width) * sx))
  const bottom = Math.min(height, Math.ceil((rect.y + rect.height) * sy))
  if (!(right > x && bottom > y)) return null
  const scaleFactor = Math.max(1, ...image.getScaleFactors())
  const png = image
    .crop({ x, y, width: right - x, height: bottom - y })
    .toPNG({ scaleFactor })
  return { ...selection, screenshotPng: new Uint8Array(png) }
}

type Selection = Awaited<ReturnType<typeof capture>>
function picker(wc: WebContents) {
  let pending:
    | {
        token: PickerToken
        resolve: (value: Selection) => void
        timer: NodeJS.Timeout
        pick?: Pick
        capturing?: boolean
      }
    | undefined
  function finish(
    value: Selection = null,
    overlay: "cancel" | "restore" | "gone" = "cancel",
  ) {
    if (!pending) return
    const { token } = pending
    clearTimeout(pending.timer)
    pending.resolve(value)
    pending = undefined
    try {
      if (overlay === "gone" || wc.isDestroyed()) return
      wc.send(
        overlay === "restore"
          ? "heph:browser-pick-restore-overlay"
          : "heph:browser-pick-cancel",
        token,
      )
    } catch (error) {
      if (!wc.isDestroyed()) throw error
    }
  }
  wc.on(
    "ipc-message",
    async (event, channel, data: (Pick & { cancelled?: boolean }) | null) => {
      const request = pending
      if (
        !request ||
        event.senderFrame !== wc.mainFrame ||
        data?.requestId !== request.token.requestId ||
        data.navigationGeneration !== request.token.navigationGeneration
      )
        return
      if (channel === "heph:browser-picked") {
        if (data.cancelled) return finish()
        if (request.pick) return
        request.pick = data
        wc.send("heph:browser-pick-hide-overlay", request.token)
      } else if (
        channel === "heph:browser-hidden" &&
        request.pick &&
        !request.capturing
      ) {
        request.capturing = true
        let result: Selection = null
        try {
          result = await capture(wc, request.pick)
        } catch {
          // A failed capture cancels the selection.
        } finally {
          if (request === pending) finish(result, "restore")
        }
      }
    },
  )
  return {
    cancel: () => finish(),
    rendererGone: () => finish(null, "gone"),
    cancelRequest(requestId: string) {
      if (pending && pending.token.requestId === requestId) finish()
    },
    start(navigationGeneration: number, options?: PickElementOptions) {
      if (
        pending ||
        wc.isLoadingMainFrame() ||
        (options?.navigationGeneration !== undefined &&
          options.navigationGeneration !== navigationGeneration)
      )
        return null
      const token = {
        requestId: options?.requestId || randomUUID(),
        navigationGeneration,
      }
      return new Promise<Selection>((resolve) => {
        pending = { token, resolve, timer: setTimeout(() => finish(), 300_000) }
        try {
          wc.focus()
          wc.send("heph:browser-pick-start", { ...options, ...token })
        } catch {
          finish()
        }
      })
    },
  }
}

function createView(
  win: BrowserWindow,
  daemonUrl: URL,
  id: string,
  options: MountOptions,
) {
  const partition =
    options.persistent === false
      ? `heph-browser-${id}`
      : partitionFor(options.profileId)
  isolate(session.fromPartition(partition), daemonUrl)
  const view = new WebContentsView({
    webPreferences: {
      partition,
      sandbox: true,
      contextIsolation: true,
      nodeIntegration: false,
      webSecurity: true,
      preload: path.join(import.meta.dirname, "browser-guest.cjs"),
    },
  })
  const wc = view.webContents
  if (options.userAgentMode === "chromium") wc.setUserAgent(chromiumUA())
  wc.setWindowOpenHandler(() => ({ action: "deny" }))
  const guard = (event: { url: string; preventDefault(): void }) => {
    if (!allowed(URL.parse(event.url), daemonUrl)) event.preventDefault()
  }
  wc.on("will-frame-navigate", guard)
  wc.on("will-redirect", guard)
  const pick = picker(wc)
  const history = wc.navigationHistory
  let status: "mounting" | "ready" | "crashed" | "disposed" = "mounting"
  let crashedReason: string | undefined
  let navigationGeneration = 0
  const control = browserControl(
    wc,
    () => status === "ready" && allowed(URL.parse(wc.getURL()), daemonUrl),
  )
  const publish = () => {
    if (status === "disposed" || win.isDestroyed() || wc.isDestroyed()) return
    win.webContents.send("heph:browser-state", id, {
      status,
      crashedReason,
      migrationSupported: false,
      navigationGeneration,
      url: wc.getURL(),
      title: wc.getTitle(),
      canGoBack: history.canGoBack(),
      canGoForward: history.canGoForward(),
      loading: status !== "crashed" && wc.isLoading(),
    })
  }
  wc.on("did-start-loading", publish)
  wc.on("did-stop-loading", publish)
  wc.on("did-start-navigation", (event) => {
    if (!event.isMainFrame || status === "disposed") return
    navigationGeneration++
    control.reset()
    pick.cancel()
    status = "mounting"
    crashedReason = undefined
    publish()
  })
  wc.on("render-process-gone", (_event, details) => {
    if (status === "disposed") return
    navigationGeneration++
    control.reset()
    status = "crashed"
    crashedReason = details.reason
    pick.rendererGone()
    publish()
  })
  function ready() {
    if (status !== "mounting") return
    status = "ready"
    publish()
  }
  wc.on("did-navigate", ready)
  wc.on("did-navigate-in-page", (_event, _url, main) => {
    if (main) ready()
  })
  wc.on("page-title-updated", publish)
  view.setVisible(false)
  win.contentView.addChildView(view)
  return {
    control,
    navigate(url: string, expectedOrigin?: string) {
      const target = typeof url === "string" ? URL.parse(url) : null
      if (!allowed(target, daemonUrl)) throw new Error("Forbidden browser URL")
      if (
        expectedOrigin !== undefined &&
        control.check(expectedOrigin) !== target.origin
      )
        throw new Error("browser_cross_origin_blocked")
      return wc.loadURL(target.href)
    },
    back() {
      if (history.canGoBack()) history.goBack()
    },
    forward() {
      if (history.canGoForward()) history.goForward()
    },
    reload: () => wc.reload(),
    stop: () => wc.stop(),
    clearCookies: () => wc.session.clearStorageData({ storages: ["cookies"] }),
    cancelPickElement: pick.cancelRequest,
    pickElement: (options?: PickElementOptions) =>
      status !== "crashed" &&
      status !== "disposed" &&
      view.getVisible() &&
      allowed(URL.parse(wc.getURL()), daemonUrl)
        ? pick.start(navigationGeneration, options)
        : null,
    setBounds(bounds: Rectangle | null) {
      if (
        !bounds ||
        ![bounds.x, bounds.y, bounds.width, bounds.height].every(
          (n) => Number.isFinite(n) && Math.abs(n) <= 100_000,
        ) ||
        bounds.width <= 0 ||
        bounds.height <= 0
      ) {
        pick.cancel()
        view.setVisible(false)
        return
      }
      const zoom = win.webContents.getZoomFactor()
      view.setBounds({
        x: Math.round(bounds.x * zoom),
        y: Math.round(bounds.y * zoom),
        width: Math.max(1, Math.round(bounds.width * zoom)),
        height: Math.max(1, Math.round(bounds.height * zoom)),
      })
      view.setVisible(true)
    },
    dispose() {
      control.reset()
      status = "disposed"
      pick.cancel()
      if (!win.isDestroyed()) win.contentView.removeChildView(view)
      if (!wc.isDestroyed()) wc.close()
    },
  }
}

export function installBrowserService(win: BrowserWindow, origin: string) {
  const daemonUrl = URL.parse(origin)
  if (!daemonUrl) throw new Error("Invalid daemon origin")
  const views = new Map<string, ReturnType<typeof createView>>()
  function reset() {
    for (const view of views.values()) view.dispose()
    views.clear()
  }
  win.webContents.on("did-start-navigation", (event) => {
    if (event.isMainFrame && !event.isSameDocument) reset()
  })
  win.webContents.on("render-process-gone", reset)
  function authorized(event: IpcMainInvokeEvent | IpcMainEvent) {
    return (
      !win.isDestroyed() &&
      event.sender === win.webContents &&
      event.senderFrame !== null &&
      event.senderFrame === win.webContents.mainFrame &&
      URL.parse(event.senderFrame.url)?.origin === origin
    )
  }
  function getView(id: string) {
    const view = views.get(id)
    if (!view) throw new Error("Unknown browser view")
    return view
  }
  function cancelPickElement(
    event: IpcMainEvent,
    id: string,
    requestId: string,
  ) {
    if (authorized(event)) views.get(id)?.cancelPickElement(requestId)
  }
  ipcMain.on("heph:browser-pick-cancel", cancelPickElement)
  ipcMain.handle(
    "heph:browser-pick",
    (event, id: string, options?: PickElementOptions) => {
      if (!authorized(event)) throw new Error("Unexpected browser caller")
      return getView(id).pickElement(options)
    },
  )
  win.once("closed", () => {
    ipcMain.off("heph:browser-pick-cancel", cancelPickElement)
    ipcMain.removeHandler("heph:browser-pick")
    reset()
    ipcMain.removeHandler("heph:browser")
  })
  ipcMain.handle(
    "heph:browser",
    (event: IpcMainInvokeEvent, action: string, id: string, arg) => {
      if (!authorized(event)) throw new Error("Unexpected browser caller")
      switch (action) {
        case "mount": {
          const key = randomUUID()
          views.set(key, createView(win, daemonUrl, key, arg ?? {}))
          return key
        }
        case "requestProfileMigration":
          validateProfile(id)
          return { status: "unsupported" }
        case "clearProfile":
          return session
            .fromPartition(partitionFor(id))
            .clearStorageData({ storages: ["cookies"] })
      }
      const view = getView(id)
      switch (action) {
        case "navigate":
          return typeof arg === "string"
            ? view.navigate(arg)
            : view.navigate(arg.url, arg.expectedOrigin)
        case "snapshot":
          return view.control.snapshot(arg)
        case "consoleMessages":
          return view.control.consoleMessages(arg)
        case "screenshot":
          return view.control.screenshot(arg)
        case "click":
        case "type":
        case "pressKey":
          return view.control.action({ ...arg, kind: action })
        case "back":
          return view.back()
        case "forward":
          return view.forward()
        case "reload":
          return view.reload()
        case "clearCookies":
          return view.clearCookies()
        case "stop":
          return view.stop()
        case "setBounds":
          return view.setBounds(arg)
        case "dispose":
          views.delete(id)
          return view.dispose()
        default:
          throw new Error("Unknown browser command")
      }
    },
  )
}
