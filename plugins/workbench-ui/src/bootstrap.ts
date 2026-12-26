/**
 * Daemon endpoint bootstrap + persistence (BF-6). Resolution order:
 *
 * 1. `globalThis.__HEPH_DAEMON__` — injected by the Electron preload;
 * 2. `?token=` URL parameter — read once, then stripped from the
 *    address bar via `history.replaceState`;
 * 3. previously persisted endpoint in `localStorage` — survives F5
 *    refresh after the URL was stripped (and daemon switches);
 * 4. `null` — the shell surfaces the DaemonSwitcher connect prompt.
 */
export interface DaemonBootstrap {
  url: string
  token: string
  label?: string
}

const STORAGE_KEY = "heph-work.daemon"

export function persistEndpoint(endpoint: DaemonBootstrap): void {
  if (typeof window === "undefined") {
    return
  }
  try {
    window.localStorage.setItem(STORAGE_KEY, JSON.stringify(endpoint))
  } catch {
    // Storage unavailable (private mode etc.): bootstrap still works
    // from the URL / preload for this session.
  }
}

export function loadStoredEndpoint(): DaemonBootstrap | null {
  if (typeof window === "undefined") {
    return null
  }
  try {
    const raw = window.localStorage.getItem(STORAGE_KEY)
    if (raw === null) {
      return null
    }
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
  } catch {
    // Corrupt entry: fall through to unconfigured.
  }
  return null
}

export function clearStoredEndpoint(): void {
  if (typeof window === "undefined") {
    return
  }
  try {
    window.localStorage.removeItem(STORAGE_KEY)
  } catch {
    // Ignore storage failures.
  }
}

function injectedBootstrap(): DaemonBootstrap | null {
  const injected = (globalThis as { __HEPH_DAEMON__?: DaemonBootstrap })
    .__HEPH_DAEMON__
  if (injected?.url && injected?.token) {
    return injected
  }
  return null
}

function urlBootstrap(): DaemonBootstrap | null {
  if (typeof window === "undefined") {
    return null
  }
  const url = new URL(window.location.href)
  const token = url.searchParams.get("token")
  if (!token) {
    return null
  }
  const daemon = url.searchParams.get("daemon") ?? url.origin
  // Strip the credential from the address bar immediately; the endpoint
  // is persisted so a refresh reconnects without it.
  url.searchParams.delete("token")
  window.history.replaceState(null, "", url.pathname + url.search)
  return { url: daemon, token }
}

/** Resolves the daemon endpoint; `null` means "show the connect prompt". */
export function resolveBootstrap(): DaemonBootstrap | null {
  const injected = injectedBootstrap()
  if (injected !== null) {
    return injected
  }
  const fromUrl = urlBootstrap()
  if (fromUrl !== null) {
    persistEndpoint(fromUrl)
    return fromUrl
  }
  return loadStoredEndpoint()
}
