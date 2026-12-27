/// <reference lib="dom" />
/**
 * Browser client runtime for DSH client plugin modules (BF-4).
 *
 * STRICTLY browser-safe: ZERO runtime imports of any kind — everything
 * the mounted modules need arrives through `apply(ctx, config)` (the
 * workbench client, its hydrated stores, nav/layout state), so the
 * compiled file has no bare ESM specifiers and can be served to
 * Chromium verbatim (Guardrail G1).
 *
 * Real DSH client modules register themselves through the global
 * `window.__ModuleLoader__` and expect a module context providing the
 * five service families under BOTH their long token names and short
 * aliases, in these exact shapes:
 *
 * - `ctx.sessions.list` — store `{ getSnapshot(): { ids, byId }, subscribe }`
 *   with rows `{ id, displayTitle, cwd, parentId, blank, running,
 *   retainedBy }`
 * - `ctx.sessions.retain / binding / fork / create`
 * - `ctx.workspaces.list` — store `{ getSnapshot(): { items,
 *   archivedSessionIds }, subscribe }` (`archiveSession` intentionally
 *   omitted; every consumer guards for it)
 * - `ctx.uiWorkspace.openSession`, `ctx.uiConversation.binding(id).target`,
 *   `ctx.layout.toggleSidebar`, `ctx.effect` (fiber-bound cleanup)
 *
 * The runtime is mounted as a plugin fiber on the client Cordis kernel,
 * so every provided service and effect unwinds with it.
 */

interface RuntimeRpcClient {
  call(method: string, params?: unknown): Promise<unknown>
}

interface RuntimeThreadRow {
  id: string
  channelId: string
  title?: string
}

interface RuntimeStores {
  workspace?: Listenable<
    readonly { id: string; name: string; rootPath: string }[]
  >
  channel?: Listenable<readonly { id: string; workspaceId: string }[]>
  thread: Listenable<readonly RuntimeThreadRow[]>
  turn: Listenable<readonly unknown[]>
}

interface RuntimeNav {
  route?: Listenable<{
    kind: string
    threadId?: string
    channelId?: string
  } | null>
  openThread(input: { channelId: string; threadId?: string }): void
  closeMainView(): void
}

interface RuntimeShellLayout {
  sidebarCollapsed?: Listenable<boolean>
  toggleSidebar(): void
}

export interface ClientRuntimePluginSpec {
  id: string
  /** Daemon-relative URL of the plugin's browser module script. */
  scriptUrl: string
  immediately?: boolean
}

export interface ClientRuntimeConfig {
  client: RuntimeRpcClient
  stores: RuntimeStores
  nav?: RuntimeNav
  shellLayout?: RuntimeShellLayout
  plugins: ClientRuntimePluginSpec[]
}

interface ModuleLoaderWindow {
  __ModuleLoader__?: {
    load(registration: { id: string; factory: () => unknown }): void
    take(id: string): (() => unknown) | undefined
  }
}

interface SessionRow {
  id: string
  displayTitle?: string
  cwd?: string | null
  parentId?: string | null
  blank?: boolean
  running?: boolean
  retainedBy?: Record<string, number>
}

interface SessionSnapshot {
  ids: string[]
  byId: Record<string, SessionRow>
}

interface DshSessionSnapshotRow {
  id: string
  title?: string
  header: { cwd?: string }
  inheritedEventCount: number
  parentId?: string
  blank: boolean
  running: boolean
}

interface Listenable<T> {
  getSnapshot(): T
  subscribe(listener: () => void): () => void
}

function createStore<T>(initial: T): Listenable<T> & { set(value: T): void } {
  let snapshot = initial
  const listeners = new Set<() => void>()
  return {
    getSnapshot: () => snapshot,
    subscribe(listener) {
      listeners.add(listener)
      return () => {
        listeners.delete(listener)
      }
    },
    set(value) {
      snapshot = value
      for (const listener of [...listeners]) listener()
    },
  }
}

function installModuleLoader(win: ModuleLoaderWindow): void {
  if (win.__ModuleLoader__ !== undefined) return
  const factories = new Map<string, () => unknown>()
  win.__ModuleLoader__ = {
    load(registration) {
      factories.set(registration.id, registration.factory)
    },
    take(id) {
      const factory = factories.get(id)
      factories.delete(id)
      return factory
    },
  }
}

function loadScript(src: string): Promise<void> {
  return new Promise((resolve, reject) => {
    const script = document.createElement("script")
    script.src = src
    script.onload = () => resolve()
    script.onerror = () =>
      reject(new Error(`client module failed to load: ${src}`))
    document.head.append(script)
  })
}

