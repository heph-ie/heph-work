import type { IncomingMessage } from "node:http"
import type { HttpRouteResponse } from "@heph/kernel"
import { type Context, Service } from "cordis"

/**
 * DSH `ctx.webServer` shim over the kernel `ctx.http` route registry.
 *
 * DSH plugins register raw Node `(req, res)` handlers with
 * `{ kind: "exact" | "prefix", path, handler }` — `kind` is route-match
 * semantics, not an HTTP verb. The shim maps them onto the generic
 * registry (`match` + wildcard `method: "*"`) and wraps each handler so
 * its `writeHead`/`setHeader`/`write`/`end` calls are captured into a
 * single buffered `HttpRouteResponse`, which is what the daemon's
 * dispatcher writes. Bearer auth is inherited from the daemon gate —
 * nothing here bypasses it.
 *
 * Buffered-only limitations (documented, accepted for v1): no
 * streaming/SSE/chunked encoding, no 1xx, and the whole response body
 * lives in memory. Request bodies are read by the DSH handler itself;
 * the daemon's `readBody` limits do not apply to plugin routes, so size
 * policing is the plugin's job.
 */

/** Guard so a DSH plugin can never shadow core daemon endpoints. */
export class DshReservedPathError extends Error {
  constructor(path: string) {
    super(`path "${path}" is in a reserved core namespace (/, /api)`)
    this.name = "DshReservedPathError"
  }
}

export function isReservedDshPath(path: string): boolean {
  // Normalize away duplicate slashes and casing so `//api/evil` and
  // `/API` cannot slip past the core-namespace guard.
  const normalized = path.replace(/\/+/g, "/").toLowerCase()
  return (
    normalized === "/" ||
    normalized === "/api" ||
    normalized.startsWith("/api/")
  )
}

/** Minimal write-side surface DSH handlers use on a Node `ServerResponse`. */
export interface DshServerResponse {
  statusCode: number
  writeHead(status: number, headers?: Record<string, string>): this
  setHeader(name: string, value: string): this
  getHeader(name: string): string | undefined
  write(chunk: string | Uint8Array): this
  end(chunk?: string | Uint8Array): this
}

export type DshWebRequestHandler = (
  req: IncomingMessage,
  res: DshServerResponse,
) => unknown

export interface DshWebServerRegistration {
  kind: "exact" | "prefix"
  path: string
  handler: DshWebRequestHandler
}

/** The `ctx.webServer` service surface DSH host plugins inject. */
export interface DshWebServer {
  register(registration: DshWebServerRegistration): void
}

function toBuffer(chunk: string | Uint8Array): Uint8Array {
  return typeof chunk === "string" ? Buffer.from(chunk, "utf8") : chunk
}

interface ResponseCapture {
  res: DshServerResponse
  /** Resolves on `end()`; `settle()` finalizes without `end()` as fallback. */
  settled: Promise<HttpRouteResponse>
  settle(): void
}

function createResponseCapture(): ResponseCapture {
  const state = {
    statusCode: 200,
    headers: new Map<string, string>(),
    chunks: [] as Uint8Array[],
  }
  let ended = false
  let finish!: (response: HttpRouteResponse) => void
  const settled = new Promise<HttpRouteResponse>((resolve) => {
    finish = resolve
  })
  const snapshot = (): HttpRouteResponse => {
    const body =
      state.chunks.length > 0 ? Buffer.concat(state.chunks) : undefined
    return {
      status: state.statusCode,
      headers: Object.fromEntries(state.headers),
      ...(body !== undefined ? { body } : {}),
    }
  }
  const settle = () => {
    if (!ended) {
      ended = true
      finish(snapshot())
    }
  }
  const res: DshServerResponse = {
    get statusCode() {
      return state.statusCode
    },
    set statusCode(value) {
      state.statusCode = value
    },
    writeHead(status, headers) {
      state.statusCode = status
      if (headers !== undefined) {
        for (const [name, value] of Object.entries(headers)) {
          state.headers.set(name.toLowerCase(), value)
        }
      }
      return this
    },
    setHeader(name, value) {
      state.headers.set(name.toLowerCase(), value)
      return this
    },
    getHeader(name) {
      return state.headers.get(name.toLowerCase())
    },
    write(chunk) {
      state.chunks.push(toBuffer(chunk))
      return this
    },
    end(chunk) {
      if (chunk !== undefined) {
        state.chunks.push(toBuffer(chunk))
      }
      settle()
      return this
    },
  }
  return { res, settled, settle }
}

/**
 * Wrap a raw DSH `(req, res)` handler into the kernel's buffered
 * `(req) => HttpRouteResponse` contract. Handler exceptions propagate to
 * the daemon dispatcher (structured 500). A handler that returns without
 * calling `end()` — synchronous or promise-returning — is finalized when
 * its return settles so the response can never hang forever; a
 * synchronous handler deferring `end()` via a captured `res` would be
 * finalized too early and is not a supported shape (all golden-plugin
 * handlers write and end synchronously or await before ending).
 */
export function adaptDshHandler(
  handler: DshWebRequestHandler,
): (req: IncomingMessage) => Promise<HttpRouteResponse> {
  return async (req) => {
    const capture = createResponseCapture()
    await handler(req, capture.res)
    capture.settle()
    return await capture.settled
  }
}

/**
 * Build the `webServer` service. Every registration lands in the kernel
 * route registry through a reversible `ctx.effect`, so disposing the
 * owning fiber removes the routes.
 */
export function createDshWebServerShim(ctx: Context): DshWebServer {
  return new WebServer(ctx)
}

class WebServer extends Service implements DshWebServer {
  constructor(ctx: Context) {
    super(ctx, "webServer")
  }
  register(registration: DshWebServerRegistration): void {
    if (isReservedDshPath(registration.path)) {
      throw new DshReservedPathError(registration.path)
    }
    this.ctx.http.register({
      match: registration.kind === "prefix" ? "prefix" : "exact",
      method: "*",
      path: registration.path,
      handler: adaptDshHandler(registration.handler),
    })
  }
}
