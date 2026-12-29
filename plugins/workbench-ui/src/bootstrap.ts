import { TypedStorage } from "./lib/async-resource.js"
/**
 * Daemon endpoint bootstrap + persistence (BF-6). Resolution order:
 *
 * 1. `globalThis.__HEPH_DAEMON__` — injected by the Electron preload;
 * 2. `?token=` URL parameter — read once, then stripped from the
 *    address bar via `history.replaceState`;
 * 3. previously persisted endpoint in `localStorage` — survives F5
 *    refresh after the URL was stripped (and daemon switches);
 * 4. `null` — the shell surfaces the System connect prompt.
 */
export interface DaemonBootstrap {
  url: string
  token: string
  label?: string
}

const STORAGE_KEY = "heph-work.daemon"

export function persistEndpoint(endpoint: DaemonBootstrap): void {
  TypedStorage.set(STORAGE_KEY, JSON.stringify(endpoint))
}
export function loadStoredEndpoint(): DaemonBootstrap | null {
  return TypedStorage.get(
    STORAGE_KEY,
    (raw) => {
      const parsed = JSON.parse(raw) as Partial<DaemonBootstrap>
      if (
        typeof parsed.url === "string" &&
        parsed.url.length > 0 &&
        typeof parsed.token === "string"
      ) {
        return {
          url: parsed.url,
          token: parsed.token,
          label:
            typeof parsed.label === "string" && parsed.label.length > 0
              ? parsed.label
              : undefined,
        }
      }
      return null
    },
    null,
  )
}
export function clearStoredEndpoint() {
  TypedStorage.remove(STORAGE_KEY)
}
function injectedBootstrap(): DaemonBootstrap | null {
  const injected = (globalThis as { __HEPH_DAEMON__?: DaemonBootstrap })
    .__HEPH_DAEMON__
  if (injected?.url && injected?.token) {
    return injected
  }
  return null
}

function consumeUrlBootstrap(): DaemonBootstrap | null {
  if (typeof window === "undefined") {
    return null
  }
  const url = new URL(window.location.href)
  const token = url.searchParams.get("token")
  if (token === null) {
    return null
  }
  url.searchParams.delete("token")
  window.history.replaceState(window.history.state, "", url.href)
  return token
    ? { url: url.searchParams.get("daemon") ?? url.origin, token }
    : null
}

/** Resolves the daemon endpoint; `null` means "show the connect prompt". */
export function resolveBootstrap(): DaemonBootstrap | null {
  // Always consume the URL, even when the preload supplied credentials.
  const fromUrl = consumeUrlBootstrap()
  const endpoint = injectedBootstrap() ?? fromUrl
  if (!endpoint) return loadStoredEndpoint()
  persistEndpoint(endpoint)
  return endpoint
}