function restoreAttribute(element: Element, name: string) {
  const original = element.getAttribute(name)
  return () => {
    if (original === null) element.removeAttribute(name)
    else element.setAttribute(name, original)
  }
}

function mountChrome() {
  const root = document.documentElement
  const desktop = (window as { __HEPH_DESKTOP__?: { platform?: string } })
    .__HEPH_DESKTOP__
  const restorePlatform = restoreAttribute(root, "data-platform")
  const chrome = "--dsh-frame-chrome-top"
  const oldTop = root.style.getPropertyValue(chrome)
  const priority = root.style.getPropertyPriority(chrome)
  if (desktop?.platform === "darwin") {
    root.dataset.platform = "darwin"
    // Sidebar header is 46px tall below 8px of padding.
    root.style.setProperty(chrome, "54px")
  }
  const dark = "data-ds-dark-theme"
  const restoreDark = restoreAttribute(document.body, dark)
  const media = window.matchMedia?.("(prefers-color-scheme: dark)")
  const sync = () => {
    const theme = root.dataset.theme
    document.body.toggleAttribute(
      dark,
      theme === "dark" ||
        (!theme &&
          (root.classList.contains("dark") || media?.matches === true)),
    )
  }
  sync()
  const observer = new MutationObserver(sync)
  observer.observe(root, { attributeFilter: ["class", "data-theme"] })
  media?.addEventListener("change", sync)
  return () => {
    observer.disconnect()
    media?.removeEventListener("change", sync)
    restoreDark()
    if (desktop?.platform === "darwin") {
      restorePlatform()
      root.style.setProperty(chrome, oldTop, priority)
    }
  }
}

function createSidebarBridge(shell?: RuntimeShellLayout) {
  const root = document.documentElement
  const selector = 'button[data-testid="sidebar-toggle"]'
  let localCollapsed = false
  let restoreLabel: (() => void) | undefined
  let previous: Element | null = null
  const overlay = () =>
    document.querySelector(".dsh-synapse-overlay:not([hidden])")
  function visible(toggle: Element | null, map: Element) {
    if (!toggle || root.hasAttribute("data-fullscreen")) return false
    const rect = toggle.getBoundingClientRect()
    return (
      rect.width > 0 &&
      rect.height > 0 &&
      rect.bottom <= map.getBoundingClientRect().top + 1
    )
  }
  function sync() {
    const map = overlay()
    const toggle = map && document.querySelector(selector)
    if (toggle !== previous) {
      restoreLabel?.()
      previous = toggle
      restoreLabel = toggle ? restoreAttribute(toggle, "aria-label") : undefined
    }
    if (!map) {
      document
        .querySelector(".dsh-synapse-overlay")
        ?.removeAttribute("data-sidebar-collapsed")
      return
    }
    const collapsed = visible(toggle, map)
      ? (shell?.sidebarCollapsed?.getSnapshot() ?? false)
      : localCollapsed
    map.toggleAttribute("data-sidebar-collapsed", collapsed)
    // Synapse reads the label before the marker and only recognizes 侧边栏.
    // React replaces the button on collapse and keeps its localized title.
    if (toggle) {
      const chinese = /侧/.test(
        toggle.getAttribute("title") ?? toggle.getAttribute("aria-label") ?? "",
      )
      const label = chinese
        ? collapsed
          ? "展开侧边栏"
          : "收起侧边栏"
        : collapsed
          ? "Expand sidebar"
          : "Collapse sidebar"
      if (toggle.getAttribute("aria-label") !== label)
        toggle.setAttribute("aria-label", label)
    }
  }
  return {
    mount() {
      // React moves the toggle between Sidebar and SheetHeader. Avoid
      // reading geometry for unrelated chat updates.
      const observer = new MutationObserver((records) => {
        if (
          records.some(
            ({ type, target }) =>
              type === "attributes" &&
              (target === root ||
                target === previous ||
                (target instanceof Element &&
                  target.matches(".dsh-synapse-overlay"))),
          )
        ) {
          sync()
        } else if (
          previous?.isConnected === false ||
          (overlay() && document.querySelector(selector) !== previous)
        ) {
          sync()
        }
      })
      observer.observe(document.body, {
        subtree: true,
        childList: true,
        attributeFilter: ["hidden", "title", "aria-label"],
      })
      observer.observe(root, { attributeFilter: ["data-fullscreen"] })
      const unsubscribe = shell?.sidebarCollapsed?.subscribe(sync)
      window.addEventListener("resize", sync)
      sync()
      return () => {
        observer.disconnect()
        unsubscribe?.()
        window.removeEventListener("resize", sync)
        restoreLabel?.()
        document
          .querySelector(".dsh-synapse-overlay")
          ?.removeAttribute("data-sidebar-collapsed")
      }
    },
    toggleSidebar() {
      const map = overlay()
      if (map && !visible(document.querySelector(selector), map)) {
        localCollapsed = !localCollapsed
        sync()
        return
      }
      if (!shell) throw new Error("client runtime requires shellLayout (deps)")
      shell.toggleSidebar()
    },
  }
}

