import type { Scope } from "../../client/module-loader.js"
import type { Listenable } from "../../client/types.js"
import { unsupported } from "../unsupported.js"

export interface DaemonStatus {
  state: string
  endpoint: { url: string } | null
}

export function createConnection(
  scope: Scope,
  daemon?: Listenable<DaemonStatus>,
  resourceUrl?: (path: string) => string,
) {
  const controller = new AbortController()
  const listeners = new Set<() => void>()
  const endpoint = () => {
    const url =
      resourceUrl?.("/") ??
      daemon?.getSnapshot().endpoint?.url ??
      globalThis.location?.origin
    if (!url || url === "null") return
    const target = new URL(url, globalThis.location?.href)
    if (/^https?:$/.test(target.protocol)) return target
  }
  const baseUrl = endpoint()?.origin
  let sequence = 0
  let generation: { readonly id: number } | undefined
  function update() {
    const online =
      !scope.disposed &&
      baseUrl &&
      (daemon
        ? daemon.getSnapshot().state === "online" &&
          endpoint()?.origin === baseUrl
        : true)
    if (Boolean(online) === Boolean(generation)) return
    generation = online ? Object.freeze({ id: ++sequence }) : undefined
    for (const notify of [...listeners]) {
      try {
        notify()
      } catch (error) {
        console.error("DSH connection listener failed", error)
      }
    }
  }
  update()
  if (daemon) scope.track(daemon.subscribe(update))
  scope.track(() => {
    controller.abort()
    generation = undefined
    listeners.clear()
  })
  function subscribe(listener: () => void) {
    const notify = () => listener()
    listeners.add(notify)
    return scope.track(() => listeners.delete(notify))
  }
  return {
    baseUrl,
    state: {
      getSnapshot: () => (generation ? "connected" : "disconnected"),
      subscribe,
    },
    generation: { getSnapshot: () => generation, subscribe },
    async fetch(input: string | URL, init: RequestInit = {}) {
      if (scope.disposed) unsupported("connection.fetch: disposed")
      const auth = endpoint()
      if (!auth || auth.origin !== baseUrl)
        unsupported("connection.fetch: inactive endpoint")
      const url = new URL(String(input), auth.origin)
      if (
        url.origin !== auth.origin ||
        url.protocol !== auth.protocol ||
        url.username ||
        url.password
      )
        unsupported("connection.fetch: external origin")
      // The daemon RPC endpoint must only be reached by typed adapters.
      if (
        /^\/(?:api\/(?:rpc|gateway|typert)|rpc|gateway|typert)(?:\/|$)/i.test(
          decodeURIComponent(url.pathname),
        )
      )
        unsupported("connection.fetch: private transport")
      const headers = new Headers(init.headers)
      headers.delete("authorization")
      const token = auth.searchParams.get("token")
      if (token) headers.set("Authorization", `Bearer ${token}`)
      return globalThis.fetch(url.href, {
        ...init,
        headers,
        redirect: "error",
        referrerPolicy: "no-referrer",
        signal: init.signal
          ? AbortSignal.any([controller.signal, init.signal])
          : controller.signal,
      })
    },
    rpc: {
      call: () => unsupported("connection.rpc.call"),
      open: () => unsupported("connection.rpc.open"),
      openStream: () => unsupported("connection.rpc.openStream"),
    },
    openStream: () => unsupported("connection.openStream"),
    openWebSocket: () => unsupported("connection.openWebSocket"),
    start: () => unsupported("connection.start"),
    reconnect: () => unsupported("connection.reconnect"),
    registerGenerationSource: () =>
      unsupported("connection.registerGenerationSource"),
  }
}
