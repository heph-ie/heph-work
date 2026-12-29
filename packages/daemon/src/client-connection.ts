import { readFile } from "node:fs/promises"
import { homedir } from "node:os"
import { join } from "node:path"
import {
  type DaemonEventEnvelope,
  DaemonEventEnvelopeSchema,
  RpcResponseSchema,
} from "@heph/protocol"
import { WebSocket } from "ws"

interface Connection {
  url: string
  token: string
}

function daemonUrl(value: string) {
  const url = URL.parse(value)
  if (
    !url ||
    !["http:", "https:"].includes(url.protocol) ||
    url.username ||
    url.password ||
    url.search ||
    url.hash
  ) {
    throw new Error(
      "Expected an HTTP(S) daemon URL without credentials, query or fragment",
    )
  }
  return url.href.replace(/\/+$/, "")
}

async function readUrl(home: string) {
  try {
    const { url } = JSON.parse(
      await readFile(join(home, "daemon.json"), "utf8"),
    )
    if (typeof url === "string" && url) return url
  } catch {
    // Never include the contents of malformed discovery files in diagnostics.
  }
  throw new Error("Daemon not found. Start Heph or set --url or HEPH_URL.")
}

export async function discoverConnection(
  options: Partial<Connection> & { home?: string } = {},
): Promise<Connection> {
  const home = options.home ?? process.env.HEPH_HOME ?? join(homedir(), ".heph")
  const url = options.url ?? process.env.HEPH_URL ?? (await readUrl(home))
  const token = (
    options.token ??
    process.env.HEPH_TOKEN ??
    (await readFile(join(home, "daemon.token"), "utf8").catch(() => ""))
  ).trim()
  if (!token)
    throw new Error("Missing daemon token. Set --token or HEPH_TOKEN.")
  return { url: daemonUrl(url), token }
}

export class DaemonClient {
  readonly url: string
  readonly #token: string
  #id = 0

  constructor(
    { url, token }: Connection,
    private readonly cancellation?: AbortSignal,
  ) {
    this.url = daemonUrl(url)
    if (!token || /\s/.test(token)) throw new Error("Invalid daemon token")
    this.#token = token
  }

  withCancellation(signal: AbortSignal) {
    return new DaemonClient({ url: this.url, token: this.#token }, signal)
  }

  redact(text: string) {
    return text.replaceAll(this.#token, "[redacted]")
  }

  async #request(path: string, body?: string, signal?: AbortSignal) {
    signal ??= AbortSignal.timeout(30_000)
    if (this.cancellation) signal = AbortSignal.any([this.cancellation, signal])
    const response = await fetch(this.url + path, {
      method: body === undefined ? "GET" : "POST",
      headers: {
        Authorization: `Bearer ${this.#token}`,
        "Content-Type": "application/json",
      },
      body,
      redirect: "error",
      signal,
    }).catch(() => {
      signal?.throwIfAborted()
      throw new Error(
        "Cannot reach daemon. Check that Heph is running and the URL is correct.",
      )
    })
    if (!response.ok) {
      await response.body?.cancel()
      if (response.status === 401) throw new Error("Daemon rejected the token")
      throw new Error(`Daemon request failed (HTTP ${response.status})`)
    }
    return response.json().catch(() => {
      signal?.throwIfAborted()
      throw new Error("Invalid JSON from daemon")
    })
  }

  health() {
    return this.#request("/healthz")
  }

  async rpc<T>(
    method: string,
    params: unknown = {},
    signal?: AbortSignal,
  ): Promise<T> {
    const id = ++this.#id
    const body = JSON.stringify({ id, method, params })
    const parsed = RpcResponseSchema.safeParse(
      await this.#request("/api/rpc", body, signal),
    )
    if (!parsed.success || parsed.data.id !== id)
      throw new Error("Invalid daemon RPC response")
    if (parsed.data.error)
      throw new Error(this.redact(parsed.data.error.message))
    return parsed.data.result as T
  }

  subscribeEvents(
    onEvent: (event: DaemonEventEnvelope) => void,
    onError?: (error: Error) => void,
    signal?: AbortSignal,
  ): Promise<() => void> {
    return new Promise((resolve, reject) => {
      signal?.throwIfAborted()
      const socket = new WebSocket(`${this.url.replace(/^http/, "ws")}/ws`, {
        headers: { Authorization: `Bearer ${this.#token}` },
        handshakeTimeout: 10_000,
      })
      let opened = false
      let closed = false
      function close() {
        closed = true
        signal?.removeEventListener("abort", fail)
        socket.terminate()
      }
      function fail() {
        if (closed) return
        close()
        const error =
          signal?.aborted && signal.reason instanceof Error
            ? signal.reason
            : new Error(
                opened
                  ? "Daemon event stream disconnected"
                  : "Cannot connect to daemon event stream. Check the URL and token.",
              )
        if (opened) onError?.(error)
        else reject(error)
      }
      signal?.addEventListener("abort", fail, { once: true })
      socket.once("open", () => {
        opened = true
        resolve(close)
      })
      socket.on("error", fail)
      socket.once("close", fail)
      socket.on("message", (data) => {
        if (closed) return
        let raw: unknown
        try {
          raw = JSON.parse(data.toString())
        } catch {
          return
        }
        // Settings and theme notifications also travel over this socket.
        const event = DaemonEventEnvelopeSchema.safeParse(raw)
        if (event.success) onEvent(event.data)
      })
    })
  }
}
