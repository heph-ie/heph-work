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
  thread: {
    getSnapshot(): readonly RuntimeThreadRow[]
    subscribe(listener: () => void): () => void
  }
  turn: {
    getSnapshot(): readonly unknown[]
    subscribe(listener: () => void): () => void
  }
}

interface RuntimeNav {
  openThread(input: { channelId: string; threadId?: string }): void
  closeMainView(): void
}

interface RuntimeShellLayout {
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

export const clientRuntimeComponent = {
  name: "@core/dsh-compat/client",
  async apply(
    ctx: {
      provide(name: string, value: unknown): void
      plugin(component: unknown, config?: unknown): unknown
      effect(setup: () => () => void, key?: string): void
    },
    rawConfig: unknown,
  ) {
    // Cordis hands the plugin's argument LIST to apply as the config
    // parameter (`apply(ctx, args)`), so unwrap the single config object
    // when it arrives wrapped in an array.
    const unwrapped = (
      Array.isArray(rawConfig) ? (rawConfig[0] as unknown) : rawConfig
    ) as ClientRuntimeConfig
    const config: ClientRuntimeConfig = unwrapped ?? {}
    installModuleLoader(window as unknown as ModuleLoaderWindow)

    const sessions = createStore<SessionSnapshot>({ ids: [], byId: {} })
    const retainedBy = new Map<string, Record<string, number>>()
    const workspaces = createStore<{
      items: unknown[]
      archivedSessionIds: unknown[]
    }>({ items: [], archivedSessionIds: [] })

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
            retainedBy: retainedBy.get(row.id) ?? {},
          }
        }
        sessions.set(snapshot)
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
      config.stores.thread.subscribe(scheduleRefresh),
      config.stores.turn.subscribe(scheduleRefresh),
    ]
    ctx.effect(
      () => () => {
        for (const unsubscribe of unsubscribers) unsubscribe()
      },
      "dsh-compat.client.stores",
    )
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
        const entry = retainedBy.get(sessionId) ?? {}
        entry.mainView = (entry.mainView ?? 0) + 1
        retainedBy.set(sessionId, entry)
        scheduleRefresh()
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

    const layout = {
      toggleSidebar(): void {
        if (config.shellLayout === undefined) {
          throw new Error("client runtime requires shellLayout (deps)")
        }
        config.shellLayout.toggleSidebar()
      },
    }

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
