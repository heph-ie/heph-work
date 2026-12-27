import { execFileSync } from "node:child_process"
import { once } from "node:events"
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs"
import http from "node:http"
import os from "node:os"
import path from "node:path"
import { fileURLToPath } from "node:url"
import { type HostContext, rootContext } from "@heph/kernel"
import { DaemonEventEnvelopeSchema, DecisionGateSchema } from "@heph/protocol"
import type { HephStore } from "@heph/store"
import type { Context } from "cordis"
import { afterEach, describe, expect, it, vi } from "vitest"
import { WebSocket, WebSocketServer } from "ws"
import { z } from "zod"
import { resolveEnabledPlugins } from "./cli.js"
import { type DaemonHandle, startDaemon } from "./index.js"
import {
  resolveNativeClientEntry,
  resolvePluginComponent,
} from "./plugin-resolver.js"

const tmpDirs: string[] = []
const handles: DaemonHandle[] = []

function tmpDir(prefix: string): string {
  const dir = mkdtempSync(path.join(os.tmpdir(), prefix))
  tmpDirs.push(dir)
  return dir
}

function writeProfilesDir(profile: string, patch: string): string {
  const dir = tmpDir("heph-profiles-")
  writeFileSync(path.join(dir, `${profile}.cordis.patch.yml`), patch, "utf8")
  return dir
}

function writeExtraPatch(pluginId: string): string {
  const extra = path.join(tmpDir("heph-extra-"), "plugins.yml")
  writeFileSync(
    extra,
    ["plugins:", `  "${pluginId}":`, "    enabled: true"].join("\n"),
    "utf8",
  )
  return extra
}

function createGraph(
  store: HephStore,
  rootPath = "/tmp/demo",
): {
  workspaceId: string
  threadId: string
} {
  const workspace = store.workspaces.create({
    name: "demo",
    rootPath,
  })
  const agent = store.agents.create({
    workspaceId: workspace.id,
    name: "claude",
    providerId: "claude-code",
    permissionPolicy: "ask",
  })
  const channel = store.channels.create({
    workspaceId: workspace.id,
    kind: "channel",
    name: "core",
    leadAgentId: agent.id,
    memberAgentIds: [agent.id],
  })
  const thread = store.threads.create({
    channelId: channel.id,
    workspaceId: workspace.id,
  })
  return { workspaceId: workspace.id, threadId: thread.id }
}

const integrationPlugin = (sub: Context): void => {
  sub.rpc.register({
    method: "plugin.echo",
    inputSchema: z.object({ text: z.string() }),
    handler: async (params) => ({ echoed: (params as { text: string }).text }),
  })
  sub.http.register({
    kind: "ws",
    path: "/plugin/echo",
    handler: (req, socket, head) => {
      const wss = new WebSocketServer({ noServer: true })
      wss.handleUpgrade(req, socket, head, (ws) => {
        ws.on("message", (data) => {
          ws.send(`pong:${String(data)}`)
        })
      })
    },
  })
}

async function startTestDaemon(
  overrides: Partial<Parameters<typeof startDaemon>[0]> = {},
): Promise<DaemonHandle> {
  const handle = await startDaemon({
    host: "127.0.0.1",
    port: 0,
    token: "secret-tok",
    dbPath: ":memory:",
    profile: "headless",
    homeDir: tmpDir("heph-home-"),
    profilesDir: writeProfilesDir("headless", "plugins: {}\n"),
    ...overrides,
  })
  handles.push(handle)
  return handle
}

interface RawUpgradeResponse {
  status?: number
  headers: Record<string, string | string[] | undefined>
}

function rawUpgrade(
  url: string,
  headers: Record<string, string> = {},
): Promise<RawUpgradeResponse> {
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

function waitForMessage(
  ws: WebSocket,
  predicate: (value: unknown) => boolean,
): Promise<unknown> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      reject(new Error("timed out waiting for ws message"))
    }, 5000)
    ws.on("message", (data) => {
      const value: unknown = JSON.parse(String(data))
      if (predicate(value)) {
        clearTimeout(timer)
        resolve(value)
      }
    })
    ws.once("error", (error) => {
      clearTimeout(timer)
      reject(error)
    })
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

describe("@heph/daemon static UI vs API auth split (BF-2)", () => {
  it("serves static UI assets unauthenticated while keeping /api/* behind Bearer", async () => {
    const uiDir = tmpDir("heph-ui-")
    writeFileSync(
      path.join(uiDir, "index.html"),
      "<html><body>workbench</body></html>",
      "utf8",
    )
    writeFileSync(path.join(uiDir, "app.js"), "console.log(1)", "utf8")
    const daemon = await startTestDaemon({ staticDir: uiDir })

    const page = await fetch(`${daemon.url}/`)
    expect(page.status).toBe(200)
    expect(await page.text()).toContain("workbench")
    // Browser subresource requests carry no Authorization header.
    const asset = await fetch(`${daemon.url}/app.js`)
    expect(asset.status).toBe(200)
    expect(await asset.text()).toContain("console.log")

    const unauthRpc = await fetch(`${daemon.url}/api/rpc`, {
      method: "POST",
      body: "{}",
    })
    expect(unauthRpc.status).toBe(401)
    const unauthAttachment = await fetch(`${daemon.url}/api/attachments`, {
      method: "POST",
      body: "x",
    })
    expect(unauthAttachment.status).toBe(401)
  })

  it("refreshes a stale heph_token cookie on Bearer API requests and authorized static GETs", async () => {
    const uiDir = tmpDir("heph-ui-cookie-")
    writeFileSync(
      path.join(uiDir, "index.html"),
      "<html><body>workbench</body></html>",
      "utf8",
    )
    const daemon = await startTestDaemon({ staticDir: uiDir })
    const png = Buffer.from([
      0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d,
    ])
    const upload = await fetch(`${daemon.url}/api/avatars`, {
      method: "POST",
      headers: {
        authorization: `Bearer ${daemon.token}`,
        "content-type": "image/png",
      },
      body: png,
    })
    expect(upload.status).toBe(201)
    const { avatarId } = (await upload.json()) as { avatarId: string }

    const staleOnly = await fetch(`${daemon.url}/api/avatars/${avatarId}`, {
      headers: { cookie: "heph_token=stale" },
    })
    expect(staleOnly.status).toBe(401)

    const bearerRes = await fetch(`${daemon.url}/api/rpc`, {
      method: "POST",
      headers: {
        authorization: `Bearer ${daemon.token}`,
        cookie: "heph_token=stale",
        "content-type": "application/json",
      },
      body: JSON.stringify({ id: "1", method: "daemon.health", params: {} }),
    })
    expect(bearerRes.status).toBe(200)
    const bearerSetCookie = bearerRes.headers.get("set-cookie")
    expect(bearerSetCookie).toContain(`heph_token=${daemon.token}`)
    const bearerCookie = bearerSetCookie?.split(";")[0] ?? ""
    const avatarAfterBearer = await fetch(
      `${daemon.url}/api/avatars/${avatarId}`,
      { headers: { cookie: bearerCookie } },
    )
    expect(avatarAfterBearer.status).toBe(200)

    const staticRes = await fetch(`${daemon.url}/?token=${daemon.token}`, {
      headers: { cookie: "heph_token=stale" },
    })
    expect(staticRes.status).toBe(200)
    const staticSetCookie = staticRes.headers.get("set-cookie")
    expect(staticSetCookie).toContain(`heph_token=${daemon.token}`)
    const staticCookie = staticSetCookie?.split(";")[0] ?? ""
    const avatarAfterStatic = await fetch(
      `${daemon.url}/api/avatars/${avatarId}`,
      { headers: { cookie: staticCookie } },
    )
    expect(avatarAfterStatic.status).toBe(200)

    const unauthStatic = await fetch(`${daemon.url}/`)
    expect(unauthStatic.status).toBe(200)
    expect(unauthStatic.headers.get("set-cookie")).toBeNull()
  })
})

