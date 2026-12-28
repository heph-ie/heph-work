import { once } from "node:events"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { startDaemon } from "@heph/daemon"
import { expect, it, vi } from "vitest"
import { WebSocket } from "ws"
import type { PtyHandle } from "./pty-host.js"

it("disposing plugin fibers kills the live shell and closes its socket", async ({
  onTestFinished,
}) => {
  const homeDir = mkdtempSync(join(tmpdir(), "terminal-dispose-"))
  onTestFinished(() => rmSync(homeDir, { recursive: true, force: true }))
  const daemon = await startDaemon({
    homeDir,
    dbPath: ":memory:",
    profile: "web",
  })
  onTestFinished(() => daemon.stop())
  const { pid, ptyId } = (await daemon.ctx.rpc.dispatch("pty.open", {
    shell: "/bin/sh",
    cwd: homeDir,
    cols: 80,
    rows: 24,
  })) as PtyHandle
  const socket = new WebSocket(
    `ws://127.0.0.1:${daemon.port}/api/pty?ptyId=${ptyId}`,
    ["bearer", daemon.token],
  )
  await once(socket, "open")
  expect(process.kill(pid, 0)).toBe(true)
  // Keep the HTTP server running so daemon shutdown cannot mask a leaked socket.
  await daemon.ctx.dispose()
  await vi.waitFor(() => {
    expect(socket.readyState).toBe(WebSocket.CLOSED)
    expect(() => process.kill(pid, 0)).toThrow(/ESRCH/)
  })
})