export const clientRuntimeComponent = {
  name: "@core/dsh-compat/client",
  async apply(
    ctx: {
      provide(name: string, value: unknown): void
      plugin(component: unknown, config?: unknown): unknown
      effect(setup: () => () => void, key?: string): void
    },
    config: ClientRuntimeConfig,
  ) {
    installModuleLoader(window as unknown as ModuleLoaderWindow)

    ctx.effect(mountChrome, "dsh-compat.chrome")
    const sidebar = createSidebarBridge(config.shellLayout)
    ctx.effect(sidebar.mount, "dsh-compat.sidebar")
    const sessions = createStore<SessionSnapshot>({ ids: [], byId: {} })
    const retainedBy = new Map<string, Record<string, number>>()
    const workspaces = createStore<{
      items: unknown[]
      archivedSessionIds: unknown[]
    }>({ items: [], archivedSessionIds: [] })

    const { thread, channel, workspace } = config.stores
    const route = config.nav?.route
    let fallbackId: string | undefined
    function activeThreadId() {
      if (!route) return fallbackId
      const current = route.getSnapshot()
      if (current?.threadId) return current.threadId
      if (current?.kind === "channel" || current?.kind === "dm") {
        return thread
          .getSnapshot()
          .find((row) => row.channelId === current.channelId)?.id
      }
    }

    function projectSessions(snapshot = sessions.getSnapshot()) {
      const active = activeThreadId()
      const byId: SessionSnapshot["byId"] = {}
      for (const id of snapshot.ids) {
        const sources = { ...retainedBy.get(id) }
        delete sources.mainView
        if (id === active) sources.mainView = 1
        byId[id] = { ...snapshot.byId[id], retainedBy: sources }
      }
      sessions.set({ ids: snapshot.ids, byId })
    }
    function projectWorkspaces() {
      if (!workspace || !channel) return
      const items = workspace.getSnapshot().map((row) => ({
        workspaceId: row.id,
        title: row.name,
        path: row.rootPath,
        sessionIds: [] as string[],
      }))
      const groups = new Map(
        items.map((item) => [item.workspaceId, item.sessionIds]),
      )
      const channels = new Map(
        channel
          .getSnapshot()
          .map((row) => [row.id, groups.get(row.workspaceId)]),
      )
      for (const row of thread.getSnapshot())
        channels.get(row.channelId)?.push(row.id)
      workspaces.set({ items, archivedSessionIds: [] })
    }

    async function refresh(): Promise<void> {
      try {
        const rows = (await config.client.call("dsh.sessions.list")) as
          | DshSessionSnapshotRow[]
          | undefined
        if (!Array.isArray(rows)) return
        const snapshot: SessionSnapshot = { ids: [], byId: {} }
        for (const row of rows) {
          snapshot.ids.push(row.id)
          snapshot.byId[row.id] = {
            id: row.id,
            ...(row.title !== undefined ? { displayTitle: row.title } : {}),
            ...(row.header.cwd !== undefined ? { cwd: row.header.cwd } : null),
            ...(row.parentId !== undefined
              ? { parentId: row.parentId }
              : { parentId: null }),
            blank: row.blank === true,
            running: row.running === true,
          }
        }
        projectSessions(snapshot)
      } catch {
        // Daemon unreachable or compat shim absent: keep last snapshot.
      }
    }

    // Re-project whenever the workbench stores move (turn/message deltas
    // arrive on the shared event stream) and once up front.
    let scheduled = false
    const scheduleRefresh = (): void => {
      if (scheduled) return
      scheduled = true
      queueMicrotask(() => {
        scheduled = false
        void refresh()
      })
    }
    const unsubscribers = [
      thread.subscribe(() => {
        projectSessions()
        projectWorkspaces()
        scheduleRefresh()
      }),
      route?.subscribe(() => projectSessions()),
      workspace?.subscribe(projectWorkspaces),
      channel?.subscribe(projectWorkspaces),
      config.stores.turn.subscribe(scheduleRefresh),
    ]
    ctx.effect(
      () => () => {
        for (const unsubscribe of unsubscribers) unsubscribe?.()
      },
      "dsh-compat.client.stores",
    )
    projectWorkspaces()
    await refresh()

    function requireThread(id: string): { channelId: string } | undefined {
      const thread = config.stores.thread
        .getSnapshot()
        .find((candidate) => candidate.id === id)
      return thread === undefined ? undefined : { channelId: thread.channelId }
    }

    function requireNav(): RuntimeNav {
      if (config.nav === undefined) {
        throw new Error("client runtime requires nav (deps.nav)")
      }
      return config.nav
    }

    const sessionService = {
      list: sessions,
      retain(id: string, options?: { source?: string }): { release(): void } {
        const source = options?.source ?? "unknown"
        const entry = retainedBy.get(id) ?? {}
        entry[source] = (entry[source] ?? 0) + 1
        retainedBy.set(id, entry)
        scheduleRefresh()
        return {
          release() {
            const current = retainedBy.get(id)
            if (current === undefined || current[source] === undefined) return
            current[source] -= 1
            if (current[source] <= 0) delete current[source]
            scheduleRefresh()
          },
        }
      },
      binding(id: string): { id: string } | undefined {
        return sessions.getSnapshot().byId[id] !== undefined
          ? { id }
          : undefined
      },
      async fork(input: {
        sessionId: string
        atSeq: number
        increaseTitle?: boolean
      }): Promise<{ id: string }> {
        const result = (await config.client.call("dsh.sessions.fork", input)) as
          | { id: string }
          | undefined
        await refresh()
        return { id: String(result?.id ?? "") }
      },
      async create(input: {
        cwd?: string
        workspaceId?: string
      }): Promise<{ id: string }> {
        const result = (await config.client.call(
          "dsh.sessions.create",
          input ?? {},
        )) as { id: string } | undefined
        await refresh()
        return { id: String(result?.id ?? "") }
      },
    }

    const workspaceService = {
      list: workspaces,
    }

    const uiWorkspace = {
      openSession(sessionId: string): void {
        const resolved = requireThread(sessionId)
        if (resolved === undefined) {
          throw new Error(`openSession: unknown session "${sessionId}"`)
        }
        requireNav().openThread({
          channelId: resolved.channelId,
          threadId: sessionId,
        })
        if (!route) {
          fallbackId = sessionId
          projectSessions()
        }
      },
    }

    const uiConversation = {
      binding(id: string): { target(view: string): void } {
        if (requireThread(id) === undefined) {
          throw new Error(`binding: unknown session "${id}"`)
        }
        return {
          target(view: string): void {
            if (view === "chat") {
              requireNav().closeMainView()
            }
          },
        }
      },
    }

    const layout = { toggleSidebar: sidebar.toggleSidebar }

    const provided: Array<[string, unknown]> = [
      ["@deepseek-ai/dsh-api-session-controller", sessionService],
      ["sessions", sessionService],
      ["@deepseek-ai/dsh-api-workspace-controller", workspaceService],
      ["workspaces", workspaceService],
      ["@deepseek-ai/dsh-client-ui-workspace", uiWorkspace],
      ["uiWorkspace", uiWorkspace],
      ["@deepseek-ai/dsh-client-ui-conversation", uiConversation],
      ["uiConversation", uiConversation],
      ["@deepseek-ai/dsh-client-ui-layout", layout],
      ["layout", layout],
    ]
    for (const [name, service] of provided) {
      ctx.provide(name, service)
    }

    for (const spec of config.plugins ?? []) {
      await loadScript(spec.scriptUrl)
      const factory = (
        window as unknown as ModuleLoaderWindow
      ).__ModuleLoader__?.take(spec.id)
      if (factory === undefined) {
        throw new Error(`client module "${spec.id}" never registered`)
      }
      const exports = (factory() ?? {}) as {
        inject?: string[]
        apply?: unknown
      }
      if (typeof exports.apply !== "function") {
        throw new Error(`client module "${spec.id}" exposes no apply()`)
      }
      // Invoke the module's apply DIRECTLY with a hand-built module
      // context instead of relying on cordis `inject` resolution: a
      // plugin fiber created inside an async parent apply can sit
      // PENDING on its injections forever, silently never mounting.
      // The hand-built context carries exactly the five service
      // families (short aliases) plus a fiber-bound `ctx.effect`.
      const moduleCtx = {
        effect: (setup: () => unknown, name?: string) =>
          ctx.effect(() => setup() as () => void, name ?? `client:${spec.id}`),
        sessions: sessionService,
        workspaces: workspaceService,
        uiWorkspace,
        uiConversation,
        layout,
      }
      ;(exports.apply as (moduleCtx: unknown) => unknown)(moduleCtx)
    }
  },
}

export default clientRuntimeComponent
