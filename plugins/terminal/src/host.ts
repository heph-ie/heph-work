import type { IncomingMessage } from "node:http"
import type { Duplex } from "node:stream"
import { defineHostPlugin, type HephHostContext } from "@heph/plugin-sdk/host"
import { type WebSocket, WebSocketServer } from "ws"
import { z } from "zod"
import { PtyHost } from "./pty-host.js"

const dimensions = z.object({
  cols: z.number().int().positive(),
  rows: z.number().int().positive(),
})

export default defineHostPlugin((ctx: HephHostContext) => {
  let disposed = false
  const ptys = new PtyHost()
  const wss = new WebSocketServer({ noServer: true })
  // Opens a daemon-owned Shell PTY (kept alive across UI reconnects,
  // with scrollback ring buffer) and returns its handle so the client
  // can attach to `/api/pty?ptyId=...` (BF-1).
  ctx.rpc.register({
    method: "pty.open",
    inputSchema: dimensions.extend({
      shell: z.string().optional(),
      threadId: z.string().min(1).optional(),
      cwd: z.string().min(1),
    }),
    handler: (params: unknown) => {
      if (disposed) throw new Error("Terminal plugin disposed")
      return ptys.openShellPty(params as Parameters<PtyHost["openShellPty"]>[0])
    },
  })
  ctx.rpc.register({
    method: "pty.list",
    inputSchema: z.object({}).optional(),
    handler: () => ptys.list(),
  })
  // Explicit client-driven teardown (e.g. the Inspector was closed):
  // kills the shell and frees the entry. Network drops do NOT call
  // this — daemon-owned PTYs survive UI reconnects by design.
  ctx.rpc.register({
    method: "pty.close",
    inputSchema: z.object({ ptyId: z.string().min(1) }),
    handler: (params: unknown) => {
      const { ptyId } = params as { ptyId: string }
      ptys.close(ptyId)
      return { ok: true }
    },
  })
  // Auxiliary Shell PTY channel. The daemon authenticates the upgrade
  // (Bearer token) before invoking this handler; `ptyId` selects the
  // PTY to attach to. Inbound text frames are JSON control frames
  // (`{"type":"resize",cols,rows}`) or raw stdin data.
  ctx.http.register({
    kind: "ws",
    path: "/api/pty",
    handler: (req, socket, head) => {
      const url = new URL(req.url ?? "/", "http://localhost")
      const ptyId = url.searchParams.get("ptyId") ?? ""
      wss.handleUpgrade(
        req as IncomingMessage,
        socket as Duplex,
        Buffer.from(head),
        (ws) => {
          servePtySocket(ws, ptyId)
        },
      )
    },
  })
  function servePtySocket(ws: WebSocket, ptyId: string): void {
    // Attach the error trap FIRST (NF-1): a socket that errors before or
    // during attach — including the unknown-pty path below — must never
    // let a late 'error' event crash the daemon.
    ws.on("error", () => {})
    let detach: (() => void) | undefined
    try {
      detach = ptys.attach(
        ptyId,
        (chunk) => {
          if (ws.readyState === ws.OPEN) ws.send(chunk)
        },
        () => ws.close(4404, "pty gone"),
      )
    } catch (error) {
      ws.close(4404, error instanceof Error ? error.message : "unknown pty")
      return
    }
    ws.on("message", (data) => {
      const raw = String(data)
      // JSON control frames carry terminal sizing; anything that does not
      // parse into `{ type: "resize" }` is treated as raw stdin.
      if (raw.charCodeAt(0) === 0x7b) {
        try {
          const control = JSON.parse(raw)
          if (control?.type === "resize") {
            const size = dimensions.safeParse(control)
            if (!size.success) return
            // NF-1: a resize on an exited/closed PTY must never escape
            // as an uncaught exception — close the socket cleanly.
            try {
              ptys.resize(ptyId, size.data.cols, size.data.rows)
            } catch {
              ws.close(4404, "pty gone")
              detach?.()
            }
            return
          }
        } catch {
          // Fall through to stdin write.
        }
      }
      // NF-1: `ws` emits 'message' synchronously and the daemon has no
      // uncaughtException handler — a write after shell exit or
      // `pty.close` would crash the whole daemon. Contain it.
      try {
        ptys.write(ptyId, raw)
      } catch {
        ws.close(4404, "pty gone")
        detach?.()
      }
    })
    ws.on("close", () => {
      detach?.()
    })
  }

  function dispose() {
    if (disposed) return
    disposed = true
    ptys.disposeAll()
    for (const client of wss.clients) client.terminate()
    wss.close()
  }

  return dispose
})