describe("@heph/daemon read-only hydration RPCs (BF-1)", () => {
  async function rpc(
    daemon: DaemonHandle,
    method: string,
    params: unknown = {},
  ): Promise<unknown> {
    const response = await fetch(`${daemon.url}/api/rpc`, {
      method: "POST",
      headers: {
        authorization: `Bearer ${daemon.token}`,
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

  it("hydrates workspaces, agents, channels, threads, messages, turns, worktrees, artifacts and mcp.list", async () => {
    const daemon = await startTestDaemon()
    const { workspaceId, threadId } = createGraph(daemon.store)

    const workspaces = (await rpc(daemon, "workspace.list")) as {
      id: string
    }[]
    expect(workspaces.map((ws) => ws.id)).toContain(workspaceId)

    const agents = (await rpc(daemon, "agent.list", {
      workspaceId,
    })) as unknown[]
    expect(agents).toHaveLength(1)

    const channels = (await rpc(daemon, "channel.list", { workspaceId })) as {
      id: string
    }[]
    expect(channels).toHaveLength(1)

    const threads = (await rpc(daemon, "thread.list", {
      channelId: channels[0].id,
    })) as { id: string }[]
    expect(threads.map((thread) => thread.id)).toContain(threadId)

    expect(
      Array.isArray(await rpc(daemon, "message.listByThread", { threadId })),
    ).toBe(true)
    expect(
      Array.isArray(await rpc(daemon, "turn.listByThread", { threadId })),
    ).toBe(true)

    const turns = (await rpc(daemon, "turn.listByThread", { threadId })) as {
      id: string
    }[]
    if (turns.length > 0) {
      expect(
        Array.isArray(
          await rpc(daemon, "turnEvent.listByTurn", { turnId: turns[0].id }),
        ),
      ).toBe(true)
    }

    expect(
      Array.isArray(
        await rpc(daemon, "worktree.listByWorkspace", { workspaceId }),
      ),
    ).toBe(true)
    expect(
      Array.isArray(await rpc(daemon, "artifact.listByThread", { threadId })),
    ).toBe(true)
    // N6: MCP server env values (which may carry secrets) are never
    // exposed through the read surface.
    daemon.ctx.mcpRegistry.register({
      id: "zotero",
      command: "zotero-mcp",
      args: ["serve"],
      env: { ZOTERO_API_KEY: "super-secret" },
    })
    const mcpServers = (await rpc(daemon, "mcp.list")) as Array<{
      id: string
      command: string
      args?: string[]
      env?: unknown
    }>
    const zotero = mcpServers.find((server) => server.id === "zotero")
    expect(zotero).toBeDefined()
    expect(zotero?.command).toBe("zotero-mcp")
    expect(zotero?.args).toEqual(["serve"])
    expect(zotero && "env" in zotero).toBe(false)
  })

  it("rejects malformed hydration params through the input schema", async () => {
    const daemon = await startTestDaemon()
    const response = await fetch(`${daemon.url}/api/rpc`, {
      method: "POST",
      headers: {
        authorization: `Bearer ${daemon.token}`,
        "content-type": "application/json",
      },
      body: JSON.stringify({ id: "1", method: "channel.list", params: {} }),
    })
    const payload = (await response.json()) as {
      error?: { code: number }
    }
    expect(payload.error?.code).toBe(-32602)
  })
})

describe("@heph/daemon auth", () => {
  it("rejects unauthenticated RPC with 401 and serves daemon.health with a token", async () => {
    const daemon = await startTestDaemon()
    const unauth = await fetch(`${daemon.url}/api/rpc`, {
      method: "POST",
      body: "{}",
    })
    expect(unauth.status).toBe(401)

    const ok = await fetch(`${daemon.url}/api/rpc`, {
      method: "POST",
      headers: {
        authorization: "Bearer secret-tok",
        "content-type": "application/json",
      },
      body: JSON.stringify({ id: "1", method: "daemon.health", params: {} }),
    })
    expect(ok.status).toBe(200)
    const body = (await ok.json()) as { result: { status: string } }
    expect(body.result.status).toBe("ok")

    const queryAuth = await fetch(`${daemon.url}/api/rpc?token=secret-tok`, {
      method: "POST",
      "content-type": "application/json",
      body: JSON.stringify({
        id: "2",
        method: "daemon.health",
        params: {},
      }),
    } as RequestInit)
    expect(queryAuth.status).toBe(200)

    const unknown = await fetch(`${daemon.url}/api/rpc`, {
      method: "POST",
      headers: { authorization: "Bearer secret-tok" },
      body: JSON.stringify({ id: "3", method: "nope.nope", params: {} }),
    })
    const payload = (await unknown.json()) as {
      error: { code: number; message: string }
      result?: unknown
    }
    expect(payload.error.code).toBe(-32601)
    expect(payload.result).toBeUndefined()
  })
})

describe("@heph/daemon rpc seam dispatch", () => {
  it("invokes a plugin-registered rpc method over authenticated HTTP", async () => {
    const extra = path.join(tmpDir("heph-extra-"), "plugins.yml")
    writeFileSync(
      extra,
      ["plugins:", '  "test/integration":', "    enabled: true"].join("\n"),
      "utf8",
    )
    const daemon = await startTestDaemon({
      extraPatches: [extra],
      resolvePlugin: (id) =>
        id === "test/integration" ? integrationPlugin : undefined,
    })

    const ok = await fetch(`${daemon.url}/api/rpc`, {
      method: "POST",
      headers: { authorization: "Bearer secret-tok" },
      body: JSON.stringify({
        id: "a",
        method: "plugin.echo",
        params: { text: "hi" },
      }),
    })
    expect(ok.status).toBe(200)
    const body = (await ok.json()) as { result: { echoed: string } }
    expect(body.result.echoed).toBe("hi")

    const invalid = await fetch(`${daemon.url}/api/rpc`, {
      method: "POST",
      headers: { authorization: "Bearer secret-tok" },
      body: JSON.stringify({
        id: "b",
        method: "plugin.echo",
        params: { text: 42 },
      }),
    })
    const invalidBody = (await invalid.json()) as {
      error: { code: number }
    }
    expect(invalidBody.error.code).toBe(-32602)
  })
})

describe("@heph/daemon websocket auth", () => {
  it("returns raw 401 before an unauthenticated WebSocket upgrade", async () => {
    const daemon = await startTestDaemon()
    const response = await rawUpgrade(`${daemon.url}/api/events`)
    expect(response.status).toBe(401)
    const wrong = await rawUpgrade(`${daemon.url}/api/events`, {
      authorization: "Bearer wrong-tok",
    })
    expect(wrong.status).toBe(401)
  })

  it("accepts Sec-WebSocket-Protocol token auth and echoes the subprotocol", async () => {
    const daemon = await startTestDaemon()
    const response = await rawUpgrade(`${daemon.url}/api/events`, {
      "sec-websocket-protocol": "bearer, secret-tok",
    })
    expect(response.status).toBe(101)
    expect(response.headers["sec-websocket-protocol"]).toBe("secret-tok")
  })
})

describe("@heph/daemon event streaming", () => {
  it("streams a gate.raised envelope with top-level threadId", async () => {
    const daemon = await startTestDaemon()
    const ws = new WebSocket(`${daemon.url}/api/events`, {
      headers: { authorization: "Bearer secret-tok" },
    })
    await once(ws, "open")
    const { workspaceId, threadId } = createGraph(daemon.store)
    const received = waitForMessage(
      ws,
      (value) =>
        typeof value === "object" &&
        value !== null &&
        (value as { type?: string }).type === "gate.raised",
    )
    const gate = daemon.store.gates.raise({
      workspaceId,
      threadId,
      kind: "question",
      title: "Approve?",
      payload: {},
    })
    const envelope = (await received) as Record<string, unknown>
    expect(envelope.threadId).toBe(threadId)
    expect(() => DaemonEventEnvelopeSchema.parse(envelope)).not.toThrow()
    const gatePayload = DaemonEventEnvelopeSchema.parse(envelope).payload as {
      gate: unknown
    }
    expect(() => DecisionGateSchema.parse(gatePayload.gate)).not.toThrow()
    expect((gatePayload.gate as { id: string; threadId: string }).id).toBe(
      gate.id,
    )
    ws.close()
  })
})

describe("@heph/daemon plugin ws routes", () => {
  it("routes authenticated upgrades to registered ws handlers", async () => {
    const extra = path.join(tmpDir("heph-extra-"), "plugins.yml")
    writeFileSync(
      extra,
      ["plugins:", '  "test/integration":', "    enabled: true"].join("\n"),
      "utf8",
    )
    const daemon = await startTestDaemon({
      extraPatches: [extra],
      resolvePlugin: (id) =>
        id === "test/integration" ? integrationPlugin : undefined,
    })

    const rejected = await rawUpgrade(`${daemon.url}/plugin/echo`)
    expect(rejected.status).toBe(401)

    const ws = new WebSocket(`${daemon.url}/plugin/echo`, {
      headers: { authorization: "Bearer secret-tok" },
    })
    await once(ws, "open")
    const reply = new Promise<string>((resolve) => {
      ws.on("message", (data) => {
        resolve(String(data))
      })
    })
    ws.send("ping")
    expect(await reply).toBe("pong:ping")
    ws.close()
  })
})

describe("@heph/daemon attachments", () => {
  it("stores uploads and attaches an absolute file:// artifact", async () => {
    const daemon = await startTestDaemon()
    const { workspaceId, threadId } = createGraph(daemon.store)

    const raw = await fetch(
      `${daemon.url}/api/attachments?workspaceId=${workspaceId}&threadId=${threadId}&kind=file&label=notes`,
      {
        method: "POST",
        headers: {
          authorization: "Bearer secret-tok",
          "content-type": "application/octet-stream",
        },
        body: "attachment-bytes",
      },
    )
    expect(raw.status).toBe(201)
    const artifact = (await raw.json()) as { id: string; uri: string }
    expect(artifact.uri.startsWith("file://")).toBe(true)
    const localPath = fileURLToPath(artifact.uri)
    expect(statSync(localPath).isFile()).toBe(true)
    expect(
      daemon.ctx.artifacts.listByThread(threadId).map((a) => a.id),
    ).toContain(artifact.id)

    const form = new FormData()
    form.set("workspaceId", workspaceId)
    form.set("threadId", threadId)
    form.set("kind", "file")
    form.set("label", "photo")
    form.set("file", new Blob([new Uint8Array([1, 2, 3])]), "shot.png")
    const multipart = await fetch(`${daemon.url}/api/attachments`, {
      method: "POST",
      headers: { authorization: "Bearer secret-tok" },
      body: form,
    })
    expect(multipart.status).toBe(201)
    const photo = (await multipart.json()) as { uri: string }
    expect(photo.uri.endsWith(".png")).toBe(true)

    const missing = await fetch(
      `${daemon.url}/api/attachments?workspaceId=${workspaceId}&threadId=${threadId}&kind=file`,
      {
        method: "POST",
        headers: { authorization: "Bearer secret-tok" },
        body: "x",
      },
    )
    expect(missing.status).toBe(400)
  })

  it("rejects oversized uploads with 413", async () => {
    const daemon = await startTestDaemon({ attachmentSizeLimit: 8 })
    const { workspaceId, threadId } = createGraph(daemon.store)
    const response = await fetch(
      `${daemon.url}/api/attachments?workspaceId=${workspaceId}&threadId=${threadId}&kind=file&label=big`,
      {
        method: "POST",
        headers: { authorization: "Bearer secret-tok" },
        body: "0123456789abcdef",
      },
    )
    expect(response.status).toBe(413)
  })
})

describe("@heph/daemon upgraded socket teardown (BF-2)", () => {
  it("stops cleanly while a plugin WS client is still attached", async () => {
    const daemon = await startTestDaemon({
      extraPatches: [writeExtraPatch("test/integration")],
      resolvePlugin: (id) =>
        id === "test/integration" ? integrationPlugin : undefined,
    })
    const ws = new WebSocket(
      `${daemon.url.replace(/^http/, "ws")}/plugin/echo`,
      {
        headers: { authorization: "Bearer secret-tok" },
      },
    )
    await once(ws, "open")
    ws.send("ping")

    // Node drops upgraded sockets from the server connection map; the
    // daemon must destroy them itself or stop() hangs forever.
    const t0 = Date.now()
    await daemon.stop()
    expect(Date.now() - t0).toBeLessThan(5000)
    ws.close()
  }, 15000)
})

describe("@heph/daemon lifecycle", () => {
  it("replays effects interrupted during dispatch on restart", async () => {
    const dbPath = path.join(tmpDir("heph-replay-"), "state.db")
    const first = await startTestDaemon({ dbPath })
    const {
      effectIds: [id],
    } = first.store.orchestrator.dispatch({
      type: "workspace.create",
      name: "demo",
      rootPath: "/tmp/demo",
      effects: [{ lane: "worktree", kind: "cleanup", payload: {} }],
    })
    first.store.outbox.markDispatched(id)
    await first.stop()
    const seen: string[] = []
    const second = await startTestDaemon({
      dbPath,
      effectHandler: async (effect) => {
        seen.push(effect.id)
      },
    })
    await second.stop()
    expect(seen).toEqual([id])
  })
  it("shares shutdown completion across concurrent callers", async () => {
    const daemon = await startTestDaemon()
    const first = daemon.stop()
    const second = daemon.stop()
    expect(second).toBe(first)
    await Promise.all([first, second])
    expect(() => daemon.store.db.prepare("SELECT 1")).toThrow()
  })
  it.each(["running", "waiting_gate"] as const)(
    "reconciles orphaned %s turns and exposes plugin.list on boot",
    async (status) => {
      const dir = tmpDir("heph-reconcile-")
      const dbPath = path.join(dir, "state.db")
      const daemonA = await startTestDaemon({
        dbPath,
        extraPatches: [writeExtraPatch("test/integration")],
        resolvePlugin: (id) =>
          id === "test/integration" ? integrationPlugin : undefined,
      })
      const { workspaceId, threadId } = createGraph(daemonA.store)
      const agent = daemonA.store.agents.listByWorkspace(workspaceId)[0]
      const session = daemonA.store.memberSessions.upsert({
        threadId,
        agentProfileId: agent.id,
        status: "running",
      })
      const orphan = daemonA.store.turns.start({
        threadId,
        memberSessionId: session.id,
      })
      const gate = daemonA.store.gates.raise({
        workspaceId,
        threadId,
        turnId: orphan.id,
        kind: "permission",
        title: "still pending",
        payload: {},
      })
      daemonA.store.db
        .prepare("UPDATE turns SET status = ? WHERE id = ?")
        .run(status, orphan.id)
      daemonA.store.db
        .prepare("UPDATE member_sessions SET status = ? WHERE id = ?")
        .run(status, session.id)
      await daemonA.stop()

      const daemonB = await startTestDaemon({
        dbPath,
        extraPatches: [writeExtraPatch("test/integration")],
        resolvePlugin: (id) =>
          id === "test/integration" ? integrationPlugin : undefined,
      })
      expect(daemonB.store.turns.get(orphan.id)?.status).toBe("cancelled")
      expect(
        daemonB.store.memberSessions.getByThreadAgent(threadId, agent.id)
          ?.status,
      ).toBe("idle")
      // Pending gates stay intact so reload/hydration continues working.
      expect(daemonB.store.gates.get(gate.id)?.status).toBe("pending")

      const rpc = await fetch(`${daemonB.url}/api/rpc`, {
        method: "POST",
        headers: {
          authorization: "Bearer secret-tok",
          "content-type": "application/json",
        },
        body: JSON.stringify({ id: "p1", method: "plugin.list", params: {} }),
      })
      const body = (await rpc.json()) as {
        result: Array<{ id: string; enabled: boolean }>
      }
      expect(body.result).toMatchObject([
        {
          id: "test/integration",
          enabled: true,
          status: "active",
          pendingRestart: false,
        },
      ])
    },
  )

  it("closes servers first, then disposes, drains and shuts down", async () => {
    const daemon = await startTestDaemon()
    const url = daemon.url
    await daemon.stop()
    await expect(
      fetch(`${url}/api/rpc`, { method: "POST", body: "{}" }),
    ).rejects.toThrow()
    await expect(daemon.stop()).resolves.toBeUndefined()
  })
})

async function rpcCall(
  daemon: DaemonHandle,
  method: string,
  params: unknown = {},
): Promise<{
  result?: unknown
  error?: { code: number; message: string }
}> {
  const response = await fetch(`${daemon.url}/api/rpc`, {
    method: "POST",
    headers: {
      authorization: `Bearer ${daemon.token}`,
      "content-type": "application/json",
    },
    body: JSON.stringify({ id: "1", method, params }),
  })
  expect(response.status).toBe(200)
  return (await response.json()) as {
    result?: unknown
    error?: { code: number; message: string }
  }
}

async function rpc(
  daemon: DaemonHandle,
  method: string,
  params: unknown = {},
): Promise<unknown> {
  const payload = await rpcCall(daemon, method, params)
  expect(payload.error).toBeUndefined()
  return payload.result
}

function pluginFixture(
  dir: string,
  name: string,
  manifest: Record<string, unknown> = {},
) {
  mkdirSync(dir, { recursive: true })
  writeFileSync(
    path.join(dir, "package.json"),
    JSON.stringify({ name, type: "module", version: "1.0.0", ...manifest }),
  )
  return dir
}

describe("daemon plugin management", () => {
  it("resolves explicit paths before workspace packages and scans managed package names", async () => {
    const homeDir = tmpDir("plugin-home-")
    const workspaceDir = tmpDir("workspace-")
    const id = "@sample/widget"
    const dir = pluginFixture(path.join(homeDir, "plugins", "other-repo"), id)
    writeFileSync(
      path.join(dir, "index.js"),
      "export default function widget() {}",
    )
    const opts = { homeDir, workspaceDir }
    const component = await resolvePluginComponent(id, opts)
    expect(component).toBeTypeOf("function")
    const bundled = pluginFixture(path.join(workspaceDir, "widget"), id)
    writeFileSync(
      path.join(bundled, "index.js"),
      "throw Error('wrong package')",
    )
    expect(await resolvePluginComponent(id, { ...opts, dir })).toBe(component)
  })

  it.each([
    { main: "lib/index.js" },
    { exports: { ".": "./lib/index.js" } },
    { main: "lib/index.js", heph: { client: "./client/client.js" } },
  ])(
    "rejects missing host entries even with a browser bundle %j",
    async (manifest) => {
      const homeDir = tmpDir("plugin-home-")
      const id = "unbuilt"
      const dir = pluginFixture(path.join(homeDir, id), id, {
        ...manifest,
        exports: { ...manifest.exports, "./client": "./client/client.js" },
      })
      mkdirSync(path.join(dir, "client"))
      writeFileSync(
        path.join(dir, "client/client.js"),
        "export function apply() {}",
      )
      await expect(
        resolvePluginComponent(id, { homeDir, dir }),
      ).rejects.toThrow(/unbuilt.*host entry.*lib\/index\.js.*build the plugin/)
    },
  )

  it("ignores a client export without a native host or client declaration", async () => {
    const homeDir = tmpDir("plugin-home-")
    const id = "foreign"
    const dir = pluginFixture(path.join(homeDir, id), id, {
      exports: { "./client": "./client.js" },
    })
    writeFileSync(path.join(dir, "client.js"), "export function apply() {}")
    expect(resolveNativeClientEntry(dir)).toBeUndefined()
    expect(await resolvePluginComponent(id, { homeDir, dir })).toBeUndefined()
  })

  it.each([
    { heph: { client: "./client.js" } },
    { main: "./host.js", exports: { "./client": "./client.js" } },
  ])("serves a jailed native client using %j", async (manifest) => {
    const homeDir = tmpDir("plugin-home-")
    const id = "@sample/browser"
    const dir = pluginFixture(path.join(homeDir, "browser"), id, manifest)
    const clientFile = path.join(dir, "client.js")
    writeFileSync(clientFile, "export default 42")
    if ("main" in manifest) {
      writeFileSync(path.join(dir, "host.js"), "export function apply() {}")
    } else {
      expect(resolveNativeClientEntry(dir)).toEqual({
        clientFile: realpathSync(clientFile),
      })
    }
    const component = await resolvePluginComponent(id, { homeDir, dir })
    const daemon = await startTestDaemon({
      homeDir,
      extraPatches: [writeExtraPatch(id)],
      resolvePlugin: () => component,
    })
    const url = `/api/client-plugins/${encodeURIComponent(id)}/client.js`
    expect(await rpc(daemon, "plugin.clientEntries")).toContainEqual({
      id,
      url,
    })
    const headers = { authorization: `Bearer ${daemon.token}` }
    expect(await (await fetch(daemon.url + url, { headers })).text()).toBe(
      "export default 42",
    )
    expect((await fetch(daemon.url + url)).status).toBe(401)
    writeFileSync(path.join(homeDir, "private.js"), "secret")
    symlinkSync(path.join(homeDir, "private.js"), path.join(dir, "escape.js"))
    expect(
      (
        await fetch(daemon.url + url.replace("client.js", "escape.js"), {
          headers,
        })
      ).ok,
    ).toBe(false)
  })

  it("adopts a foreign package through a discovered workspace adapter", async () => {
    const homeDir = tmpDir("plugin-home-")
    const workspace = tmpDir("workspace-")
    const dir = pluginFixture(
      path.join(homeDir, "plugins", "other-repo"),
      "foreign",
    )
    writeFileSync(path.join(dir, "index.js"), "export function apply() {}")
    const adapter = pluginFixture(path.join(workspace, "bridge"), "bridge", {
      heph: { pluginAdapter: true },
    })
    writeFileSync(
      path.join(adapter, "index.js"),
      `
      let ready = false
      export function registerRuntimeHooks() { ready = true }
      export function canAdoptPlugin(dir) {
        return ready && dir.endsWith("other-repo")
      }
      export function defaultCatalogSources() {
        return [{ id: "bridge", name: "Bridge", url: "https://example.org/feed" }]
      }
      export function inspectCatalogEntry() { return { level: "partial" } }
      export function inspectManifest() { return { level: "supported" } }
      inspectManifest.remoteCompanionFiles = () => ["./services.yml"]
      export default function bridge(ctx, config) {
        ctx.rpc.register({method:"bridge.list",handler:async()=>config.adoptedPlugins})
      }
    `,
    )
    const profilesDir = writeProfilesDir(
      "headless",
      "plugins: {foreign: {enabled: true}}",
    )
    const resolved = await resolveEnabledPlugins(
      homeDir,
      "headless",
      profilesDir,
      workspace,
    )
    const daemon = await startTestDaemon({ homeDir, profilesDir, ...resolved })
    expect(await rpc(daemon, "plugin.sources.list")).toMatchObject([
      { id: "bridge", bundled: true },
    ])
    expect(
      resolved.adapters[0]?.inspectCatalogEntry?.({ id: "x", name: "x" }),
    ).toEqual({ level: "partial" })
    expect(resolved.adapters[0]?.inspectManifest?.({})).toEqual({
      level: "supported",
    })
    expect(resolved.adapters[0]?.remoteCompanionFiles?.({})).toEqual([
      "./services.yml",
    ])
    expect(await rpc(daemon, "bridge.list")).toEqual([{ id: "foreign", dir }])
    expect(await rpc(daemon, "plugin.list")).toContainEqual(
      expect.objectContaining({
        id: "foreign",
        status: "active",
        adoptedBy: "bridge",
      }),
    )
  })

  it("reports failed fibers without losing authenticated management RPCs", async () => {
    const daemon = await startTestDaemon({
      extraPatches: [writeExtraPatch("broken")],
      resolvePlugin: () => async () => {
        throw Error("bad startup")
      },
      logger: () => {},
    })
    expect(await rpc(daemon, "plugin.list")).toMatchObject([
      {
        id: "broken",
        status: "error",
        error: expect.stringContaining("bad startup"),
        pendingRestart: false,
      },
    ])
    expect(await rpc(daemon, "daemon.restart")).toEqual({
      ok: false,
      restarting: false,
      reason: "manual_restart_required",
    })
  })

  it("persists changes and compares them with the running host until restart", async () => {
    const homeDir = tmpDir("plugin-home-")
    const id = "demo"
    const dir = pluginFixture(tmpDir("local-plugin-"), id)
    const daemon = await startTestDaemon({ homeDir })
    const spec = `dir:${dir}`
    const metadata = { id, dir, source: spec, version: "1.0.0" }
    expect(
      await rpc(daemon, "plugin.install", {
        spec,
        noEnable: true,
        config: { color: "blue" },
      }),
    ).toEqual({ ...metadata, enabled: false, requiresRestart: true })
    expect(await rpc(daemon, "plugin.list")).toMatchObject([
      { ...metadata, enabled: false, pendingRestart: true },
    ])
    expect(
      await rpc(daemon, "plugin.setEnabled", { id, enabled: true }),
    ).toEqual({ id, enabled: true, requiresRestart: true })
    await daemon.stop()
    const next = await startTestDaemon({
      homeDir,
      resolvePlugin: () => integrationPlugin,
    })
    expect(await rpc(next, "plugin.list")).toMatchObject([
      { ...metadata, enabled: true, status: "active", pendingRestart: false },
    ])
    await rpc(next, "plugin.setEnabled", { id, enabled: false })
    expect(await rpc(next, "plugin.list")).toMatchObject([
      { id, enabled: false, pendingRestart: true },
    ])
    await rpc(next, "plugin.setEnabled", { id, enabled: true })
    expect(await rpc(next, "plugin.list")).toMatchObject([
      { id, pendingRestart: false },
    ])
    expect(await rpc(next, "plugin.remove", { id })).toEqual({
      id,
      removed: true,
      requiresRestart: true,
    })
    expect(await rpc(next, "plugin.list")).toMatchObject([
      { id, enabled: false, pendingRestart: true },
    ])
    expect(existsSync(dir)).toBe(true)
  })

  it("clears pending changes when a profile default is restored", async () => {
    const daemon = await startTestDaemon({
      profilesDir: writeProfilesDir(
        "headless",
        "plugins: {demo: {enabled: true}}",
      ),
      resolvePlugin: () => integrationPlugin,
    })
    for (const enabled of [false, true]) {
      await rpc(daemon, "plugin.setEnabled", { id: "demo", enabled })
      expect(await rpc(daemon, "plugin.list")).toMatchObject([
        { enabled, pendingRestart: !enabled },
      ])
    }
  })

  it("protects core plugins and acknowledges restart before shutdown", async () => {
    const restarted = Promise.withResolvers<void>()
    const daemon = await startTestDaemon({
      onRestart: () => restarted.resolve(),
      logger: () => {},
    })
    for (const id of [
      "@core/worktree",
      "@core/acp-runtime",
      "@core/channel-bus",
    ]) {
      for (const method of [
        "plugin.setEnabled",
        "plugin.remove",
        "plugin.install",
      ]) {
        expect(
          (
            await rpcCall(daemon, method, {
              id,
              enabled: false,
              spec: id,
              noEnable: true,
            })
          ).error?.message,
        ).toBe("Core built-in plugins cannot be disabled or removed")
      }
    }
    expect(await rpc(daemon, "daemon.restart")).toEqual({
      ok: true,
      restarting: true,
    })
    await restarted.promise
  })
})

describe("@heph/daemon persona, template & membership RPCs", () => {
  it("promotes, renames and deletes a DM over RPC", async () => {
    const daemon = await startTestDaemon()
    const { store } = daemon
    const { workspaceId } = createGraph(store)
    const lead = store.agents.listByWorkspace(workspaceId)[0]
    if (!lead) throw new Error("Missing lead")
    const agent = store.agents.create({
      workspaceId,
      name: "codex",
      providerId: "codex",
    })
    const { id: channelId } = store.channels.create({
      workspaceId,
      kind: "dm",
      name: "solo",
      leadAgentId: lead.id,
      memberAgentIds: [lead.id],
    })
    expect(
      await rpc(daemon, "channel.addMember", { channelId, agentId: agent.id }),
    ).toMatchObject({ kind: "channel" })
    expect(
      (await rpcCall(daemon, "channel.rename", { channelId, name: " " })).error,
    ).toBeDefined()
    expect(
      await rpc(daemon, "channel.rename", { channelId, name: " team " }),
    ).toMatchObject({ name: "team" })
    expect(await rpc(daemon, "channel.delete", { channelId })).toEqual({
      deletedChannelId: channelId,
    })
    expect(
      (await rpcCall(daemon, "channel.delete", { channelId })).error,
    ).toBeDefined()
  })

  it("protects the main thread and deletes tasks and workspace records over RPC", async () => {
    const daemon = await startTestDaemon()
    const rootPath = tmpDir("heph-repo-")
    const marker = path.join(rootPath, "keep.txt")
    writeFileSync(marker, "keep")
    const { workspaceId, threadId } = createGraph(daemon.store, rootPath)
    const { channelId } = daemon.store.threads.get(threadId) ?? {}
    if (!channelId) throw new Error("Missing root thread")
    const child = daemon.store.threads.create({
      workspaceId,
      channelId,
      parentThreadId: threadId,
    })
    const rejected = await rpcCall(daemon, "thread.delete", { threadId })
    expect(rejected.error?.message).toContain(
      "Cannot delete the main root thread",
    )
    expect(await rpc(daemon, "thread.delete", { threadId: child.id })).toEqual({
      deletedThreadId: child.id,
      deletedChildThreadIds: [],
      worktreeIds: [],
    })
    expect(daemon.store.threads.get(child.id)).toBeUndefined()
    expect(await rpc(daemon, "workspace.delete", { workspaceId })).toEqual({
      deletedWorkspaceId: workspaceId,
    })
    expect(daemon.store.threads.get(threadId)).toBeUndefined()
    expect(await rpc(daemon, "workspace.list")).toEqual([])
    expect(existsSync(marker)).toBe(true)
  })

  it("lists workspace skills only for the requested workspace", async () => {
    const daemon = await startTestDaemon()
    const root = tmpDir("heph-skills-")
    const { workspaceId } = createGraph(daemon.store, root)
    const dir = path.join(root, ".agents", "skills", "demo")
    mkdirSync(dir, { recursive: true })
    writeFileSync(
      path.join(dir, "SKILL.md"),
      "---\nname: demo\ndescription: Demo skill\n---\n",
    )
    const skill = expect.objectContaining({ name: "demo", source: "workspace" })
    expect(await rpc(daemon, "skills.list", { workspaceId })).toContainEqual(
      skill,
    )
    expect(await rpc(daemon, "skills.list")).not.toContainEqual(skill)
  })

  it("round-trips agent templates, persona lifecycle, workspace.update and channel membership", async () => {
    const daemon = await startTestDaemon()
    const { workspaceId } = createGraph(daemon.store)
    const initialAgents = (await rpc(daemon, "agent.list", {
      workspaceId,
    })) as Array<{ id: string }>
    const initialAgentId = initialAgents[0].id
    const channels = (await rpc(daemon, "channel.list", {
      workspaceId,
    })) as Array<{ id: string; leadAgentId: string; memberAgentIds: string[] }>
    const channelId = channels[0].id

    // agentTemplate.{create,list,update,delete}
    const tpl = (await rpc(daemon, "agentTemplate.create", {
      name: "Reviewer",
      providerId: "claude-code",
      description: "Careful code reviewer",
      systemPrompt: "Review thoroughly.",
      avatar: { kind: "notionists", seed: "rev-1", bgTone: "teal" },
      permissionPolicy: "readonly",
      hostToolsPolicy: "agent",
    })) as {
      id: string
      name: string
      systemPrompt?: string
      avatar?: { kind: string; seed?: string; bgTone?: string }
    }
    expect(tpl.name).toBe("Reviewer")
    expect(tpl.systemPrompt).toBe("Review thoroughly.")
    expect(tpl.avatar).toEqual({
      kind: "notionists",
      seed: "rev-1",
      bgTone: "teal",
    })

    const listedTpls = (await rpc(daemon, "agentTemplate.list")) as Array<{
      id: string
    }>
    expect(listedTpls.map((t) => t.id)).toContain(tpl.id)

    const updatedTpl = (await rpc(daemon, "agentTemplate.update", {
      id: tpl.id,
      name: "Lead Reviewer",
      systemPrompt: "Review strictly.",
    })) as { id: string; name: string; systemPrompt?: string }
    expect(updatedTpl.name).toBe("Lead Reviewer")
    expect(updatedTpl.systemPrompt).toBe("Review strictly.")

    // agent.create from templateId snapshots unset fields
    const fromTpl = (await rpc(daemon, "agent.create", {
      workspaceId,
      templateId: tpl.id,
    })) as {
      id: string
      templateId?: string
      name: string
      providerId: string
      systemPrompt?: string
      permissionPolicy: string
      hostToolsPolicy?: string
      avatar?: { kind: string; seed?: string; bgTone?: string }
    }
    expect(fromTpl.templateId).toBe(tpl.id)
    expect(fromTpl.name).toBe("Lead Reviewer")
    expect(fromTpl.providerId).toBe("claude-code")
    expect(fromTpl.systemPrompt).toBe("Review strictly.")
    expect(fromTpl.permissionPolicy).toBe("readonly")
    expect(fromTpl.hostToolsPolicy).toBe("agent")
    expect(fromTpl.avatar).toEqual({
      kind: "notionists",
      seed: "rev-1",
      bgTone: "teal",
    })

    // agent.create with explicit overrides
    const overridden = (await rpc(daemon, "agent.create", {
      workspaceId,
      templateId: tpl.id,
      name: "Custom Reviewer",
      systemPrompt: "Custom prompt.",
      avatar: { kind: "notionists", seed: "custom-2", bgTone: "violet" },
    })) as {
      id: string
      name: string
      systemPrompt?: string
      avatar?: { kind: string; seed?: string; bgTone?: string }
    }
    expect(overridden.name).toBe("Custom Reviewer")
    expect(overridden.systemPrompt).toBe("Custom prompt.")
    expect(overridden.avatar).toEqual({
      kind: "notionists",
      seed: "custom-2",
      bgTone: "violet",
    })

    // agent.update maps RPC agentId -> store id
    const updatedAgent = (await rpc(daemon, "agent.update", {
      agentId: fromTpl.id,
      name: "Renamed Reviewer",
      providerId: "codex",
      description: "Updated desc",
      systemPrompt: "Updated prompt.",
      avatar: { kind: "notionists", seed: "rev-2", bgTone: "moss" },
      permissionPolicy: "accept_edits",
      hostToolsPolicy: "host",
    })) as {
      id: string
      name: string
      providerId: string
      description?: string
      systemPrompt?: string
      avatar?: { kind: string; seed?: string; bgTone?: string }
      permissionPolicy: string
      hostToolsPolicy?: string
    }
    expect(updatedAgent.id).toBe(fromTpl.id)
    expect(updatedAgent.name).toBe("Renamed Reviewer")
    expect(updatedAgent.providerId).toBe("codex")
    expect(updatedAgent.description).toBe("Updated desc")
    expect(updatedAgent.systemPrompt).toBe("Updated prompt.")
    expect(updatedAgent.avatar).toEqual({
      kind: "notionists",
      seed: "rev-2",
      bgTone: "moss",
    })
    expect(updatedAgent.permissionPolicy).toBe("accept_edits")
    expect(updatedAgent.hostToolsPolicy).toBe("host")

    // channel.{addMember,reassignLead,removeMember}
    const afterAdd = (await rpc(daemon, "channel.addMember", {
      channelId,
      agentId: fromTpl.id,
    })) as { memberAgentIds: string[]; leadAgentId: string }
    expect(afterAdd.memberAgentIds).toContain(fromTpl.id)

    const afterReassign = (await rpc(daemon, "channel.reassignLead", {
      channelId,
      leadAgentId: fromTpl.id,
    })) as { leadAgentId: string }
    expect(afterReassign.leadAgentId).toBe(fromTpl.id)

    const removeLeadErr = await rpcCall(daemon, "channel.removeMember", {
      channelId,
      agentId: fromTpl.id,
    })
    expect(removeLeadErr.error).toBeDefined()

    const afterRemove = (await rpc(daemon, "channel.removeMember", {
      channelId,
      agentId: initialAgentId,
    })) as { memberAgentIds: string[]; leadAgentId: string }
    expect(afterRemove.memberAgentIds).not.toContain(initialAgentId)
    expect(afterRemove.leadAgentId).toBe(fromTpl.id)

    // agent.archive + agent.list({ includeArchived: true })
    await rpc(daemon, "channel.addMember", {
      channelId,
      agentId: overridden.id,
    })
    const task = (await rpc(daemon, "thread.create", {
      workspaceId,
      channelId,
      activeAgentProfileId: overridden.id,
    })) as { id: string }
    expect(daemon.store.threads.get(task.id)?.activeAgentProfileId).toBe(
      overridden.id,
    )
    const archived = (await rpc(daemon, "agent.archive", {
      agentId: overridden.id,
    })) as { id: string; archivedAt?: string }
    expect(archived.id).toBe(overridden.id)
    expect(archived.archivedAt).toBeTruthy()
    expect(daemon.store.threads.get(task.id)?.activeAgentProfileId).toBe(
      fromTpl.id,
    )

    const activeAgents = (await rpc(daemon, "agent.list", {
      workspaceId,
    })) as Array<{ id: string }>
    expect(activeAgents.map((a) => a.id)).not.toContain(overridden.id)

    const allAgents = (await rpc(daemon, "agent.list", {
      workspaceId,
      includeArchived: true,
    })) as Array<{ id: string }>
    expect(allAgents.map((a) => a.id)).toContain(overridden.id)

    // agentTemplate.delete keeps snapshot-copied agent intact
    await rpc(daemon, "agentTemplate.delete", { id: tpl.id })
    const remainingTpls = (await rpc(daemon, "agentTemplate.list")) as Array<{
      id: string
    }>
    expect(remainingTpls.map((t) => t.id)).not.toContain(tpl.id)

    // workspace.update trims name and rejects empty/rootPath
    const renamedWs = (await rpc(daemon, "workspace.update", {
      id: workspaceId,
      name: "  Renamed Workspace  ",
    })) as { id: string; name: string }
    expect(renamedWs.id).toBe(workspaceId)
    expect(renamedWs.name).toBe("Renamed Workspace")

    const blankWs = await rpcCall(daemon, "workspace.update", {
      id: workspaceId,
      name: "   ",
    })
    expect(blankWs.error?.code).toBe(-32602)

    const rootPathWs = await rpcCall(daemon, "workspace.update", {
      id: workspaceId,
      name: "Valid",
      rootPath: "/other",
    })
    expect(rootPathWs.error?.code).toBe(-32602)
  })
})

describe("@heph/daemon avatars (Review Focus #3)", () => {
  const PNG_HEADER = Buffer.from([
    0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d,
  ])
  const JPEG_HEADER = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10])
  const WEBP_HEADER = Buffer.from([
    0x52, 0x49, 0x46, 0x46, 0x04, 0x00, 0x00, 0x00, 0x57, 0x45, 0x42, 0x50,
  ])
  const SVG_BODY = Buffer.from(
    '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 16 16"><circle cx="8" cy="8" r="6"/></svg>',
    "utf8",
  )

  it("uploads valid PNG/JPEG/WEBP/SVG and serves them with sandboxed headers", async () => {
    const homeDir = tmpDir("heph-avatars-")
    const daemon = await startTestDaemon({ homeDir })

    // Raw PNG upload
    const pngRes = await fetch(`${daemon.url}/api/avatars`, {
      method: "POST",
      headers: {
        authorization: `Bearer ${daemon.token}`,
        "content-type": "image/png",
      },
      body: PNG_HEADER,
    })
    expect(pngRes.status).toBe(201)
    const pngMeta = (await pngRes.json()) as {
      avatarId: string
      mimeType: string
      size: number
    }
    expect(pngMeta.avatarId).toMatch(/^[a-f0-9]{32}$/)
    expect(pngMeta.mimeType).toBe("image/png")
    expect(pngMeta.size).toBe(PNG_HEADER.length)
    expect(
      existsSync(path.join(homeDir, "avatars", `${pngMeta.avatarId}.png`)),
    ).toBe(true)

    const getPng = await fetch(
      `${daemon.url}/api/avatars/${pngMeta.avatarId}`,
      {
        headers: { authorization: `Bearer ${daemon.token}` },
      },
    )
    expect(getPng.status).toBe(200)
    expect(getPng.headers.get("content-type")).toBe("image/png")
    expect(getPng.headers.get("content-security-policy")).toBe(
      "sandbox; default-src 'none'",
    )
    expect(getPng.headers.get("x-content-type-options")).toBe("nosniff")
    expect(getPng.headers.get("cache-control")).toBe(
      "private, max-age=31536000, immutable",
    )
    expect(Buffer.from(await getPng.arrayBuffer())).toEqual(PNG_HEADER)

    // Session cookie auth also works on GET /api/avatars/:id
    const cookieGet = await fetch(
      `${daemon.url}/api/avatars/${pngMeta.avatarId}`,
      { headers: { cookie: `heph_token=${daemon.token}` } },
    )
    expect(cookieGet.status).toBe(200)
    expect(Buffer.from(await cookieGet.arrayBuffer())).toEqual(PNG_HEADER)

    // Multipart PNG upload
    const form = new FormData()
    form.set("file", new Blob([PNG_HEADER], { type: "image/png" }), "av.png")
    const mpRes = await fetch(`${daemon.url}/api/avatars`, {
      method: "POST",
      headers: { authorization: `Bearer ${daemon.token}` },
      body: form,
    })
    expect(mpRes.status).toBe(201)
    const mpMeta = (await mpRes.json()) as {
      avatarId: string
      mimeType: string
      size: number
    }
    expect(mpMeta.mimeType).toBe("image/png")
    expect(mpMeta.size).toBe(PNG_HEADER.length)

    // Exact 512 KB multipart PNG succeeds
    const exactPng = Buffer.alloc(512 * 1024, 0)
    PNG_HEADER.copy(exactPng)
    const exactForm = new FormData()
    exactForm.set(
      "file",
      new Blob([exactPng], { type: "image/png" }),
      "exact.png",
    )
    const exactRes = await fetch(`${daemon.url}/api/avatars`, {
      method: "POST",
      headers: { authorization: `Bearer ${daemon.token}` },
      body: exactForm,
    })
    expect(exactRes.status).toBe(201)

    // Valid SVG upload
    const svgRes = await fetch(`${daemon.url}/api/avatars`, {
      method: "POST",
      headers: {
        authorization: `Bearer ${daemon.token}`,
        "content-type": "image/svg+xml; charset=utf-8",
      },
      body: SVG_BODY,
    })
    expect(svgRes.status).toBe(201)
    const svgMeta = (await svgRes.json()) as {
      avatarId: string
      mimeType: string
      size: number
    }
    expect(svgMeta.mimeType).toBe("image/svg+xml")
    expect(svgMeta.size).toBe(SVG_BODY.length)
    const getSvg = await fetch(
      `${daemon.url}/api/avatars/${svgMeta.avatarId}`,
      {
        headers: { authorization: `Bearer ${daemon.token}` },
      },
    )
    expect(getSvg.status).toBe(200)
    expect(getSvg.headers.get("content-type")).toBe("image/svg+xml")
    expect(getSvg.headers.get("content-security-policy")).toBe(
      "sandbox; default-src 'none'",
    )
    expect(getSvg.headers.get("x-content-type-options")).toBe("nosniff")
    expect(Buffer.from(await getSvg.arrayBuffer())).toEqual(SVG_BODY)

    // Valid JPEG and WEBP uploads
    const jpgRes = await fetch(`${daemon.url}/api/avatars`, {
      method: "POST",
      headers: {
        authorization: `Bearer ${daemon.token}`,
        "content-type": "image/jpeg",
      },
      body: JPEG_HEADER,
    })
    expect(jpgRes.status).toBe(201)
    const webpRes = await fetch(`${daemon.url}/api/avatars`, {
      method: "POST",
      headers: {
        authorization: `Bearer ${daemon.token}`,
        "content-type": "image/webp",
      },
      body: WEBP_HEADER,
    })
    expect(webpRes.status).toBe(201)
  })

  it("enforces size limit, MIME/magic-byte validation, path-traversal blocking and auth", async () => {
    const daemon = await startTestDaemon()

    // Unauthenticated upload and reads
    expect(
      (
        await fetch(`${daemon.url}/api/avatars`, {
          method: "POST",
          headers: { "content-type": "image/png" },
          body: PNG_HEADER,
        })
      ).status,
    ).toBe(401)
    expect(
      (await fetch(`${daemon.url}/api/avatars/..%2fdaemon.token`)).status,
    ).toBe(401)
    expect(
      (await fetch(`${daemon.url}/api/avatars/${"a".repeat(32)}`)).status,
    ).toBe(401)

    // 513 KB raw and multipart rejected with 413
    const oversized = Buffer.alloc(513 * 1024, 0)
    PNG_HEADER.copy(oversized)
    expect(
      (
        await fetch(`${daemon.url}/api/avatars`, {
          method: "POST",
          headers: {
            authorization: `Bearer ${daemon.token}`,
            "content-type": "image/png",
          },
          body: oversized,
        })
      ).status,
    ).toBe(413)
    const oversizedForm = new FormData()
    oversizedForm.set(
      "file",
      new Blob([oversized], { type: "image/png" }),
      "big.png",
    )
    expect(
      (
        await fetch(`${daemon.url}/api/avatars`, {
          method: "POST",
          headers: { authorization: `Bearer ${daemon.token}` },
          body: oversizedForm,
        })
      ).status,
    ).toBe(413)

    // Mismatched magic bytes & invalid SVG & disallowed MIME rejected with 400
    expect(
      (
        await fetch(`${daemon.url}/api/avatars`, {
          method: "POST",
          headers: {
            authorization: `Bearer ${daemon.token}`,
            "content-type": "image/png",
          },
          body: JPEG_HEADER,
        })
      ).status,
    ).toBe(400)
    expect(
      (
        await fetch(`${daemon.url}/api/avatars`, {
          method: "POST",
          headers: {
            authorization: `Bearer ${daemon.token}`,
            "content-type": "image/svg+xml",
          },
          body: "not an svg document",
        })
      ).status,
    ).toBe(400)
    expect(
      (
        await fetch(`${daemon.url}/api/avatars`, {
          method: "POST",
          headers: {
            authorization: `Bearer ${daemon.token}`,
            "content-type": "image/svg+xml",
          },
          body: PNG_HEADER,
        })
      ).status,
    ).toBe(400)
    expect(
      (
        await fetch(`${daemon.url}/api/avatars`, {
          method: "POST",
          headers: {
            authorization: `Bearer ${daemon.token}`,
            "content-type": "image/gif",
          },
          body: Buffer.from("GIF89a"),
        })
      ).status,
    ).toBe(400)

    // Traversal and unknown valid id
    const traversal = await fetch(
      `${daemon.url}/api/avatars/..%2fdaemon.token`,
      { headers: { authorization: `Bearer ${daemon.token}` } },
    )
    expect([400, 404]).toContain(traversal.status)

    const missing = await fetch(`${daemon.url}/api/avatars/${"f".repeat(32)}`, {
      headers: { authorization: `Bearer ${daemon.token}` },
    })
    expect(missing.status).toBe(404)
  })
})

describe("@heph/daemon CORS allowOrigins", () => {
  it("echoes only exact allowlisted origins, handles OPTIONS preflight, and never emits *", async () => {
    const allowedOrigin = "http://localhost:5173"
    const daemon = await startTestDaemon({
      allowOrigins: [allowedOrigin, "*"],
    })

    // Matching OPTIONS preflight succeeds without auth
    const okPreflight = await fetch(`${daemon.url}/api/rpc`, {
      method: "OPTIONS",
      headers: { origin: allowedOrigin },
    })
    expect(okPreflight.status).toBe(204)
    expect(okPreflight.headers.get("access-control-allow-origin")).toBe(
      allowedOrigin,
    )
    expect(okPreflight.headers.get("vary")).toBe("Origin")
    expect(okPreflight.headers.get("access-control-allow-credentials")).toBe(
      "true",
    )

    // Non-matching OPTIONS preflight is rejected with no ACAO header
    const badPreflight = await fetch(`${daemon.url}/api/rpc`, {
      method: "OPTIONS",
      headers: { origin: "http://evil.example" },
    })
    expect(badPreflight.status).toBe(403)
    expect(badPreflight.headers.get("access-control-allow-origin")).toBeNull()

    // Wildcard origin is never echoed even if misconfigured in allowOrigins
    const starPreflight = await fetch(`${daemon.url}/api/rpc`, {
      method: "OPTIONS",
      headers: { origin: "*" },
    })
    expect(starPreflight.status).toBe(403)
    expect(starPreflight.headers.get("access-control-allow-origin")).toBeNull()

    // Authorized POST echoes exact matching origin, never *
    const okPost = await fetch(`${daemon.url}/api/rpc`, {
      method: "POST",
      headers: {
        authorization: `Bearer ${daemon.token}`,
        origin: allowedOrigin,
        "content-type": "application/json",
      },
      body: JSON.stringify({ id: "1", method: "daemon.health", params: {} }),
    })
    expect(okPost.status).toBe(200)
    expect(okPost.headers.get("access-control-allow-origin")).toBe(
      allowedOrigin,
    )
    expect(okPost.headers.get("vary")).toBe("Origin")

    // Authorized POST with non-matching origin emits no ACAO header
    const badPost = await fetch(`${daemon.url}/api/rpc`, {
      method: "POST",
      headers: {
        authorization: `Bearer ${daemon.token}`,
        origin: "http://evil.example",
        "content-type": "application/json",
      },
      body: JSON.stringify({ id: "1", method: "daemon.health", params: {} }),
    })
    expect(badPost.status).toBe(200)
    expect(badPost.headers.get("access-control-allow-origin")).toBeNull()
  })

  it("omits CORS headers when allowOrigins is unset", async () => {
    const daemon = await startTestDaemon()
    const res = await fetch(`${daemon.url}/api/rpc`, {
      method: "POST",
      headers: {
        authorization: `Bearer ${daemon.token}`,
        origin: "http://localhost:5173",
        "content-type": "application/json",
      },
      body: JSON.stringify({ id: "1", method: "daemon.health", params: {} }),
    })
    expect(res.status).toBe(200)
    expect(res.headers.get("access-control-allow-origin")).toBeNull()
  })
})

describe("@heph/daemon workspace.listFiles & fs.listDirs", () => {
  async function rpc(
    daemon: DaemonHandle,
    method: string,
    params: unknown = {},
  ): Promise<unknown> {
    const response = await fetch(`${daemon.url}/api/rpc`, {
      method: "POST",
      headers: {
        authorization: `Bearer ${daemon.token}`,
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

  it("lists git files, ranks basename prefix matches first, honors thread repoPath, falls back on non-git dirs, and requires auth", async () => {
    const repoDir = tmpDir("heph-git-files-")
    execFileSync("git", ["init"], { cwd: repoDir })
    mkdirSync(path.join(repoDir, "src"), { recursive: true })
    mkdirSync(path.join(repoDir, "app-dir"), { recursive: true })
    writeFileSync(path.join(repoDir, ".gitignore"), "ignored.log\n", "utf8")
    writeFileSync(path.join(repoDir, "tracked.ts"), "export const a = 1\n")
    writeFileSync(path.join(repoDir, "untracked.ts"), "export const b = 2\n")
    writeFileSync(path.join(repoDir, "ignored.log"), "secret\n")
    writeFileSync(path.join(repoDir, "src", "myapp.ts"), "")
    writeFileSync(path.join(repoDir, "src", "app.ts"), "")
    writeFileSync(path.join(repoDir, "app-dir", "index.ts"), "")
    execFileSync("git", ["add", "tracked.ts"], { cwd: repoDir })

    const nonGitDir = tmpDir("heph-non-git-files-")
    mkdirSync(path.join(nonGitDir, "node_modules", "pkg"), { recursive: true })
    mkdirSync(path.join(nonGitDir, ".git"), { recursive: true })
    mkdirSync(path.join(nonGitDir, "src"), { recursive: true })
    writeFileSync(path.join(nonGitDir, "node_modules", "pkg", "index.js"), "")
    writeFileSync(path.join(nonGitDir, ".git", "config"), "")
    writeFileSync(path.join(nonGitDir, "src", "main.ts"), "")

    const daemon = await startTestDaemon()
    const workspace = daemon.store.workspaces.create({
      name: "files-ws",
      rootPath: repoDir,
    })
    const agent = daemon.store.agents.create({
      workspaceId: workspace.id,
      name: "claude",
      providerId: "claude-code",
      permissionPolicy: "ask",
    })
    const channel = daemon.store.channels.create({
      workspaceId: workspace.id,
      kind: "channel",
      name: "files",
      leadAgentId: agent.id,
      memberAgentIds: [agent.id],
    })
    const thread = daemon.store.threads.create({
      channelId: channel.id,
      workspaceId: workspace.id,
      repoPath: nonGitDir,
    })

    const unauth = await fetch(`${daemon.url}/api/rpc`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        id: "1",
        method: "workspace.listFiles",
        params: { workspaceId: workspace.id },
      }),
    })
    expect(unauth.status).toBe(401)

    const allGitFiles = (await rpc(daemon, "workspace.listFiles", {
      workspaceId: workspace.id,
      limit: 50,
    })) as Array<{ path: string; name: string }>
    const allPaths = allGitFiles.map((entry) => entry.path)
    expect(allPaths).toContain("tracked.ts")
    expect(allPaths).toContain("untracked.ts")
    expect(allPaths).not.toContain("ignored.log")

    const ranked = (await rpc(daemon, "workspace.listFiles", {
      workspaceId: workspace.id,
      query: "app",
    })) as Array<{ path: string; name: string }>
    expect(ranked.map((entry) => entry.path)).toEqual([
      "src/app.ts",
      "src/myapp.ts",
      "app-dir/index.ts",
    ])

    const threadFiles = (await rpc(daemon, "workspace.listFiles", {
      workspaceId: workspace.id,
      threadId: thread.id,
    })) as Array<{ path: string; name: string }>
    expect(threadFiles).toEqual([{ path: "src/main.ts", name: "main.ts" }])
  })

  it("lists subdirectories with git detection, prefix filtering, parentPath, home expansion, and auth", async () => {
    const baseDir = tmpDir("heph-dirs-")
    const alphaDir = path.join(baseDir, "alpha")
    const betaDir = path.join(baseDir, "beta")
    const evalDir = path.join(baseDir, "eval")
    mkdirSync(path.join(alphaDir, ".git"), { recursive: true })
    mkdirSync(betaDir, { recursive: true })
    mkdirSync(evalDir, { recursive: true })
    mkdirSync(path.join(baseDir, ".hidden"), { recursive: true })
    writeFileSync(path.join(baseDir, "file.txt"), "not a dir\n")

    const daemon = await startTestDaemon()

    const unauth = await fetch(`${daemon.url}/api/rpc`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        id: "1",
        method: "fs.listDirs",
        params: { path: baseDir },
      }),
    })
    expect(unauth.status).toBe(401)

    const listed = (await rpc(daemon, "fs.listDirs", {
      path: baseDir,
    })) as {
      currentPath: string
      parentPath: string | null
      exists: boolean
      dirs: Array<{ name: string; path: string; isGit: boolean }>
    }
    expect(listed.currentPath).toBe(path.resolve(baseDir))
    expect(listed.parentPath).toBe(path.dirname(path.resolve(baseDir)))
    expect(listed.exists).toBe(true)
    expect(listed.dirs).toEqual([
      { name: "alpha", path: alphaDir, isGit: true },
      { name: "beta", path: betaDir, isGit: false },
      { name: "eval", path: evalDir, isGit: false },
    ])

    const filtered = (await rpc(daemon, "fs.listDirs", {
      path: path.join(baseDir, "al"),
    })) as {
      currentPath: string
      parentPath: string | null
      exists: boolean
      dirs: Array<{ name: string; path: string; isGit: boolean }>
    }
    expect(filtered.currentPath).toBe(path.resolve(baseDir))
    expect(filtered.exists).toBe(false)
    expect(filtered.dirs.map((d) => d.name)).toEqual(["alpha", "eval"])

    const home = (await rpc(daemon, "fs.listDirs", { path: "~" })) as {
      currentPath: string
      parentPath: string | null
      exists: boolean
      dirs: Array<{ name: string; path: string; isGit: boolean }>
    }
    expect(home.currentPath).toBe(path.resolve(os.homedir()))
    expect(home.exists).toBe(true)
    expect(Array.isArray(home.dirs)).toBe(true)

    const largeDir = tmpDir("heph-large-dirs-")
    writeFileSync(path.join(largeDir, "a-file.txt"), "not a dir\n")
    for (let i = 0; i < 105; i += 1) {
      mkdirSync(path.join(largeDir, `d-${String(i).padStart(3, "0")}`))
    }
    const capped = (await rpc(daemon, "fs.listDirs", {
      path: largeDir,
    })) as {
      dirs: Array<{ name: string; path: string; isGit: boolean }>
    }
    expect(capped.dirs).toHaveLength(100)
    expect(capped.dirs[0]?.name).toBe("d-000")
    expect(capped.dirs[99]?.name).toBe("d-099")
  })

  it("populates ctx.daemonEndpoint after listen and maps 0.0.0.0 to 127.0.0.1 for lazy plugin readers", async () => {
    const daemon = await startTestDaemon({
      host: "0.0.0.0",
      profilesDir: writeProfilesDir(
        "headless",
        ["plugins:", '  "@test/probe":', "    enabled: true"].join("\n"),
      ),
      resolvePlugin: (id) =>
        id === "@test/probe"
          ? (sub: Context) => {
              sub.rpc.register({
                method: "probe.endpoint",
                handler: async () =>
                  (rootContext(sub) as HostContext).daemonEndpoint,
              })
            }
          : undefined,
    })

    expect(daemon.ctx.daemonEndpoint).toEqual({
      daemonUrl: `http://127.0.0.1:${daemon.port}`,
      daemonToken: daemon.token,
    })
    const seen = await rpc(daemon, "probe.endpoint", {})
    expect(seen).toEqual(daemon.ctx.daemonEndpoint)
  })
})

