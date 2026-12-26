import { mkdtempSync, rmSync, writeFileSync } from "node:fs"
import http from "node:http"
import os from "node:os"
import path from "node:path"
import { type DaemonHandle, startDaemon } from "@heph/daemon"
import { afterEach, describe, expect, it } from "vitest"
import { WebSocket } from "ws"
import { AcpRuntimePlugin } from "./index.js"

const tmpDirs: string[] = []
const handles: DaemonHandle[] = []

function tmpDir(prefix: string): string {
  const dir = mkdtempSync(path.join(os.tmpdir(), prefix))
  tmpDirs.push(dir)
  return dir
}

async function startPtyDaemon(): Promise<DaemonHandle> {
  const profilesDir = tmpDir("heph-pty-profiles-")
  writeFileSync(
    path.join(profilesDir, "headless.cordis.patch.yml"),
    "plugins: {}\n",
    "utf8",
  )
  const extra = path.join(tmpDir("heph-pty-extra-"), "plugins.yml")
  writeFileSync(
    extra,
    ["plugins:", '  "@core/acp-runtime":', "    enabled: true"].join("\n"),
    "utf8",
  )
  const daemon = await startDaemon({
    host: "127.0.0.1",
    port: 0,
    token: "secret-tok",
    dbPath: ":memory:",
    profile: "headless",
    homeDir: tmpDir("heph-pty-home-"),
    profilesDir,
    extraPatches: [extra],
    resolvePlugin: (id) =>
      id === "@core/acp-runtime" ? AcpRuntimePlugin : undefined,
  })
  handles.push(daemon)
  return daemon
}

async function rpc(
  daemon: DaemonHandle,
  method: string,
  params: unknown,
): Promise<unknown> {
  const response = await fetch(`${daemon.url}/api/rpc`, {
    method: "POST",
    headers: {
      authorization: "Bearer secret-tok",
      "content-type": "application/json",
    },
    body: JSON.stringify({ id: "1", method, params }),
  })
  expect(response.status).toBe(200)
  const payload = (await response.json()) as {
    result?: unknown
    error?: { message: string }
  }
  expect(payload.error).toBeUndefined()
  return payload.result
}

function rawUpgrade(
  url: string,
  headers: Record<string, string> = {},
): Promise<{
  status?: number
  headers: Record<string, string | string[] | undefined>
}> {
  return new Promise((resolve, reject) => {
    const target = new URL(url)
    const req = http.request({
      hostname: target.hostname,
      port: target.port,
      path: `${target.pathname}${target.search}`,
      headers: {
        connection: "Upgrade",
        upgrade: "websocket",
        "sec-websocket-key": "dGhlIHNhbXBsZSBub25jZQ==",
        "sec-websocket-version": "13",
        ...headers,
      },
    })
    req.on("upgrade", (res) => {
      resolve({ status: res.statusCode, headers: res.headers })
      req.destroy()
    })
    req.on("response", (res) => {
      resolve({ status: res.statusCode, headers: res.headers })
      req.destroy()
    })
    req.on("error", reject)
    req.end()
  })
}

afterEach(async () => {
  for (const handle of handles.splice(0)) {
    await handle.stop()
  }
  for (const dir of tmpDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true })
  }
})

describe("authenticated auxiliary PTY channel (BF-2)", () => {
  it("opens a PTY via RPC and upgrades an authenticated WS to it", async () => {
    const daemon = await startPtyDaemon()
    const handle = (await rpc(daemon, "pty.open", {
      cwd: tmpDir("heph-pty-cwd-"),
      cols: 80,
      rows: 24,
    })) as { ptyId: string }
    expect(handle.ptyId).toMatch(/^pty_/)

    // Unauthenticated upgrade to the PTY route must fail 401.
    const unauth = await rawUpgrade(
      `${daemon.url}/api/pty?ptyId=${handle.ptyId}`,
    )
    expect(unauth.status).toBe(401)

    // The ["bearer", token] subprotocol — exactly what
    // DaemonRpcClient.openPtySocket sends — must attach.
    const authed = await rawUpgrade(
      `${daemon.url}/api/pty?ptyId=${handle.ptyId}`,
      { "sec-websocket-protocol": "bearer, secret-tok" },
    )
    expect(authed.status).toBe(101)
    // Plugin WS routes run their own noServer WSS (the daemon-level
    // token check already passed), which echoes the FIRST protocol.
    expect(authed.headers["sec-websocket-protocol"]).toBe("bearer")
  })

  it("rejects upgrades for unknown pty handles and frees PTYs on pty.close", async () => {
    const daemon = await startPtyDaemon()
    const unknown = await rawUpgrade(
      `${daemon.url}/api/pty?ptyId=pty_missing`,
      { "sec-websocket-protocol": "bearer, secret-tok" },
    )
    expect(unknown.status).toBe(101)
    // The upgrade succeeds (WS auth passed); the plugin closes the
    // socket with 4404 immediately after failing to find the PTY.
    const probe = new WebSocket(
      `${daemon.url.replace(/^http/, "ws")}/api/pty?ptyId=pty_missing`,
      ["bearer", "secret-tok"],
    )
    const closeCode: number = await new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error("no close")), 5000)
      probe.on("close", (code) => {
        clearTimeout(timer)
        resolve(code)
      })
      probe.on("error", (error) => {
        clearTimeout(timer)
        reject(error)
      })
    })
    expect(closeCode).toBe(4404)

    const handle = (await rpc(daemon, "pty.open", {
      cwd: tmpDir("heph-pty-cwd-"),
      cols: 80,
      rows: 24,
    })) as { ptyId: string }
    const closed = (await rpc(daemon, "pty.close", {
      ptyId: handle.ptyId,
    })) as { ok: boolean }
    expect(closed.ok).toBe(true)
    // A re-attach after an explicit close fails 4404 too.
    const reattach = new WebSocket(
      `${daemon.url.replace(/^http/, "ws")}/api/pty?ptyId=${handle.ptyId}`,
      ["bearer", "secret-tok"],
    )
    const reattachCode: number = await new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error("no close")), 5000)
      reattach.on("close", (code) => {
        clearTimeout(timer)
        resolve(code)
      })
      reattach.on("error", (error) => {
        clearTimeout(timer)
        reject(error)
      })
    })
    expect(reattachCode).toBe(4404)
  })
})

