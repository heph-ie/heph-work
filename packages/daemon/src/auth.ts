import { createHash, timingSafeEqual } from "node:crypto"
import type { IncomingMessage } from "node:http"
import type { Duplex } from "node:stream"

function digest(value: string): Buffer {
  return createHash("sha256").update(value, "utf8").digest()
}

/** Constant-time string comparison, safe for uneven lengths. */
export function constantTimeEquals(a: string, b: string): boolean {
  return timingSafeEqual(digest(a), digest(b))
}

function bearerToken(req: IncomingMessage): string | null {
  const header = req.headers.authorization
  if (header?.startsWith("Bearer ")) {
    const token = header.slice(7).trim()
    return token.length > 0 ? token : null
  }
  return null
}

function queryToken(req: IncomingMessage): string | null {
  const url = new URL(req.url ?? "/", "http://localhost")
  return url.searchParams.get("token")
}

export const AUTH_COOKIE = "heph_token"

export function cookieToken(req: IncomingMessage): string | null {
  const header = req.headers.cookie
  if (header === undefined) {
    return null
  }
  for (const part of header.split(";")) {
    const eq = part.indexOf("=")
    if (eq < 0) {
      continue
    }
    if (part.slice(0, eq).trim() === AUTH_COOKIE) {
      const value = part.slice(eq + 1).trim()
      return value === "" ? null : value
    }
  }
  return null
}

/**
 * Accepted HTTP transports: `Authorization: Bearer`, `?token=`, or the
 * `heph_token` session cookie. The cookie makes plugin-served browser
 * pages usable: a plugin page navigated via `?token=` cannot add
 * credentials to its own subresource/API requests, so an authorized
 * request mints the HttpOnly cookie (same token, single-user local
 * daemon) and every later same-origin request carries it.
 */
export function extractToken(req: IncomingMessage): string | null {
  return bearerToken(req) ?? queryToken(req) ?? cookieToken(req)
}

/** The `Set-Cookie` value minted on an authorized request. */
export function authCookieValue(token: string): string {
  return `${AUTH_COOKIE}=${token}; Path=/; HttpOnly; SameSite=Lax; Max-Age=31536000`
}

export function isAuthorized(req: IncomingMessage, token: string): boolean {
  const presented = extractToken(req)
  return presented !== null && constantTimeEquals(presented, token)
}

export interface UpgradeAuthResult {
  ok: boolean
  /** Selected subprotocol to echo in the 101 response, if any. */
  subprotocol: string | null
}

/**
 * Verify a WS upgrade request. Accepted transports: `Authorization:
 * Bearer`, `?token=`, or `Sec-WebSocket-Protocol` entries matching the
 * token (the match is echoed in the 101 handshake).
 */
export function verifyUpgradeAuth(
  req: IncomingMessage,
  token: string,
): UpgradeAuthResult {
  if (isAuthorized(req, token)) {
    return { ok: true, subprotocol: null }
  }
  const protocols = req.headers["sec-websocket-protocol"]
  if (protocols !== undefined) {
    for (const entry of protocols.split(",")) {
      const candidate = entry.trim()
      if (candidate.length > 0 && constantTimeEquals(candidate, token)) {
        return { ok: true, subprotocol: candidate }
      }
    }
  }
  return { ok: false, subprotocol: null }
}

/** Reject an upgrade before any WebSocket handshake takes place. */
export function rejectUnauthorizedUpgrade(socket: Duplex): void {
  socket.write("HTTP/1.1 401 Unauthorized\r\nConnection: close\r\n\r\n")
  socket.destroy()
}