describe("daemon commands and plugin discovery", () => {
  it("lists command metadata and forwards arguments and room context", async () => {
    const daemon = await startTestDaemon()
    const metadata = {
      name: "echo",
      description: "Echo context",
      usage: "/echo text",
      pluginId: "demo",
    }
    daemon.ctx.commands.register({
      ...metadata,
      handler: (payload) => ({
        ok: true,
        card: { kind: "command", name: "echo", payload },
      }),
    })
    expect(await rpc(daemon, "commands.list")).toEqual([metadata])
    const input = {
      args: "hello world",
      channelId: "room",
      threadId: "thread",
      workspaceId: "work",
    }
    expect(
      await rpc(daemon, "commands.execute", { name: "/echo", ...input }),
    ).toEqual({
      ok: true,
      card: { kind: "command", name: "echo", payload: input },
    })
    expect(
      await rpc(daemon, "commands.execute", { name: "echo" }),
    ).toMatchObject({ card: { payload: { args: "" } } })
  })

  it("persists custom sources and protects bundled sources", async () => {
    const homeDir = tmpDir("catalog-")
    const bundled = {
      id: "base",
      name: "Base",
      url: "https://example.org/base",
      bundled: true,
    }
    const options = {
      homeDir,
      adapters: [
        {
          id: "demo",
          component: () => {},
          canAdoptPlugin: () => false,
          defaultCatalogSources: () => [
            bundled,
            { ...bundled, id: "duplicate" },
          ],
        },
      ],
    }
    const daemon = await startTestDaemon(options)
    expect(await rpc(daemon, "plugin.sources.list")).toEqual([bundled])
    expect(
      (await rpcCall(daemon, "plugin.sources.remove", { id: "base" })).error,
    ).toBeDefined()
    expect(
      (
        await rpcCall(daemon, "plugin.sources.add", {
          name: "bad",
          url: "file:///tmp/catalog",
        })
      ).error,
    ).toBeDefined()
    const source = { name: "Custom", url: "https://example.org/custom" }
    const added = (await rpc(daemon, "plugin.sources.add", source)) as {
      id: string
    }
    expect(added).toMatchObject({ ...source, id: expect.any(String) })
    await daemon.stop()
    const next = await startTestDaemon(options)
    expect(await rpc(next, "plugin.sources.list")).toEqual(
      expect.arrayContaining([bundled, added]),
    )
    await rpc(next, "plugin.sources.remove", { id: added.id })
    expect(await rpc(next, "plugin.sources.list")).toEqual([bundled])
  })

  it("caches catalog and manifest across restarts, with offline warnings", async ({
    onTestFinished,
  }) => {
    const homeDir = tmpDir("catalog-")
    const npm = "@sample/widget"
    const manifest = { name: npm, version: "2.0.0", description: "Preview" }
    const requests: string[] = []
    const server = http.createServer((req, res) => {
      requests.push(req.url ?? "")
      res.setHeader("content-type", "application/json")
      res.end(
        JSON.stringify(
          req.url === "/manifest"
            ? manifest
            : {
                plugins: [
                  {
                    id: "widget",
                    name: "Widget",
                    package: npm,
                    category: "Tools",
                    tags: ["editor"],
                  },
                  {
                    id: "extra",
                    name: "Extra",
                    npm: "extra",
                    category: "Other",
                  },
                ],
              },
        ),
      )
    })
    server.listen(0, "127.0.0.1")
    onTestFinished(() => {
      if (server.listening) server.close()
    })
    await once(server, "listening")
    const address = server.address()
    if (!address || typeof address === "string") throw new Error("missing port")
    const origin = `http://127.0.0.1:${address.port}`
    const source = { id: "local", name: "Local", url: `${origin}/catalog` }
    const assessment = {
      level: "partial" as const,
      missingCapabilities: ["preview"],
    }
    const options: Parameters<typeof startTestDaemon>[0] = {
      homeDir,
      adapters: [
        {
          id: "demo",
          component: () => {},
          canAdoptPlugin: () => false,
          defaultCatalogSources: () => [source],
          inspectCatalogEntry: (entry) =>
            entry.npm === npm
              ? { level: "supported", verified: true }
              : undefined,
          inspectManifest: (value) =>
            value.name === npm ? assessment : undefined,
        },
      ],
      fetchImpl: (url, init) => {
        if (String(url) === source.url) return fetch(url, init)
        if (
          String(url) === "https://registry.npmjs.org/%40sample%2Fwidget/latest"
        )
          return fetch(`${origin}/manifest`, init)
        throw new Error(`Unexpected request to ${url}`)
      },
    }
    const daemon = await startTestDaemon(options)
    const dir = pluginFixture(tmpDir("widget-"), npm)
    await rpc(daemon, "plugin.install", { spec: `dir:${dir}`, noEnable: true })
    expect(await rpc(daemon, "plugin.discover")).toMatchObject({
      entries: expect.arrayContaining([
        expect.objectContaining({
          id: "widget",
          npm,
          sourceId: "local",
          sourceName: "Local",
          installed: true,
          installedVersion: "1.0.0",
          assessment: expect.objectContaining({
            level: "supported",
            verified: true,
          }),
        }),
        expect.objectContaining({
          id: "extra",
          installed: false,
          assessment: { level: "unverified", recommendedSpec: "npm:extra" },
        }),
      ]),
      warnings: [],
    })
    expect(requests).toEqual(["/catalog"])
    const inspect = { id: "widget", npm }
    const result = await rpc(daemon, "plugin.inspectRemote", inspect)
    expect(result).toMatchObject({
      manifestSummary: manifest,
      assessment: { ...assessment, recommendedSpec: `npm:${npm}@2.0.0` },
    })
    await daemon.stop()
    const next = await startTestDaemon(options)
    expect(await rpc(next, "plugin.inspectRemote", inspect)).toEqual(result)
    expect(
      await rpc(next, "plugin.discover", { query: "WID", category: "Tools" }),
    ).toMatchObject({
      entries: [{ id: "widget", assessment }],
      warnings: [],
    })
    expect(
      await rpc(next, "plugin.discover", { query: "WID", category: "Other" }),
    ).toMatchObject({ entries: [] })
    expect(requests).toEqual(["/catalog", "/manifest"])
    expect(existsSync(path.join(homeDir, "cache", "plugin-catalog.json"))).toBe(
      true,
    )
    expect(existsSync(path.join(homeDir, "cache", "plugin-manifests"))).toBe(
      true,
    )
    await rpc(next, "plugin.inspectRemote", { ...inspect, refresh: true })
    expect(requests).toEqual(["/catalog", "/manifest", "/manifest"])
    await new Promise<void>((resolve) => server.close(() => resolve()))
    expect(
      await rpc(next, "plugin.inspectRemote", { ...inspect, refresh: true }),
    ).toMatchObject({
      manifestSummary: manifest,
      assessment,
      warnings: [expect.any(String)],
    })
    expect(await rpc(next, "plugin.discover", { refresh: true })).toMatchObject(
      {
        entries: expect.arrayContaining([
          expect.objectContaining({ id: "widget" }),
        ]),
        warnings: [expect.any(String)],
      },
    )
  })

  it("refreshes catalogs and manifests after one hour", async ({
    onTestFinished,
  }) => {
    const now = Date.now()
    const clock = vi.spyOn(Date, "now").mockReturnValue(now)
    onTestFinished(() => {
      clock.mockRestore()
    })
    let catalogs = 0
    let manifests = 0
    const url = "https://example.org/feed"
    const daemon = await startTestDaemon({
      fetchImpl: async (target) => {
        if (String(target) === url) {
          const rows = [{ package: "example", github: "org/example" }]
          return Response.json(++catalogs === 1 ? rows : { items: rows })
        }
        return Response.json({
          name: "example",
          version: String(++manifests),
          heph: { client: "./client.js" },
        })
      },
    })
    await rpc(daemon, "plugin.sources.add", { name: "Test", url })
    for (const [minutes, count] of [
      [0, 1],
      [59, 1],
      [60, 2],
    ]) {
      clock.mockReturnValue(now + minutes * 60_000)
      expect(await rpc(daemon, "plugin.discover")).toMatchObject({
        entries: [{ id: "example", repo: "https://github.com/org/example" }],
      })
      expect(
        await rpc(daemon, "plugin.inspectRemote", { id: "example" }),
      ).toMatchObject({
        manifestSummary: { version: String(count) },
        assessment: { level: "supported" },
      })
      expect([catalogs, manifests]).toEqual([count, count])
    }
  })

  it("normalizes repository-only catalog rows and searches localized descriptions", async () => {
    const repo = "https://github.com/org/demo"
    const daemon = await startTestDaemon({
      fetchImpl: async () =>
        Response.json({
          plugins: [
            {
              name: "demo",
              url: repo,
              description: { en: "Example", zh: "示例" },
            },
          ],
        }),
    })
    await rpc(daemon, "plugin.sources.add", {
      name: "Test",
      url: "https://example.org/feed",
    })
    expect(
      await rpc(daemon, "plugin.discover", { query: "示例" }),
    ).toMatchObject({
      entries: [
        {
          repo,
          description: "Example",
          descriptionZh: "示例",
          assessment: { recommendedSpec: repo },
        },
      ],
    })
  })

  it("refreshes old manifest caches and re-evaluates cached companion data", async () => {
    const homeDir = tmpDir("companions-")
    const npm = "@sample/widget"
    const manifest = {
      name: npm,
      version: "1.2.3",
      file: "./meta/services.yml",
    }
    const requests: string[] = []
    let level: "supported" | "unsupported" = "unsupported"
    const daemon = await startTestDaemon({
      homeDir,
      adapters: [
        {
          id: "sample",
          component: () => {},
          canAdoptPlugin: () => false,
          defaultCatalogSources: () => [
            { id: "demo", name: "Demo", url: "https://example.org/feed" },
          ],
          remoteCompanionFiles: (value) => [String(value.file)],
          inspectManifest: (_, context) => ({
            level:
              context?.companionFiles?.[manifest.file] === "demo"
                ? level
                : "unverified",
          }),
        },
      ],
      fetchImpl: async (url) => {
        requests.push(String(url))
        if (String(url).endsWith("/feed")) return Response.json([{ npm }])
        if (String(url).endsWith("/latest")) return Response.json(manifest)
        return new Response("demo")
      },
    })
    await rpc(daemon, "plugin.discover")
    const inspect = () => rpc(daemon, "plugin.inspectRemote", { npm })
    expect(await inspect()).toMatchObject({
      assessment: { level: "unsupported" },
    })
    const dir = path.join(homeDir, "cache", "plugin-manifests")
    const file = path.join(dir, readdirSync(dir)[0])
    const snapshot = () => JSON.parse(readFileSync(file, "utf8"))
    expect(snapshot()).toEqual({
      schemaVersion: 2,
      time: expect.any(Number),
      manifest,
      companionFiles: { [manifest.file]: "demo" },
    })
    level = "supported"
    expect(await inspect()).toMatchObject({ assessment: { level } })
    expect(await rpc(daemon, "plugin.discover")).toMatchObject({
      entries: [{ assessment: { level } }],
    })
    expect(requests).toEqual([
      "https://example.org/feed",
      "https://registry.npmjs.org/%40sample%2Fwidget/latest",
      "https://unpkg.com/@sample/widget@1.2.3/meta/services.yml",
    ])
    writeFileSync(file, JSON.stringify({ time: Date.now(), manifest }))
    expect(await inspect()).toMatchObject({ assessment: { level } })
    expect(requests.slice(3)).toEqual(requests.slice(1, 3))
    expect(snapshot().schemaVersion).toBe(2)
  })

  it("limits companion paths and byte counts on the matching GitHub branch", async () => {
    const requests: string[] = []
    const base = "https://raw.githubusercontent.com/example/demo/"
    const valid = "é".repeat(32768)
    let files: Record<string, string> | undefined
    const daemon = await startTestDaemon({
      adapters: [
        {
          id: "sample",
          component: () => {},
          canAdoptPlugin: () => false,
          remoteCompanionFiles: () => [
            "../other",
            "a/../b",
            "/absolute",
            "https://other.test/file",
            "C:\\file",
            "%2e%2e/out",
            "..\\out",
            "./ok",
            "./ok",
            "large",
            "missing",
            "offline",
          ],
          inspectManifest: (_, context) => {
            files = context?.companionFiles
            return { level: "partial" }
          },
        },
      ],
      fetchImpl: async (url) => {
        requests.push(String(url))
        switch (String(url).slice(base.length)) {
          case "master/package.json":
            return Response.json({ name: "demo" })
          case "master/ok":
            return new Response(valid)
          case "master/large":
            return new Response(`${valid}x`)
          case "master/offline":
            throw new Error("offline")
          default:
            return new Response(null, { status: 404 })
        }
      },
    })
    expect(
      await rpc(daemon, "plugin.inspectRemote", {
        repo: "https://github.com/example/demo",
      }),
    ).toMatchObject({ assessment: { level: "partial" } })
    expect(files).toEqual({ "./ok": valid })
    expect(requests).toEqual(
      [
        "main/package.json",
        "master/package.json",
        "master/ok",
        "master/large",
        "master/missing",
        "master/offline",
      ].map((file) => base + file),
    )
  })

  it("tries both GitHub branches and checks native manifest entries", async () => {
    const urls: string[] = []
    const daemon = await startTestDaemon({
      fetchImpl: async (url) => {
        urls.push(String(url))
        if (String(url).includes("/main/"))
          return new Response(null, { status: 404 })
        return Response.json({ name: "demo", exports: { ".": "./index.js" } })
      },
    })
    const input = { repo: "https://github.com/example/demo" }
    expect(await rpc(daemon, "plugin.inspectRemote", input)).toMatchObject({
      manifestSummary: { name: "demo" },
      assessment: { level: "supported" },
    })
    expect(urls).toEqual([
      "https://raw.githubusercontent.com/example/demo/main/package.json",
      "https://raw.githubusercontent.com/example/demo/master/package.json",
    ])
  })
})