describe("NF-1: frames after exit/close never crash the daemon", () => {
  async function probeHealth(daemon: DaemonHandle): Promise<boolean> {
    try {
      const response = await fetch(`${daemon.url}/api/rpc`, {
        method: "POST",
        headers: {
          authorization: "Bearer secret-tok",
          "content-type": "application/json",
        },
        body: JSON.stringify({ id: "h", method: "daemon.health", params: {} }),
      })
      if (response.status !== 200) {
        return false
      }
      const payload = (await response.json()) as {
        result?: { status?: string }
      }
      return payload.result?.status === "ok"
    } catch {
      return false
    }
  }

  function openPtySocket(daemon: DaemonHandle, ptyId: string): WebSocket {
    return new WebSocket(
      `${daemon.url.replace(/^http/, "ws")}/api/pty?ptyId=${encodeURIComponent(ptyId)}`,
      ["bearer", "secret-tok"],
    )
  }

  it("stdin and resize frames after the shell exits or pty.close are contained", {
    timeout: 30_000,
  }, async () => {
    const daemon = await startPtyDaemon()

    // --- Path 1: the shell exits through the PTY itself. ---
    const exited = (await rpc(daemon, "pty.open", {
      cwd: tmpDir("heph-pty-cwd-"),
      cols: 80,
      rows: 24,
    })) as { ptyId: string }
    const shell = openPtySocket(daemon, exited.ptyId)
    await new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error("no open")), 5000)
      shell.on("open", () => {
        clearTimeout(timer)
        resolve(null)
      })
      shell.on("error", reject)
    })
    // Drive the shell to exit through its own stdin.
    shell.send("exit\r\n")
    await new Promise((resolve) => setTimeout(resolve, 800))
    expect(await probeHealth(daemon)).toBe(true)

    // Late stdin + resize on the exited PTY: must be contained (the
    // handler closes the socket 4404) — never an uncaught throw.
    shell.send("late keystrokes\r\n")
    shell.send(JSON.stringify({ type: "resize", cols: 120, rows: 40 }))
    await new Promise((resolve) => setTimeout(resolve, 500))
    expect(await probeHealth(daemon)).toBe(true)
    shell.close()

    // --- Path 2: explicit pty.close with a still-open WS. ---
    const closed = (await rpc(daemon, "pty.open", {
      cwd: tmpDir("heph-pty-cwd-"),
      cols: 80,
      rows: 24,
    })) as { ptyId: string }
    const after = openPtySocket(daemon, closed.ptyId)
    await new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error("no open")), 5000)
      after.on("open", () => {
        clearTimeout(timer)
        resolve(null)
      })
      after.on("error", reject)
    })
    await rpc(daemon, "pty.close", { ptyId: closed.ptyId })
    // The PTY is gone while its WS is still attached: the next frame
    // (stdin OR resize) must be contained — the server closes the
    // socket with a clean 4404 instead of crashing.
    after.send("ping after close\r\n")
    after.send(JSON.stringify({ type: "resize", cols: 120, rows: 40 }))
    const closeCode: number = await new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error("no close")), 5000)
      after.on("close", (code) => {
        clearTimeout(timer)
        resolve(code)
      })
      after.on("error", (error) => {
        clearTimeout(timer)
        reject(error)
      })
    })
    expect(closeCode).toBe(4404)

    // Frames racing the teardown must stay contained too.
    const zombie = openPtySocket(daemon, closed.ptyId)
    await new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error("no open")), 5000)
      zombie.on("open", () => {
        clearTimeout(timer)
        resolve(null)
      })
      zombie.on("error", reject)
    })
    zombie.send("hello\r\n")
    zombie.send(JSON.stringify({ type: "resize", cols: 100, rows: 30 }))
    await new Promise((resolve) => setTimeout(resolve, 400))
    expect(await probeHealth(daemon)).toBe(true)
    zombie.close()

    // The daemon as a whole is still fully functional.
    expect(await probeHealth(daemon)).toBe(true)
  })
})
