import { once } from "node:events"
import {
  constants,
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
import { PassThrough, Readable } from "node:stream"
import { fileURLToPath } from "node:url"
import { defaultProfilesDir, type HostContext, rootContext } from "@heph/kernel"
import { runGit } from "@heph/node-kit/git"
import {
  AutomationRunSchema,
  AutomationSchema,
  type BotHomeResult,
  DaemonEventEnvelopeSchema,
  DecisionGateSchema,
  isProjectWorkspace,
  MemoryEntrySchema,
  type PluginRuntimeHealth,
  type TurnEventsPage,
  WorkTodoSchema,
} from "@heph/protocol"
import { type HephStore, openStore } from "@heph/store"
import type { Context } from "cordis"
import { afterEach, describe, expect, it, vi } from "vitest"
import { WebSocket, WebSocketServer } from "ws"
import { z } from "zod"
import { seedLocalSessions } from "../../../tests/session-fixtures.js"
import { parseCliArgs, resolveEnabledPlugins } from "./cli.js"
import { CORE_PLUGIN_IDS, type DaemonHandle, startDaemon } from "./index.js"
import {
  resolveNativeClientEntry,
  resolvePluginComponent,
} from "./plugin-resolver.js"

import { containedPath } from "./workspace-files.js"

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
    expect(asset.headers.get("content-type")).toBe(
      "text/javascript; charset=utf-8",
    )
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

  it("fences workbench.snapshot at the latest committed event and scopes hydration", async () => {
    const daemon = await startTestDaemon()
    const { store } = daemon
    const { daemonInstanceId } = (await rpc(daemon, "daemon.health")) as {
      daemonInstanceId: string
    }
    expect(await rpc(daemon, "workbench.snapshot")).toMatchObject({
      daemonInstanceId,
      snapshotSeq: 0,
      workspaces: [],
    })
    let snapshotSeq = 0
    const unsubscribe = store.events.subscribe((event) => {
      snapshotSeq = event.seq
    })
    const { workspaceId, threadId } = createGraph(store)
    const agent = store.agents.listByWorkspace(workspaceId)[0]
    const session = store.memberSessions.upsert({
      threadId,
      agentProfileId: agent.id,
      status: "running",
    })
    const message = store.messages.append({
      threadId,
      authorType: "human",
      authorLabel: "me",
      body: "hello",
    })
    const artifact = store.artifacts.attach({
      workspaceId,
      threadId,
      kind: "file",
      label: "demo",
      uri: "file:///demo",
    })
    const handoff = store.contextHandoffs.record({
      workspaceId,
      threadId,
      targetAgentProfileId: agent.id,
      strategy: "full_summary",
      coveredFromSeq: 0,
      coveredToSeq: 1,
      renderedText: "summary",
    })
    const start = () =>
      store.turns.start({ threadId, memberSessionId: session.id })
    const history = start()
    const text = store.turnEvents.append({
      turnId: history.id,
      kind: "text_delta",
      payload: "past",
    })
    store.turns.complete({ turnId: history.id })
    const logged = start()
    const thought = store.turnEvents.append({
      turnId: logged.id,
      kind: "thinking",
      payload: "thought",
    })
    store.turns.complete({ turnId: logged.id })
    const active = start()
    const live = store.turnEvents.append({
      turnId: active.id,
      kind: "text_delta",
      payload: "live",
    })
    const other = createGraph(store, "/tmp/other")
    for (const [id, owner] of [
      [threadId, agent.id],
      [other.threadId, store.agents.listByWorkspace(other.workspaceId)[0].id],
    ]) {
      store.deliveries.enqueue(id, {
        kind: "queue",
        requestId: "next",
        body: "send later",
      })
      store.orchestrator.dispatch({
        type: "acp.hold_changed",
        hold: {
          threadId: id,
          agentProfileId: owner,
          heldSince: "2026-12-29",
          handleId: `held-${id}`,
          backgroundTaskCount: 1,
        },
      })
    }
    store.gates.raise({
      ...other,
      kind: "permission",
      title: "allow?",
      payload: {},
    })
    unsubscribe()
    expect(snapshotSeq).toBeGreaterThan(0)
    expect(
      await rpc(daemon, "workbench.snapshot", { workspaceId }),
    ).toMatchObject({
      daemonInstanceId,
      snapshotSeq,
      workspaces: [{ id: workspaceId }],

      agentProfiles: [{ id: agent.id }],
      channels: [{ workspaceId }],
      threads: [{ id: threadId }],
      memberSessions: [{ id: session.id }],
      messages: [{ id: message.id }],
      messageDeliveries: [{ threadId, requestId: "next" }],
      activeHolds: [{ threadId, backgroundTaskCount: 1 }],
      turns: [{ id: history.id }, { id: logged.id }, { id: active.id }],
      turnEvents: [{ id: live.id }],
      turnEventSummaries: [
        { turnId: history.id, eventCount: 1, kinds: ["text_delta"] },
        { turnId: logged.id, eventCount: 1, kinds: ["thinking"] },
        { turnId: active.id, eventCount: 1, kinds: ["text_delta"] },
      ],
      artifacts: [{ id: artifact.id }],
      gates: [],
      worktrees: [],
      delegatedTasks: [],
      delegatedQuestions: [],
      contextHandoffs: [{ id: handoff.id }],
    })
    expect(
      await rpc(daemon, "workbench.snapshot", {
        includeHistoricalTurnEvents: true,
      }),
    ).toMatchObject({
      snapshotSeq,
      turnEvents: [{ id: text.id }, { id: thought.id }, { id: live.id }],
      gates: [{ workspaceId: other.workspaceId }],
    })
  })

  it("pages historical turns under a concurrent WAL writer without crossing threads", async () => {
    const dbPath = path.join(tmpDir("history-"), "db")
    const daemon = await startTestDaemon({ dbPath })
    const { store } = daemon
    const { workspaceId, threadId } = createGraph(store)
    const other = createGraph(store, "/tmp/another")
    const session = store.memberSessions.upsert({
      threadId,
      agentProfileId: store.agents.listByWorkspace(workspaceId)[0].id,
      status: "running",
    })
    const start = () =>
      store.turns.start({ threadId, memberSessionId: session.id })
    const first = start()
    const thought = store.turnEvents.append({
      turnId: first.id,
      kind: "thinking",
      payload: "思".repeat(50_000),
    })
    const tool = store.turnEvents.append({
      turnId: first.id,
      kind: "tool_call",
      payload: "查".repeat(50_000),
    })
    store.turns.complete({ turnId: first.id })
    const second = start()
    const diff = store.turnEvents.append({
      turnId: second.id,
      kind: "diff",
      payload: { path: "a" },
    })
    store.turns.complete({ turnId: second.id })
    const page = async (options = {}) =>
      (await rpc(daemon, "turn.getEvents", {
        threadId,
        ...options,
      })) as TurnEventsPage
    const writer = openStore(dbPath)
    store.db.exec("PRAGMA busy_timeout = 10")
    writer.db.exec("BEGIN IMMEDIATE")
    try {
      const snapshot = (await rpc(daemon, "workbench.snapshot")) as Pick<
        TurnEventsPage,
        "snapshotSeq" | "daemonInstanceId"
      >
      expect(snapshot).toMatchObject({
        turnEvents: [],
        turnEventSummaries: [
          {
            turnId: first.id,
            eventCount: 2,
            toolCount: 1,
            kinds: ["thinking", "tool_call"],
          },
          { turnId: second.id, eventCount: 1, toolCount: 0, kinds: ["diff"] },
        ],
      })
      const firstPage = await page()
      expect(firstPage).toMatchObject({
        daemonInstanceId: snapshot.daemonInstanceId,
        snapshotSeq: snapshot.snapshotSeq,
        events: [{ id: thought.id }],
        hasMore: true,
      })
      // A single indivisible event can exceed a custom byte budget.
      const oversized = await page({
        afterSequence: firstPage.nextAfterSequence,
        maxBytes: 100,
      })
      expect(oversized).toMatchObject({
        events: [{ id: tool.id }],
        hasMore: true,
      })
      expect(
        await page({ afterSequence: oversized.nextAfterSequence }),
      ).toMatchObject({
        events: [{ id: diff.id }],
        hasMore: false,
      })
      expect(await page({ maxBytes: 512 * 1024, limit: 1 })).toMatchObject({
        events: [{ id: thought.id }],
        hasMore: true,
      })
      expect(await page({ turnIds: [second.id] })).toMatchObject({
        events: [{ id: diff.id }],
        hasMore: false,
      })
      expect(
        await page({ turnIds: [first.id], threadId: other.threadId }),
      ).toMatchObject({
        events: [],
        hasMore: false,
      })
      expect(
        await rpcCall(daemon, "turn.getEvents", {
          threadId: other.threadId,
          afterSequence: firstPage.nextAfterSequence,
        }),
      ).toHaveProperty("error")
      expect(store.db.isTransaction).toBe(false)
      expect(
        await page({ afterSequence: firstPage.nextAfterSequence }),
      ).toMatchObject({
        events: [{ id: tool.id }, { id: diff.id }],
        hasMore: false,
      })
    } finally {
      writer.db.exec("ROLLBACK")
      writer.close()
    }
  })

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
    await rpc(daemon, "mcp.upsert", { id: "zotero", command: "custom" })
    expect(await rpc(daemon, "mcp.list")).toContainEqual(
      expect.objectContaining({
        id: "zotero",
        command: "custom",
        managed: true,
      }),
    )
    await rpc(daemon, "mcp.delete", { id: "zotero" })
    expect(await rpc(daemon, "mcp.list")).toContainEqual(
      expect.objectContaining({
        id: "zotero",
        command: "zotero-mcp",
        managed: false,
      }),
    )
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

it("keeps plugin positionals after boolean flags", () => {
  expect(
    parseCliArgs([
      "--allow-remote",
      "--help",
      "plugin",
      "add",
      "foo",
      "--no-enable",
    ]).positionals,
  ).toEqual(["plugin", "add", "foo"])
})

it("serves nested indexes and refuses escaped static links", async () => {
  const staticDir = tmpDir("ui-")
  mkdirSync(path.join(staticDir, "nested"))
  writeFileSync(path.join(staticDir, "nested/index.html"), "inside")
  symlinkSync(import.meta.filename, path.join(staticDir, "escaped"))
  const daemon = await startTestDaemon({ staticDir })
  expect(await (await fetch(`${daemon.url}/nested/`)).text()).toBe("inside")
  expect((await fetch(`${daemon.url}/escaped`)).status).toBe(404)
})

it("preserves UTF-8 and binary multipart content", async () => {
  const daemon = await startTestDaemon()
  const { workspaceId, threadId } = createGraph(daemon.store)
  const bytes = Buffer.from("a--boundaryZ\0尾")
  const result = await fetch(
    daemon.url +
      "/api/attachments?" +
      new URLSearchParams({ workspaceId, threadId, kind: "file" }),
    {
      method: "POST",
      headers: {
        authorization: "Bearer secret-tok",
        "content-type": "multipart/form-data; boundary=boundary",
      },
      body: Buffer.concat([
        Buffer.from(
          '--boundary\r\nContent-Disposition: form-data; name="label"\r\n\r\n测试\r\n--boundary\r\nContent-Disposition: form-data; name="file"; filename="数据.bin"\r\n\r\n',
        ),
        bytes,
        Buffer.from("\r\n--boundary--\r\n"),
      ]),
    },
  )
  expect(result.status).toBe(201)
  const artifact = (await result.json()) as { uri: string }
  expect(artifact).toMatchObject({
    label: "测试",
    metadata: { filename: "数据.bin" },
  })
  expect(readFileSync(fileURLToPath(artifact.uri))).toEqual(bytes)
})

it("rejects missing multipart files and malformed bodies", async () => {
  const daemon = await startTestDaemon()
  const { workspaceId, threadId } = createGraph(daemon.store)
  for (const body of [
    "invalid",
    '--b\r\nContent-Disposition: form-data; name="label"\r\n\r\nx\r\n--b--\r\n',
  ]) {
    expect(
      (
        await fetch(
          daemon.url +
            "/api/attachments?" +
            new URLSearchParams({
              workspaceId,
              threadId,
              kind: "file",
              label: "x",
            }),
          {
            method: "POST",
            headers: {
              authorization: "Bearer secret-tok",
              "content-type": "multipart/form-data; boundary=b",
            },
            body,
          },
        )
      ).status,
    ).toBe(400)
  }
})

it("cleans staged uploads when attach fails", async () => {
  const homeDir = tmpDir("upload-")
  const daemon = await startTestDaemon({ homeDir })
  vi.spyOn(daemon.ctx.artifacts, "attach").mockImplementationOnce(() => {
    throw new Error("failed")
  })
  const response = await fetch(
    `${daemon.url}/api/attachments?workspaceId=w&threadId=t&kind=file&label=x`,
    {
      method: "POST",
      headers: { authorization: "Bearer secret-tok" },
      body: "data",
    },
  )
  expect(response.status).toBe(500)
  expect(readdirSync(path.join(homeDir, "attachments"))).toEqual([])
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
    form.set("kind", "image")
    form.set("label", "photo")
    const png = Buffer.from("89504e470d0a1a0a", "hex")
    form.set("file", new Blob([png], { type: "image/png" }), "shot.png")
    const multipart = await fetch(`${daemon.url}/api/attachments`, {
      method: "POST",
      headers: { authorization: "Bearer secret-tok" },
      body: form,
    })
    expect(multipart.status).toBe(201)
    const photo = (await multipart.json()) as { uri: string }
    expect(photo.uri.endsWith(".png")).toBe(true)
    expect(daemon.ctx.artifacts.listByThread(threadId)).toContainEqual(
      expect.objectContaining({
        uri: photo.uri,
        metadata: expect.objectContaining({ mimeType: "image/png" }),
      }),
    )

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
  it.each(["registry", "override"])(
    "replays interrupted effects via %s after startup",
    async (mode) => {
      const dbPath = path.join(tmpDir("heph-replay-"), "state.db")
      const first = openStore(dbPath)
      const {
        effectIds: [id],
      } = first.orchestrator.dispatch({
        type: "workspace.create",
        name: "demo",
        rootPath: "/tmp/demo",
        effects: [{ lane: "worktree", kind: "cleanup", payload: {} }],
      })
      first.outbox.markDispatched(id)
      first.db.close()
      const seen: string[] = []
      const second = await startTestDaemon({
        dbPath,
        extraPatches: [writeExtraPatch("test/effects")],
        resolvePlugin: (id) =>
          id === "test/effects"
            ? (sub: Context) => {
                sub.effects.register("cleanup", (effect) => {
                  seen.push(`registry:${effect.id}`)
                })
              }
            : undefined,
        effectHandler:
          mode === "override"
            ? async (effect) => {
                seen.push(`override:${effect.id}`)
              }
            : undefined,
      })
      await second.stop()
      expect(seen).toEqual([`${mode}:${id}`])
    },
  )
  it("shares shutdown completion across concurrent callers", async () => {
    const daemon = await startTestDaemon()
    const first = daemon.stop()
    const second = daemon.stop()
    expect(second).toBe(first)
    await Promise.all([first, second])
    expect(() => daemon.store.db.prepare("SELECT 1")).toThrow()
  })

  it("lets an interrupted RPC finish reading SQLite before closing the store", async () => {
    const daemon = await startTestDaemon()
    const started = Promise.withResolvers<void>()
    const release = Promise.withResolvers<void>()
    const reads: unknown[] = []
    daemon.ctx.rpc.register({
      method: "test.inspect",
      handler: async () => {
        // Like a worktree inspection, re-check a cached statement after I/O.
        const statement = daemon.store.db.prepare("SELECT 1 AS ready")
        started.resolve()
        await release.promise
        reads.push(statement.get())
        return {}
      },
    })
    const request = rpcCall(daemon, "test.inspect")
    await started.promise
    const stopping = daemon.stop()
    try {
      await expect(request).rejects.toThrow()
    } finally {
      release.resolve()
    }
    await stopping
    expect(reads).toEqual([{ ready: 1 }])
    expect(daemon.store.db.isOpen).toBe(false)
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
        title: "orphaned approval",
        payload: {},
      })
      const independent = daemonA.store.gates.raise({
        workspaceId,
        threadId,
        kind: "question",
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
      expect(daemonB.store.gates.get(gate.id)?.status).toBe("cancelled")
      expect(daemonB.store.gates.get(independent.id)?.status).toBe("pending")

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

describe("Bot memory and suggestion RPCs", () => {
  it("round-trips scoped human memories and rejects forged authors", async () => {
    const daemon = await startTestDaemon()
    const { workspaceId } = createGraph(daemon.store)
    const bot = daemon.store.agents.create({ name: "Bot", providerId: "codex" })
    for (const target of [
      { scope: "bot", agentProfileId: bot.id },
      { scope: "project", workspaceId },
    ]) {
      const input = { ...target, title: "Language", body: "English" }
      const forged = await rpcCall(daemon, "memory.save", {
        ...input,
        createdBy: "agent",
      })
      expect(forged.error?.code).toBe(-32602)
      const entry = MemoryEntrySchema.parse(
        await rpc(daemon, "memory.save", input),
      )
      expect(entry).toMatchObject({ ...input, createdBy: "human" })
      const key = { id: entry.id }
      await rpc(daemon, "memory.save", { ...input, ...key, body: "Chinese" })
      await rpc(daemon, "memory.forget", key)
      expect(await rpc(daemon, "memory.list", target)).toEqual([])
      const history = { ...target, includeForgotten: true }
      expect(await rpc(daemon, "memory.list", history)).toMatchObject([
        { ...key, status: "forgotten", body: "Chinese" },
      ])
      await rpc(daemon, "memory.restore", key)
      expect(await rpc(daemon, "memory.list", target)).toMatchObject([
        { ...key, status: "active" },
      ])
      await rpc(daemon, "memory.forget", key)
      await rpc(daemon, "memory.delete", key)
      expect(await rpc(daemon, "memory.list", history)).toEqual([])
    }
  })

  it("lists suggestions without persisting expiry or publishing events", async () => {
    const daemon = await startTestDaemon()
    const bot = daemon.store.agents.create({ name: "Bot", providerId: "codex" })
    const item = daemon.store.botSuggestions.create({
      agentProfileId: bot.id,
      title: "Check tests",
      why: "Tests failed",
      ask: "Investigate failures",
    })
    const changes: string[] = []
    const unsubscribe = daemon.store.events.subscribe(({ type }) => {
      if (type === "bot_suggestion.upserted") changes.push(type)
    })
    const clock = vi
      .spyOn(Date, "now")
      .mockReturnValue(Date.now() + 73 * 3_600_000)
    try {
      expect(await rpc(daemon, "bot.suggestions.list")).toEqual([])
      expect(daemon.store.botSuggestions.get(item.id)).toEqual(item)
      expect(changes).toEqual([])
    } finally {
      clock.mockRestore()
      unsubscribe()
    }
  })

  it("keeps suggestions open on failed admission and rejects revoked projects", async () => {
    const daemon = await startTestDaemon()
    const { workspaceId } = createGraph(daemon.store)
    const bot = daemon.store.agents.create({ name: "Bot", providerId: "codex" })
    const agent = { agentId: bot.id }
    expect(await rpc(daemon, "bot.checkIn.status", agent)).toMatchObject({
      agentProfileId: bot.id,
      lastStatus: "idle",
    })
    const item = daemon.store.botSuggestions.create({
      agentProfileId: bot.id,
      title: "Check tests",
      why: "Tests failed",
      ask: "Investigate failures",
      targetWorkspaceId: workspaceId,
    })
    const key = { suggestionId: item.id }
    // This daemon has no channel plugin.
    expect(
      (await rpcCall(daemon, "bot.suggestions.start", key)).error,
    ).toBeDefined()
    expect(await rpc(daemon, "bot.suggestions.list")).toEqual([item])
    await rpc(daemon, "agent.update", {
      ...agent,
      botConfig: { projectAccess: "none" },
    })
    expect(
      (await rpcCall(daemon, "bot.suggestions.start", key)).error?.message,
    ).toContain("does not have access")
    expect(await rpc(daemon, "bot.suggestions.dismiss", key)).toMatchObject({
      id: item.id,
      status: "dismissed",
    })
    expect(await rpc(daemon, "bot.suggestions.list")).toEqual([])
    expect(
      await rpc(daemon, "bot.suggestions.list", { includeResolved: true }),
    ).toMatchObject([{ id: item.id, status: "dismissed" }])
  })
})

describe("automation, to-do and usage persistence RPCs", () => {
  it.each(["automations", "todos", "usage"])(
    "grants only the bundled %s plugin its persistence methods",
    async (name) => {
      const pluginsDir = tmpDir("bundled-")
      const id = `heph.${name}`
      const profilesDir = writeProfilesDir(
        "headless",
        `plugins:\n  "${id}":\n    enabled: true\n`,
      )
      for (const bundled of [true, false]) {
        const dir = path.join(bundled ? pluginsDir : tmpDir("external-"), name)
        mkdirSync(dir)
        writeFileSync(
          path.join(dir, "heph-plugin.json"),
          JSON.stringify({
            id,
            name,
            version: "1.0.0",
            kind: "host",
            apiVersion: 1,
            host: "index.mjs",
            permissions: ["rpc"],
          }),
        )
        writeFileSync(
          path.join(dir, "index.mjs"),
          `
        export default function (ctx) {
          ctx.rpc.register({
            method: "fixture.probe",
            handler: method => ctx.rpc.dispatch(method, {}),
          })
        }
      `,
        )
        const daemon = await startTestDaemon({
          pluginsDir,
          profilesDir: bundled
            ? profilesDir
            : writeProfilesDir(
                "headless",
                `plugins:\n  "${id}":\n    dir: "${dir}"\n    enabled: true\n`,
              ),
        })
        for (const method of [
          "automations.store.list",
          "todos.store.list",
          "usage.aggregate",
        ]) {
          const result = daemon.ctx.rpc.dispatch("fixture.probe", method)
          const owner =
            method === "usage.aggregate"
              ? "usage"
              : method.startsWith("todos.")
                ? "todos"
                : "automations"
          if (bundled && name === owner) {
            await expect(result).resolves.toBeDefined()
          } else {
            await expect(result).rejects.toThrow("not permitted")
          }
        }
      }
    },
  )

  async function expectInvalidation(
    daemon: DaemonHandle,
    type: "work_todo.changed" | "automation.changed",
    workspaceId: string,
    entityId: string,
    mutate: () => Promise<unknown>,
  ) {
    const ws = new WebSocket(`${daemon.url}/api/events`, {
      headers: { authorization: "Bearer secret-tok" },
    })
    try {
      await once(ws, "open")
      const [result, event] = await Promise.all([
        mutate(),
        waitForMessage(
          ws,
          (value) => DaemonEventEnvelopeSchema.parse(value).type === type,
        ),
      ])
      expect(event).toMatchObject({ workspaceId, payload: { entityId } })
      return result
    } finally {
      ws.close()
    }
  }

  it("shares automation and run history across host dispatch and authenticated HTTP", async () => {
    const daemon = await startTestDaemon()
    const { workspaceId, threadId } = createGraph(daemon.store)
    const agentProfileId =
      daemon.store.agents.listByWorkspace(workspaceId)[0].id
    const automation = AutomationSchema.parse(
      await daemon.ctx.rpc.dispatch("automations.store.create", {
        workspaceId,
        agentProfileId,
        name: "Review",
        prompt: "Inspect changes",
        isolation: "worktree",
        enabled: true,
        scheduleKind: "manual",
      }),
    )
    const { id } = automation
    expect(await rpc(daemon, "automations.store.get", { id })).toEqual(
      automation,
    )
    expect(
      await rpc(daemon, "automations.store.list", { workspaceId }),
    ).toEqual([automation])
    expect(
      await rpc(daemon, "automations.store.update", {
        id,
        patch: { enabled: false },
      }),
    ).toMatchObject({ id, enabled: false })

    const run = AutomationRunSchema.parse(
      await expectInvalidation(
        daemon,
        "automation.changed",
        workspaceId,
        id,
        () =>
          rpc(daemon, "automations.store.createRun", {
            automationId: id,
            workspaceId,
            threadId,
            trigger: "manual",
            status: "running",
          }),
      ),
    )
    expect(
      await rpc(daemon, "automations.store.listRuns", {
        automationId: id,
        limit: 1,
      }),
    ).toEqual([run])
    expect(
      await rpc(daemon, "automations.store.listRuns", { active: true }),
    ).toEqual([run])
    expect(
      await rpc(daemon, "automations.store.findRunningByThread", { threadId }),
    ).toEqual(run)
    expect(
      await rpc(daemon, "automations.store.updateRun", {
        id: run.id,
        patch: { status: "failed", error: "missing context" },
      }),
    ).toMatchObject({ id: run.id, status: "failed", error: "missing context" })
    expect(
      await rpc(daemon, "automations.store.findRunningByThread", { threadId }),
    ).toBeNull()
    expect(await rpc(daemon, "automations.store.delete", { id })).toBe(true)
    expect(await rpc(daemon, "automations.store.get", { id })).toBeNull()
    expect(
      await rpc(daemon, "automations.store.listRuns", { automationId: id }),
    ).toEqual([])
  })

  it("filters to-dos and looks up a running to-do by thread", async () => {
    const daemon = await startTestDaemon()
    const { workspaceId, threadId } = createGraph(daemon.store)
    const todo = WorkTodoSchema.parse(
      await rpc(daemon, "todos.store.create", {
        workspaceId,
        title: "Review",
        agentProfileId: daemon.store.agents.listByWorkspace(workspaceId)[0].id,
        isolation: "shared",
        status: "backlog",
        priority: "normal",
      }),
    )
    const { id } = todo
    expect(todo).toMatchObject({
      assigneeKind: "agent",
      createdByKind: "human",
      prompt: "",
    })
    const input = {
      todoId: id,
      authorKind: "human",
      authorLabel: "Me",
      body: "Please inspect changes",
    }
    const note = await expectInvalidation(
      daemon,
      "work_todo.changed",
      workspaceId,
      id,
      () => rpc(daemon, "todos.store.addNote", input),
    )
    expect(note).toMatchObject(input)
    expect(await rpc(daemon, "todos.store.listNotes", { todoId: id })).toEqual([
      note,
    ])
    expect(
      await rpc(daemon, "todos.store.list", {
        workspaceId,
        assigneeKind: "human",
      }),
    ).toEqual([])
    expect(await rpc(daemon, "todos.store.get", { id })).toEqual(todo)
    expect(
      await rpc(daemon, "todos.store.list", { workspaceId, status: "backlog" }),
    ).toEqual([todo])
    const updated = await rpc(daemon, "todos.store.update", {
      id,
      patch: { status: "running", threadId },
    })
    expect(updated).toMatchObject({ id, status: "running", threadId })
    expect(
      await rpc(daemon, "todos.store.list", { status: "backlog" }),
    ).toEqual([])
    expect(
      await rpc(daemon, "todos.store.findRunningByThread", { threadId }),
    ).toEqual(updated)
    expect(await rpc(daemon, "todos.store.delete", { id })).toBe(true)
    expect(await rpc(daemon, "todos.store.get", { id })).toBeNull()
  })

  it("passes usage filters to the store and rejects malformed RPC inputs", async () => {
    const daemon = await startTestDaemon()
    const { workspaceId } = createGraph(daemon.store)
    const filter = { workspaceId, sinceIso: "2026-01-01T00:00:00Z" }
    const aggregate = vi.spyOn(daemon.store.usage, "aggregate")
    expect(await rpc(daemon, "usage.aggregate", filter)).toMatchObject({
      totals: { turnCount: 0 },
      byDay: [],
      byWorkspace: [],
      byAgent: [],
      topThreads: [],
    })
    expect(aggregate).toHaveBeenCalledWith(filter)
    for (const [method, params] of [
      ["usage.aggregate", { sinceIso: "yesterday" }],
      ["automations.store.create", {}],
      ["automations.store.update", { id: "a", patch: { workspaceId } }],
      ["automations.store.listRuns", { automationId: "a", limit: 0 }],
      ["automations.store.updateRun", { id: "r", patch: { status: "done" } }],
      ["todos.store.update", { id: "t", patch: { priority: "urgent" } }],
      ["todos.store.list", { status: "queued" }],
      ["todos.store.findRunningByThread", { threadId: "" }],
    ] as const) {
      expect(
        (await rpcCall(daemon, method, params)).error,
        method,
      ).toMatchObject({ code: -32602 })
    }
    expect(aggregate).toHaveBeenCalledTimes(1)
  })
})

function pluginFixture(
  dir: string,
  name: string,
  manifest: Record<string, unknown> = {},
) {
  mkdirSync(dir, { recursive: true })
  writeFileSync(
    path.join(dir, "package.json"),
    JSON.stringify({
      name,
      type: "module",
      version: "1.0.0",
      heph: {
        id: name,
        name,
        apiVersion: 1,
        version: "1.0.0",
        kind: "host",
        host: "index.js",
        ...manifest,
      },
    }),
  )
  return dir
}

describe("bundled profile assembly", () => {
  async function startBundled(
    profile: "desktop" | "web" | "headless",
    dbPath = ":memory:",
  ) {
    const homeDir = tmpDir("profile-home-")
    const profilesDir = defaultProfilesDir()
    return startTestDaemon({
      profile,
      profilesDir,
      homeDir,
      dbPath,
      baselinePlugins: Object.fromEntries(
        CORE_PLUGIN_IDS.map((id) => [id, { enabled: true }]),
      ),
      ...(await resolveEnabledPlugins(homeDir, profile, profilesDir)),
    })
  }

  it("broadcasts canonical engine identities and syncs persisted defaults", async () => {
    const daemon = await startBundled("headless")
    const id = "claude-code"
    const provider = { providerId: id }
    const identity = {
      ...provider,
      id: "engine:claude-code",
      workspaceId: null,
      kind: "engine",
      name: "Claude Code",
    }
    const defaults = {
      defaultModel: "sonnet",
      defaultConfigOptions: { effort: "high" },
      permissionPolicy: "readonly",
      hostToolsPolicy: "host",
    }
    await rpc(daemon, "acp.updateAgentConfig", {
      id,
      command: process.execPath,
      enabled: true,
    })
    expect(daemon.store.agents.get(identity.id)).toBeUndefined()
    const ws = new WebSocket(`${daemon.url}/api/events`, {
      headers: { authorization: "Bearer secret-tok" },
    })
    await once(ws, "open")
    try {
      const event = (type: string) =>
        waitForMessage(
          ws,
          (value) => DaemonEventEnvelopeSchema.parse(value).type === type,
        )
      const created = event("agent_profile.added")
      const agent = await rpc(daemon, "agent.ensureEngine", provider)
      expect(agent).toMatchObject({ ...identity, permissionPolicy: "ask" })
      expect(await created).toMatchObject({
        payload: { agentProfile: identity },
      })
      expect(await rpc(daemon, "agent.ensureEngine", provider)).toEqual(agent)

      const updated = event("agent_profile.updated")
      expect(
        await rpc(daemon, "acp.updateAgentConfig", { id, ...defaults }),
      ).toMatchObject(defaults)
      const profile = { ...identity, ...defaults }
      expect(await updated).toMatchObject({
        payload: { agentProfile: profile },
      })
      expect(daemon.store.agents.get(identity.id)).toMatchObject(profile)
      expect(await rpc(daemon, "acp.probePresets")).toContainEqual(
        expect.objectContaining({ id, ...defaults }),
      )
      expect(await rpc(daemon, "workbench.snapshot")).toMatchObject({
        agentProfiles: [expect.objectContaining(profile)],
      })
      await rpc(daemon, "acp.updateAgentConfig", {
        id,
        defaultModel: null,
        defaultConfigOptions: {},
        enabled: false,
      })
      expect(daemon.store.agents.get(identity.id)?.defaultModel).toBeUndefined()
      expect(
        daemon.store.agents.get(identity.id)?.defaultConfigOptions,
      ).toBeUndefined()
      expect(
        (await rpcCall(daemon, "agent.ensureEngine", provider)).error?.message,
      ).toContain("unavailable")
    } finally {
      ws.close()
    }
  })

  it("imports disabled engines with their saved defaults and keeps clamped identities out of selectors", async () => {
    const daemon = await startBundled("headless")
    const { store, ctx } = daemon
    const { id: workspaceId } = store.workspaces.create({
      name: "Archive",
      rootPath: tmpDir("archive-"),
    })
    const providerId = "codex"
    await rpc(daemon, "acp.updateAgentConfig", {
      id: providerId,
      enabled: false,
      defaultModel: "archive-model",
      permissionPolicy: "accept_edits",
    })
    const delegate = store.agents.ensureEngine({
      workspaceId,
      providerId,
      permissionPolicy: "readonly",
    })
    const { channelId } = (await ctx.rpc.dispatch("thread.importTranscript", {
      workspaceId,
      providerId,
      title: "From disk",
      messages: [{ role: "assistant", body: "reply" }],
    })) as { channelId: string }
    expect(store.channels.get(channelId)?.leadAgentId).toBe("engine:codex")
    const engine = expect.objectContaining({
      id: "engine:codex",
      kind: "engine",
      defaultModel: "archive-model",
      permissionPolicy: "accept_edits",
    })
    expect(await rpc(daemon, "agent.list", { workspaceId })).toEqual([engine])
    expect(
      await rpc(daemon, "workbench.snapshot", { workspaceId }),
    ).toMatchObject({
      agentProfiles: expect.arrayContaining([
        engine,
        expect.objectContaining({
          id: delegate.id,
          name: "Codex",
          kind: "engine",
          providerId,
          permissionPolicy: "readonly",
        }),
      ]),
    })
  })

  it("uses custom engine labels and validates reasoning defaults before persistence", async () => {
    const daemon = await startBundled("headless")
    const id = "custom-runner"
    const defaults = {
      defaultModel: "m1",
      defaultConfigOptions: { reasoning_effort: "high" },
      permissionPolicy: "accept_edits",
      hostToolsPolicy: "agent",
    }
    await rpc(daemon, "acp.addCustomAgent", {
      id,
      command: process.execPath,
      label: "My Runner",
      ...defaults,
    })
    expect(
      (
        await rpcCall(daemon, "acp.updateAgentConfig", {
          id,
          defaultConfigOptions: { mode: "full_access" },
        })
      ).error,
    ).toBeDefined()
    expect(
      await rpc(daemon, "agent.ensureEngine", { providerId: id }),
    ).toMatchObject({
      ...defaults,
      id: "engine:custom-runner",
      kind: "engine",
      name: "My Runner",
    })
    await rpc(daemon, "acp.updateAgentConfig", {
      id,
      label: "Renamed",
      defaultModel: "m2",
    })
    expect(daemon.store.agents.get("engine:custom-runner")).toMatchObject({
      ...defaults,
      name: "Renamed",
      defaultModel: "m2",
    })
  })

  it("authenticates Git snapshots and watcher upgrades and confines Git RPCs", async () => {
    const daemon = await startBundled("web")
    const root = tmpDir("git-workspace-")
    await runGit(root, ["init", "-b", "main"])
    const scope = createGraph(daemon.store, root)
    const bytes = Buffer.from(
      "47494638396101000100800000000000ffffff2c000000000100010000020144003b",
      "hex",
    )
    writeFileSync(path.join(root, "sample.gif"), bytes)
    const snapshot = (await rpc(daemon, "worktree.diff", {
      ...scope,
      kind: "untracked",
    })) as { images: { handle: string }[] }
    const url = `${daemon.url}/api/git-image?side=after&handle=${snapshot.images[0].handle}`
    expect((await fetch(url)).status).toBe(401)
    const headers = { authorization: `Bearer ${daemon.token}` }
    const image = await fetch(url, { headers })
    expect(image.headers.get("content-type")).toBe("image/gif")
    expect(Buffer.from(await image.arrayBuffer())).toEqual(bytes)
    const wsUrl = `${daemon.url}/api/git/watch?workspaceId=${scope.workspaceId}`
    expect((await rawUpgrade(wsUrl)).status).toBe(401)
    const ws = new WebSocket(wsUrl, { headers })
    try {
      const [event] = await once(ws, "message")
      expect(JSON.parse(String(event))).toMatchObject({
        type: "git.ready",
        workspaceId: scope.workspaceId,
      })
    } finally {
      ws.terminate()
    }
    const elsewhere = tmpDir("unregistered-")
    await runGit(elsewhere, ["init"])
    for (const method of ["diff", "stage", "log", "stashList", "fetch"]) {
      const call = await rpcCall(daemon, `worktree.${method}`, {
        ...scope,
        worktreePath: elsewhere,
      })
      expect(call.error?.message).toContain("Git root does not match")
    }
    expect(
      (
        await rpcCall(daemon, "worktree.diff", {
          worktreePath: elsewhere,
          baseRef: "HEAD",
        })
      ).error,
    ).toBeDefined()
    writeFileSync(path.join(root, "hello.txt"), "Hello world")
    await rpc(daemon, "worktree.stage", { ...scope, paths: ["hello.txt"] })
    daemon.ctx.gitCredentials.register({
      id: "missing",
      resolve: async () => ({ kind: "error", code: "SECRET_UNAVAILABLE" }),
    })
    const clone = await rpcCall(daemon, "worktree.clone", {
      url: "https://example.invalid/team/repo.git",
      destination: path.join(root, "clone"),
      workspaceName: "test",
    })
    expect(clone.error).toMatchObject({ data: { code: "SECRET_UNAVAILABLE" } })
    const unavailable = await rpcCall(
      daemon,
      "worktree.generateCommitMessage",
      {
        ...scope,
        requestId: "draft",
        providerId: "missing-provider",
      },
    )
    expect(unavailable.error?.message).toContain(
      "ACP drafting preset unavailable",
    )
  })

  it("settles interrupted SQLite claims without replaying their prompts on boot", async () => {
    const dbPath = path.join(tmpDir("launch-recovery-"), "store.db")
    const seed = openStore(dbPath)
    const claims = (["provisioning", "dispatching", "running"] as const).map(
      (executionPhase, i) => {
        const { workspaceId, threadId } = createGraph(seed, `/tmp/demo-${i}`)
        const agentProfileId = seed.agents.listByWorkspace(workspaceId)[0].id
        const common = {
          workspaceId,
          agentProfileId,
          isolation: "shared" as const,
          prompt: "inspect",
        }
        const item = seed.automations.create({
          ...common,
          name: "inspect",
          scheduleKind: "manual",
          enabled: true,
          action: "enqueue_todo",
        })
        const binding = {
          threadId,
          executionPhase,
          executionAgentId: agentProfileId,
          status: "running" as const,
        }
        const runId = crypto.randomUUID()
        const run = seed.automationRuns.create({
          ...binding,
          workspaceId,
          automationId: item.id,
          trigger: "manual",
          executionAttemptId: runId,
          executionMessageId: runId,
        })
        const todo = seed.todos.create({
          ...common,
          title: "inspect",
          priority: "normal",
          status: "backlog",
        })
        const todoId = crypto.randomUUID()
        seed.todos.update(todo.id, {
          ...binding,
          executionAttemptId: todoId,
          executionMessageId: todoId,
        })
        return { run, todo, threadId, item }
      },
    )
    seed.db.close()
    const { store } = await startBundled("web", dbPath)
    for (const { run, todo, threadId, item } of claims) {
      expect(store.automationRuns.get(run.id)?.status).toBe("failed")
      expect(store.todos.get(todo.id)?.status).toBe("failed")
      expect(store.turns.listByThread(threadId)).toEqual([])
      expect(store.automations.get(item.id)?.action).toBe("enqueue_todo")
    }
  })

  it("settles a scheduled claim after a crash before launch without replay", async () => {
    const dbPath = path.join(tmpDir("scheduled-claim-"), "store.db")
    const first = await startTestDaemon({ dbPath })
    const { workspaceId } = createGraph(first.store)
    const scheduledFor = "2000-01-01T00:00:00.000Z"
    const nextRunAt = "2100-01-01T00:00:00.000Z"
    const { id } = first.store.automations.create({
      workspaceId,
      agentProfileId: first.store.agents.listByWorkspace(workspaceId)[0].id,
      isolation: "shared",
      prompt: "inspect",
      name: "inspect",
      action: "enqueue_todo",
      scheduleKind: "cron",
      cronExpr: "0 0 * * *",
      nextRunAt: scheduledFor,
      enabled: true,
    })
    const claim = { automationId: id, scheduledFor, nextRunAt }
    const method = "automations.store.claimScheduledRun"
    expect(await rpc(first, method, claim)).toMatchObject({
      automation: { nextRunAt },
      run: { status: "queued", executionPhase: "provisioning", scheduledFor },
    })
    await first.stop()
    const restarted = await startBundled("web", dbPath)
    expect(await rpc(restarted, method, claim)).toMatchObject({
      automation: { nextRunAt, lastStatus: "failed" },
      run: null,
    })
    expect(restarted.store.automationRuns.listByAutomation(id)).toMatchObject([
      { status: "failed", error: "Daemon stopped before launch", scheduledFor },
    ])
    expect(restarted.store.todos.list({ workspaceId })).toEqual([])
  })

  it("keeps a claimed automation resumable across restart and honors discard without replay", async () => {
    const dbPath = path.join(tmpDir("claimed-automation-"), "store.db")
    const seed = openStore(dbPath)
    const { workspaceId, threadId } = createGraph(seed)
    const agentProfileId = seed.agents.listByWorkspace(workspaceId)[0].id
    const item = seed.automations.create({
      workspaceId,
      agentProfileId,
      isolation: "shared",
      prompt: "inspect",
      name: "inspect",
      scheduleKind: "manual",
      enabled: true,
    })
    const attemptId = crypto.randomUUID()
    const run = seed.automationRuns.create({
      workspaceId,
      threadId,
      automationId: item.id,
      trigger: "manual",
      status: "running",
      executionPhase: "dispatching",
      executionAgentId: agentProfileId,
      executionAttemptId: attemptId,
      executionMessageId: attemptId,
    })
    seed.deliveries.enqueue(threadId, {
      kind: "queue",
      requestId: attemptId,
      messageId: attemptId,
      agentProfileId,
      body: item.prompt,
    })
    seed.deliveries.apply(threadId, { op: "claim" })
    seed.db.close()

    const first = await startBundled("web", dbPath)
    expect(first.store.deliveries.find(threadId, attemptId)?.status).toBe(
      "paused",
    )
    expect(first.store.automationRuns.get(run.id)?.status).toBe("queued")
    await rpc(first, "delivery.discard", { threadId })
    await first.stop()
    const { store } = await startBundled("web", dbPath)
    expect(store.automationRuns.get(run.id)?.status).toBe("cancelled")
    expect(store.automations.get(item.id)?.lastStatus).toBe("cancelled")
    expect(store.deliveries.list(threadId)).toHaveLength(1)
    expect(store.turns.listByThread(threadId)).toEqual([])
  })

  it("lists bundled metadata even when disabled at startup", async () => {
    const homeDir = tmpDir("profile-home-")
    const profilesDir = writeProfilesDir(
      "headless",
      "plugins: {heph.terminal: {enabled: false}}",
    )
    const daemon = await startTestDaemon({
      homeDir,
      profilesDir,
      ...(await resolveEnabledPlugins(homeDir, "headless", profilesDir)),
    })
    expect(await rpc(daemon, "plugin.list")).toMatchObject([
      {
        id: "heph.terminal",
        name: "Terminal",
        bundled: true,
        status: "disabled",
      },
    ])
  })

  it("lists localized metadata for core, bundled and external plugins", async () => {
    const daemon = await startBundled("desktop")
    const dir = tmpDir("local-plugin-")
    const external = {
      id: "sample",
      name: "Sample",
      nameZh: "示例",
      description: "Sample plugin.",
      descriptionZh: "示例插件。",
      version: "1.2.3",
      kind: "host",
      author: "Sample Author",
      homepage: "https://example.com/",
    }
    writeFileSync(
      path.join(dir, "heph-plugin.json"),
      JSON.stringify({ ...external, apiVersion: 1, host: "index.js" }),
    )
    await rpc(daemon, "plugin.install", { spec: `dir:${dir}`, noEnable: true })
    expect(await rpc(daemon, "plugin.list")).toEqual(
      expect.arrayContaining([
        expect.objectContaining(external),
        expect.objectContaining({
          id: "@core/worktree",
          name: "Git Worktree",
          nameZh: "Git Worktree",
          description:
            "Manages isolated Git worktrees, write locks, and checkpoints.",
          descriptionZh: "管理独立 Git Worktree 写隔离、路径写锁与检查点。",
          version: "2.0.0",
        }),
        expect.objectContaining({
          id: "heph.session-import",
          name: "Session Import",
          nameZh: "本地会话导入",
          description:
            "Scans and imports local Claude Code, Codex, OpenCode, and Antigravity sessions per project.",
          descriptionZh:
            "按项目路径扫描并导入本机 Claude Code、Codex、OpenCode 与 Antigravity 会话。",
          version: "2.0.0",
        }),
      ]),
    )
  })

  it.each(["headless", "web", "desktop"] as const)(
    "loads only the expected bundled plugins for %s",
    async (profile) => {
      const daemon = await startBundled(profile)
      const withUi = profile !== "headless"
      const clients = withUi
        ? ["heph.terminal", "heph.git-diff", "heph.files"]
        : []
      if (profile === "desktop")
        clients.push("heph.open-in", "heph.session-import")
      if (withUi) clients.push("heph.todos", "heph.automations", "heph.usage")
      for (const name of [
        "todo_list",
        "todo_get",
        "todo_create",
        "todo_start",
        "todo_add_note",
        "todo_update_status",
        "diff_list_annotations",
        "diff_resolve_annotation",
      ]) {
        const owner = name.startsWith("todo_") ? "heph.todos" : "heph.git-diff"
        expect(daemon.ctx.agentTools.get(name)?.pluginId, name).toBe(
          withUi ? owner : undefined,
        )
      }
      for (const method of [
        "sessionImport.scanProject",
        "sessionImport.importSelected",
      ]) {
        expect(daemon.ctx.rpc.has(method), method).toBe(profile === "desktop")
        if (profile !== "desktop")
          expect((await rpcCall(daemon, method)).error?.code).toBe(-32601)
      }
      const expected = [...CORE_PLUGIN_IDS, ...clients]
      if (withUi) expected.push("heph.skills")
      expect(daemon.ctx.plugins?.map(({ id }) => id).sort()).toEqual(
        [...expected].sort(),
      )
      for (const plugin of daemon.ctx.plugins ?? []) {
        expect(plugin).toMatchObject({ bundled: true, status: "active" })
      }
      for (const method of [
        "worktree.create",
        "worktree.status",
        "worktree.clone",
        "worktree.branches",
        "worktree.checkout",
        "worktree.createBranch",
        "worktree.remotes",
        "worktree.remove",
        "worktree.revertCheckpoint",
      ]) {
        expect(daemon.ctx.rpc.has(method), method).toBe(true)
      }
      for (const method of [
        "pty.open",
        "skills.list",
        "worktree.diff",
        "worktree.stage",
        "worktree.unstage",
        "worktree.discard",
        "worktree.commit",
        "worktree.push",
        "worktree.merge",
        "worktree.mergeBranch",
        "worktree.fetch",
        "worktree.pull",
        "worktree.stash",
        "worktree.stashList",
        "worktree.unstash",
        "worktree.log",
        "worktree.commitDiff",
        "worktree.generateCommitMessage",
        "worktree.generateChangeRequestText",
        "worktree.cancelGeneration",
      ]) {
        expect(daemon.ctx.rpc.has(method), method).toBe(withUi)
        if (!withUi)
          expect((await rpcCall(daemon, method)).error?.code).toBe(-32601)
      }
      expect(await rpc(daemon, "plugin.clientEntries")).toEqual(
        clients.map((id) => {
          const base = `/api/client-plugins/${id}/dist`
          return {
            id,
            url: `${base}/client.js`,
            styles: [`${base}/client.css`],
            permissions: expect.arrayContaining(["ui"]),
          }
        }),
      )
      const root = tmpDir("files-")
      writeFileSync(path.join(root, "notes.txt"), "hello")
      const { workspaceId } = createGraph(daemon.store, root)
      const file = { workspaceId, path: "notes.txt" }
      if (withUi) {
        expect(
          await rpc(daemon, "workspace.listDir", { workspaceId }),
        ).toMatchObject([{ path: file.path, kind: "file" }])
        expect(await rpc(daemon, "workspace.readFile", file)).toMatchObject({
          content: "hello",
        })
      } else {
        for (const method of [
          "workspace.listDir",
          "workspace.readFile",
          "workspace.listFiles",
        ]) {
          expect((await rpcCall(daemon, method, file)).error?.code).toBe(-32601)
        }
        const preview = await fetch(
          `${daemon.url}/api/workspace-file?${new URLSearchParams(file)}`,
          {
            headers: { authorization: `Bearer ${daemon.token}` },
          },
        )
        expect(preview.status).toBe(404)
      }
      const listApps = "workspace.listExternalApps"
      if (profile === "desktop") {
        expect(await rpc(daemon, listApps)).toMatchObject(
          ["finder", "terminal", "zed", "vscode", "cursor"].map((id) => ({
            id,
          })),
        )
      } else {
        expect((await rpcCall(daemon, listApps)).error?.code).toBe(-32601)
        expect(
          (await rpcCall(daemon, "workspace.openIn", file)).error?.code,
        ).toBe(-32601)
      }
    },
  )

  it("imports desktop sessions only for the selected project and tracks deletion", async () => {
    const daemon = await startBundled("desktop")
    const { store } = daemon
    const home = tmpDir("sessions-")
    const root = path.join(home, "repo")
    mkdirSync(root)
    const { workspaceId } = createGraph(store, root)
    const { paths, body, file, transcript } = seedLocalSessions(home, root)
    const wt = store.worktrees.create({
      workspaceId,
      repoPath: root,
      path: path.join(root, ".worktrees", "feature"),
      branch: "feature",
    })
    const subdir = path.join(wt.path, "src")
    mkdirSync(subdir, { recursive: true })
    writeFileSync(file, transcript.replaceAll(root, subdir))
    const input = { workspaceId, ...paths }
    type Item = {
      source: string
      locator: string
      externalSessionId: string
      status: string
    }
    async function scan() {
      const result = (await rpc(
        daemon,
        "sessionImport.scanProject",
        input,
      )) as { sessions: Item[] }
      return result.sessions
    }
    const items = await scan()
    expect(items.map((x) => x.source).sort()).toEqual([
      "antigravity",
      "claude",
      "codex",
      "opencode",
    ])
    expect(items.every((x) => x.status === "new")).toBe(true)
    const { imported } = (await rpc(daemon, "sessionImport.importSelected", {
      ...input,
      items,
    })) as {
      imported: { source: string; channelId: string; threadId: string }[]
    }
    const messages: Record<string, string[]> = {
      antigravity: ["Summarize the report", "Report summary"],
      claude: ["Draft a report", body],
      codex: ["Codex notes"],
      opencode: ["Explain this", "Explanation"],
    }
    expect(imported.map((x) => x.source).sort()).toEqual(Object.keys(messages))
    for (const { channelId, threadId, source } of imported) {
      const channel = store.channels.get(channelId)
      expect(channel).toMatchObject({ workspaceId })
      if (!channel) throw new Error("Missing imported channel")
      expect(store.threads.get(threadId)).toMatchObject({
        workspaceId,
        channelId,
      })
      if (source === "claude") {
        expect(store.threads.get(threadId)).toMatchObject({
          worktreeId: wt.id,
          repoPath: subdir,
        })
      }
      expect(store.messages.listByThread(threadId).map((m) => m.body)).toEqual(
        messages[source],
      )
      expect(
        store.memberSessions.getByThreadAgent(threadId, channel.leadAgentId)
          ?.acpSessionId,
      ).toBe(`${source}-id`)
    }
    const statuses = async () =>
      Object.fromEntries((await scan()).map((row) => [row.source, row.status]))
    const expected = {
      antigravity: "imported",
      claude: "imported",
      codex: "imported",
      opencode: "imported",
    }
    expect(await statuses()).toEqual(expected)
    const storage = daemon.ctx.storageFor("heph.session-import")
    expect(storage.readJson("imported-sessions")).toBeDefined()
    storage.delete("imported-sessions")
    expect(await statuses()).toEqual(expected)
    expect(
      await rpc(daemon, "sessionImport.importSelected", {
        ...input,
        items,
      }),
    ).toMatchObject({ imported: [], skipped: items.length, failed: [] })
    const { channelId, source } = imported[0]
    await rpc(daemon, "channel.delete", { channelId })
    expect(await statuses()).toEqual({ ...expected, [source]: "new" })
  })

  it("serves sandboxed workspace previews with byte ranges and confines paths", async () => {
    const daemon = await startBundled("web")
    const parent = tmpDir("preview-")
    const root = path.join(parent, "repo")
    mkdirSync(root)
    const { workspaceId } = createGraph(daemon.store, root)
    const svg = "<svg></svg>"
    writeFileSync(path.join(root, "icon.svg"), svg)
    const outside = path.join(parent, "private.svg")
    writeFileSync(outside, "private")
    symlinkSync(outside, path.join(root, "escape.svg"))
    const get = (name: string, range?: string) => {
      const query = new URLSearchParams({ workspaceId, path: name })
      return fetch(`${daemon.url}/api/workspace-file?${query}`, {
        headers: {
          authorization: `Bearer ${daemon.token}`,
          ...(range ? { range } : {}),
        },
      })
    }
    const full = await get("icon.svg")
    expect(full.status).toBe(200)
    expect(full.headers.get("accept-ranges")).toBe("bytes")
    expect(full.headers.get("x-content-type-options")).toBe("nosniff")
    expect(full.headers.get("content-security-policy")).toContain("sandbox")
    expect(await full.text()).toBe(svg)
    const partial = await get("icon.svg", "bytes=0-3")
    expect(partial.status).toBe(206)
    expect(partial.headers.get("content-range")).toBe(`bytes 0-3/${svg.length}`)
    expect(await partial.text()).toBe("<svg")
    const invalid = await get("icon.svg", "bytes=99-")
    expect(invalid.status).toBe(416)
    expect(invalid.headers.get("content-range")).toBe(`bytes */${svg.length}`)
    for (const name of [
      "../private.svg",
      "escape.svg",
      path.join(root, "icon.svg"),
    ]) {
      expect([400, 403]).toContain((await get(name)).status)
    }
  })
})

describe("daemon plugin management", () => {
  it.each([true, false])(
    "restricts Git execution to the bundled path (bundled=%s)",
    async (bundled) => {
      const homeDir = tmpDir("plugin-home-")
      const pluginsDir = tmpDir("bundled-")
      const id = "heph.git-diff"
      const dir = pluginFixture(
        path.join(
          bundled ? pluginsDir : path.join(homeDir, "plugins"),
          "git-diff",
        ),
        id,
      )
      writeFileSync(
        path.join(dir, "heph-plugin.json"),
        JSON.stringify({
          id,
          name: id,
          version: "1.0.0",
          kind: "host",
          apiVersion: 1,
          host: "index.js",
          permissions: ["rpc", "gitCredentials"],
        }),
      )
      writeFileSync(
        path.join(dir, "index.js"),
        `export default function(ctx) {
          ctx.gitCredentials.register({id:"probe", async resolve(){return {kind:"none"}}})
          ctx.rpc.register({method:"probe.capabilities",handler:()=>({
            credentials:Object.keys(ctx.gitCredentials),
            transport:typeof ctx.gitTransport?.run === "function"
          })})
        }`,
      )
      const daemon = await startTestDaemon({
        homeDir,
        pluginsDir,
        extraPatches: [writeExtraPatch(id)],
      })
      expect(await rpc(daemon, "probe.capabilities", {})).toEqual({
        credentials: ["register"],
        transport: bundled,
      })
    },
  )

  it.each([
    { bundled: true, permissions: [], allowed: true },
    { bundled: false, permissions: ["agentTools"], allowed: true },
    { bundled: false, permissions: ["rpc"], allowed: false },
  ])(
    "checks agent tool registration for bundled=$bundled permissions=$permissions",
    async ({ bundled, permissions, allowed }) => {
      const homeDir = tmpDir("plugin-home-")
      const pluginsDir = tmpDir("bundled-")
      const id = "probe"
      const dir = pluginFixture(
        path.join(bundled ? pluginsDir : path.join(homeDir, "plugins"), id),
        id,
        { permissions },
      )
      writeFileSync(
        path.join(dir, "index.js"),
        `export default function(ctx) {
      ctx.agentTools.register({name:"probe_read",pluginId:"spoof",description:"read",inputJsonSchema:{type:"object"},risk:"read",handler(){}})
    }`,
      )
      const daemon = await startTestDaemon({
        homeDir,
        pluginsDir,
        extraPatches: [writeExtraPatch(id)],
      })
      expect(daemon.ctx.agentTools.get("probe_read")?.pluginId).toBe(
        allowed ? id : undefined,
      )
      if (!allowed)
        expect(
          daemon.ctx.plugins?.find((plugin) => plugin.id === id)?.error,
        ).toContain('Permission "agentTools" required by plugin "probe"')
      await daemon.ctx.dispose()
      expect(daemon.ctx.agentTools.list()).toEqual([])
    },
  )

  it("does not discover another profile's private plugin revision by id", async () => {
    const homeDir = tmpDir("plugin-home-")
    const opts = { homeDir, workspaceDir: tmpDir("workspace-") }
    const dir = pluginFixture(
      path.join(homeDir, "plugins", ".revision-abc"),
      "widget",
    )
    writeFileSync(
      path.join(dir, "index.js"),
      "export default function widget() {}",
    )
    expect(await resolvePluginComponent("widget", opts)).toBeUndefined()
    expect(await resolvePluginComponent("widget", { ...opts, dir })).toBeTypeOf(
      "function",
    )
  })

  it("resolves explicit paths before workspace packages and scans managed package names", async () => {
    const homeDir = tmpDir("plugin-home-")
    const workspaceDir = tmpDir("workspace-")
    const id = "widget"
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
    expect(await resolvePluginComponent(id, { ...opts, dir })).toBeTypeOf(
      "function",
    )
  })

  it("rejects a stylesheet symlink outside the plugin", async () => {
    const homeDir = tmpDir("home-")
    const dir = pluginFixture(path.join(homeDir, "browser"), "browser", {
      host: undefined,
      kind: "ui",
      client: "client.js",
      styles: ["escape.css"],
    })
    writeFileSync(path.join(dir, "client.js"), "")
    const outside = path.join(homeDir, "private.css")
    writeFileSync(outside, "")
    symlinkSync(outside, path.join(dir, "escape.css"))
    await expect(
      resolvePluginComponent("browser", { homeDir, dir }),
    ).rejects.toThrow(/escape.css/)
  })

  it.each(["@core/unlisted", "@core/worktree"])(
    "requires a native manifest before loading untrusted %s",
    async (id) => {
      const workspaceDir = tmpDir("bundled-")
      const bundled = path.join(workspaceDir, path.basename(id))
      const dir = id === "@core/unlisted" ? bundled : tmpDir("external-")
      if (dir === bundled) mkdirSync(dir)
      else symlinkSync(dir, bundled)
      writeFileSync(
        path.join(dir, "package.json"),
        JSON.stringify({ name: id, main: "index.mjs" }),
      )
      writeFileSync(
        path.join(dir, "index.mjs"),
        "export default ctx => ctx.store.workspaces.list()",
      )
      await expect(
        resolvePluginComponent(id, { homeDir: tmpDir("home-"), workspaceDir }),
      ).rejects.toThrow("Missing native heph-plugin.json")
    },
  )

  it("allows heph.skills to resolve the workspace root from its sandbox", async () => {
    const pluginsDir = tmpDir("bundled-")
    const id = "heph.skills"
    const dir = pluginFixture(path.join(pluginsDir, id), id, {
      permissions: ["rpc"],
    })
    writeFileSync(
      path.join(dir, "index.js"),
      `export default ctx => {
      ctx.rpc.register({method: "skills.root", handler: params => ctx.rpc.dispatch("workspace.resolveRoot", params)})
    }`,
    )
    const daemon = await startTestDaemon({
      pluginsDir,
      extraPatches: [writeExtraPatch(id)],
    })
    const rootPath = tmpDir("workspace-")
    const { workspaceId } = createGraph(daemon.store, rootPath)
    expect(await rpc(daemon, "skills.root", { workspaceId })).toEqual({
      workspaceId,
      rootPath,
    })
  })

  it.each([
    [
      "ctx.http.register({method:'GET',path:'/bad',handler(){}})",
      'Permission "http" required by plugin "heph.probe"',
    ],
    ["ctx.store.workspaces.list()", "workspaces"],
    [
      'await ctx.rpc.dispatch("workspace.delete", {})',
      'RPC method "workspace.delete" is not permitted for plugin "heph.probe"',
    ],
    [
      'await ctx.rpc.dispatch("mcp.delete", {})',
      'RPC method "mcp.delete" is not permitted for plugin "heph.probe"',
    ],
    [
      'await ctx.commands.execute("example", {})',
      'Permission "commands" required by plugin "heph.probe"',
    ],
  ])(
    "restricts bundled manifest host access to %s",
    async (operation, reason) => {
      const pluginsDir = tmpDir("bundled-")
      const dir = path.join(pluginsDir, "probe")
      mkdirSync(dir)
      const id = "heph.probe"
      writeFileSync(
        path.join(dir, "heph-plugin.json"),
        JSON.stringify({
          apiVersion: 1,
          id,
          name: id,
          version: "1",
          kind: "host",
          host: "index.mjs",
          permissions: ["rpc"],
        }),
      )
      writeFileSync(
        path.join(dir, "index.mjs"),
        `export default {async apply(ctx){${operation}}}`,
      )
      const daemon = await startTestDaemon({
        pluginsDir,
        extraPatches: [writeExtraPatch(id)],
      })
      expect(await rpc(daemon, "plugin.list")).toContainEqual(
        expect.objectContaining({
          id,
          status: "error",
          error: expect.stringContaining(reason),
        }),
      )
    },
  )

  it("serves the supplied handle and closes it on every response and failure", async () => {
    const daemon = await startTestDaemon()
    const close = vi.fn(async () => {})
    const content = Buffer.from("sample")
    let failure = ""
    const fileHandle = {
      async stat() {
        if (failure === "stat") throw new Error("stat failed")
        return { size: content.length, isFile: () => true }
      },
      createReadStream({ start = 0, end = content.length - 1 } = {}) {
        if (failure === "create") throw new Error("create failed")
        if (failure === "stream") {
          return Readable.from(
            (async function* () {
              yield content.subarray(0, 1)
              throw new Error("read failed")
            })(),
          )
        }
        return Readable.from(content.subarray(start, end + 1))
      },
      close,
    }
    for (const method of ["GET", "HEAD"]) {
      daemon.ctx.http.register({
        method,
        path: "/handle",
        handler: () => ({ status: 200, fileHandle, filePath: "/missing" }),
      })
    }
    const request = (range?: string, method = "GET") =>
      fetch(`${daemon.url}/handle`, {
        method,
        headers: {
          authorization: `Bearer ${daemon.token}`,
          ...(range ? { range } : {}),
        },
      })
    for (const [range, method, status, body, length, contentRange] of [
      [undefined, "GET", 200, "sample", "6", null],
      ["bytes=1-3", "GET", 206, "amp", "3", "bytes 1-3/6"],
      ["bytes=-90", "GET", 206, "sample", "6", "bytes 0-5/6"],
      ["bytes=0-1,3-4", "GET", 416, "", "0", "bytes */6"],
      ["bytes=6-", "GET", 416, "", "0", "bytes */6"],
      [undefined, "HEAD", 200, "", "6", null],
    ] as const) {
      const response = await request(range, method)
      expect(response.status).toBe(status)
      expect(response.headers.get("accept-ranges")).toBe("bytes")
      expect(response.headers.get("content-length")).toBe(length)
      expect(response.headers.get("content-range")).toBe(contentRange)
      expect(await response.text()).toBe(body)
      await vi.waitFor(() => expect(close).toHaveBeenCalledTimes(1))
      close.mockClear()
    }
    failure = "stat"
    expect((await request()).status).toBe(500)
    expect(close).toHaveBeenCalledTimes(1)
    failure = "create"
    expect((await request()).status).toBe(500)
    expect(close).toHaveBeenCalledTimes(2)
    failure = "stream"
    await expect(
      request().then((response) => response.text()),
    ).rejects.toThrow()
    await vi.waitFor(() => expect(close).toHaveBeenCalledTimes(3))
  })

  it("streams plugin chunks and serves byte ranges from files", async () => {
    const daemon = await startTestDaemon()
    const filePath = path.join(tmpDir("files-"), "sample")
    writeFileSync(filePath, "0123456789")
    async function* chunks() {
      yield Buffer.from("first")
      yield Buffer.from("second")
    }
    daemon.ctx.http.register({
      method: "GET",
      path: "/chunks",
      handler: () => ({ status: 200, stream: chunks() }),
    })
    const headers = {
      "content-type": "text/plain",
      "cache-control": "no-store",
      "x-content-type-options": "nosniff",
    }
    daemon.ctx.http.register({
      method: "GET",
      path: "/file",
      handler: () => ({ status: 200, filePath, headers }),
    })
    const get = (url: string, range?: string) =>
      fetch(daemon.url + url, {
        headers: {
          authorization: `Bearer ${daemon.token}`,
          ...(range ? { range } : {}),
        },
      })
    expect(await (await get("/chunks")).text()).toBe("firstsecond")
    const full = await get("/file")
    expect(full.status).toBe(200)
    expect(full.headers.get("accept-ranges")).toBe("bytes")
    expect(await full.text()).toBe("0123456789")
    const partial = await get("/file", "bytes=2-5")
    expect(partial.status).toBe(206)
    expect(partial.headers.get("content-range")).toBe("bytes 2-5/10")
    expect(await partial.text()).toBe("2345")
    const invalid = await get("/file", "bytes=10-")
    expect(invalid.status).toBe(416)
    expect(invalid.headers.get("content-range")).toBe("bytes */10")
    expect(await invalid.text()).toBe("")
    for (const response of [full, partial, invalid]) {
      for (const [key, value] of Object.entries(headers)) {
        expect(response.headers.get(key)).toBe(value)
      }
    }
    rmSync(filePath)
    expect((await get("/file")).status).toBe(404)
    if (constants.O_NOFOLLOW) {
      const outside = path.join(tmpDir("outside-"), "secret")
      writeFileSync(outside, "private")
      symlinkSync(outside, filePath)
      expect((await get("/file")).status).toBe(403)
    }
  })

  it("closes the plugin stream when the client disconnects", async () => {
    const daemon = await startTestDaemon()
    const stream = new PassThrough()
    const closed = new Promise<void>((resolve) => stream.once("close", resolve))
    daemon.ctx.http.register({
      method: "GET",
      path: "/live",
      handler: () => ({ status: 200, stream }),
    })
    stream.write("first")
    const response = await fetch(`${daemon.url}/live`, {
      headers: { authorization: `Bearer ${daemon.token}` },
    })
    await response.body?.cancel()
    await closed
    expect(stream.destroyed).toBe(true)
  })

  it("rejects missing host entries even with a browser bundle", async () => {
    const homeDir = tmpDir("plugin-home-")
    const dir = pluginFixture(homeDir, "unbuilt", {
      host: "lib/index.js",
      client: "client.js",
    })
    writeFileSync(path.join(dir, "client.js"), "export default 1")
    await expect(
      resolvePluginComponent("unbuilt", { homeDir, dir }),
    ).rejects.toThrow(/unbuilt.*host entry.*lib\/index\.js.*build the plugin/)
  })

  it.each([
    { standalone: false, permissions: ["ui"] },
    { standalone: true, permissions: ["ui"] },
    { standalone: true, permissions: ["ui", "desktop.browser"] },
    {
      standalone: true,
      permissions: ["ui", "desktop.browser", "desktop.browser.inspect"],
    },
  ])(
    "serves a jailed native client with standalone=$standalone and $permissions",
    async ({ standalone, permissions }) => {
      const homeDir = tmpDir("plugin-home-")
      const id = "browser"
      const dir = pluginFixture(path.join(homeDir, "browser"), id, {
        kind: "ui",
        permissions: ["ui"],
        styles: ["style.css"],
        host: undefined,
        client: "client.js",
      })
      if (standalone)
        writeFileSync(
          path.join(dir, "heph-plugin.json"),
          JSON.stringify({
            apiVersion: 1,
            id,
            name: id,
            version: "1",
            kind: "hybrid",
            permissions,
            host: "host.js",
            styles: ["style.css"],
            client: "client.js",
          }),
        )
      writeFileSync(path.join(dir, "style.css"), "body{}")
      const clientFile = path.join(dir, "client.js")
      writeFileSync(clientFile, "export default 42")
      if (standalone) {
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
        styles: ["/api/client-plugins/browser/style.css"],
        permissions,
      })
      const headers = { authorization: `Bearer ${daemon.token}` }
      const css = await fetch(
        `${daemon.url}/api/client-plugins/browser/style.css`,
        { headers },
      )
      expect(css.headers.get("content-type")).toMatch(/^text\/css/)
      expect(await css.text()).toBe("body{}")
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
    },
  )

  it("exposes live dependency reports and healthy host-only plugins", async () => {
    const daemon = await startTestDaemon({
      extraPatches: [writeExtraPatch("extension")],
      resolvePlugin: () => () => {},
    })
    expect(await rpc(daemon, "plugin.list")).toMatchObject([
      {
        id: "extension",
        status: "active",
        health: {
          host: "active",
          client: "absent",
          hostOnly: true,
          missingServices: [],
          capabilityGaps: [],
          contributions: [],
        },
      },
    ])
    const health: Partial<PluginRuntimeHealth> = {
      host: "blocked",
      missingServices: ["search"],
      capabilityGaps: [{ side: "host", capability: "search" }],
    }
    daemon.ctx.reportPluginHealth("extension", health)
    expect(await rpc(daemon, "plugin.list")).toMatchObject([
      { id: "extension", status: "blocked", health },
    ])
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
        health: {
          host: "failed",
          error: expect.stringContaining("bad startup"),
        },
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
      daemonInstanceId: expect.any(String),
      pid: process.pid,
    })
    await restarted.promise
  })
})

describe("@heph/daemon persona & membership RPCs", () => {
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
      retainedWorktreeIds: [],
    })
    expect(daemon.store.threads.get(child.id)).toBeUndefined()
    expect(await rpc(daemon, "workspace.delete", { workspaceId })).toEqual({
      deletedWorkspaceId: workspaceId,
    })
    expect(daemon.store.threads.get(threadId)).toBeUndefined()
    expect(await rpc(daemon, "workspace.list")).toEqual([])
    expect(existsSync(marker)).toBe(true)
  })

  it("leaves skills.list to the skills plugin", async () => {
    const daemon = await startTestDaemon()
    expect((await rpcCall(daemon, "skills.list")).error?.code).toBe(-32601)
  })

  it("persists one private Bot Home, side chats and pin state across restarts", async () => {
    const homeDir = tmpDir("heph-bot-")
    const options = { homeDir, dbPath: path.join(homeDir, "state.db") }
    const daemon = await startTestDaemon(options)
    const botConfig = {
      codeWork: "workers",
      worker: {
        providerId: "codex",
        model: "gpt-5",
        configOptions: { effort: "high" },
        permissionPolicy: "ask",
      },
    }
    const bot = (await rpc(daemon, "agent.create", {
      name: "Planner",
      providerId: "claude-code",
      botConfig,
    })) as { id: string }
    const input = { agentId: bot.id }
    const events: string[] = []
    const unsubscribe = daemon.store.events.subscribe((event) => {
      events.push(event.type)
    })
    const home = (await rpc(daemon, "bot.openHome", input)) as BotHomeResult
    const rootPath = path.join(homeDir, "bots", bot.id)
    expect(statSync(rootPath).mode & 0o777).toBe(0o700)
    expect(home.workspace).toMatchObject({
      kind: "bot_home",
      botAgentId: bot.id,
      name: "Planner",
      rootPath,
    })
    expect(home.channel).toMatchObject({
      kind: "dm",
      workspaceId: home.workspace.id,
      leadAgentId: bot.id,
      memberAgentIds: [bot.id],
    })
    expect(home.thread).toMatchObject({
      channelId: home.channel.id,
      title: "Planner",
    })
    expect(home.threads).toEqual([home.thread])
    expect(await rpc(daemon, "bot.openHome", input)).toEqual(home)
    const side = (await rpc(daemon, "bot.newChat", {
      ...input,
      title: "Review",
    })) as BotHomeResult
    expect(side.thread.id).not.toBe(home.thread.id)
    expect(side.thread).toMatchObject({
      channelId: home.channel.id,
      title: "Review",
    })
    expect(side.thread.parentThreadId).toBeUndefined()
    const pinned = (await rpc(daemon, "agent.setPinned", {
      ...input,
      pinned: true,
    })) as { pinnedAt: string }
    expect(pinned.pinnedAt).toEqual(expect.any(String))
    unsubscribe()
    expect(events).toEqual([
      "workspace.created",
      "channel.created",
      "thread.created",
      "thread.created",
      "agent_profile.updated",
    ])
    await daemon.stop()

    const restarted = await startTestDaemon(options)
    expect(await rpc(restarted, "bot.openHome", input)).toEqual({
      ...home,
      threads: [home.thread, side.thread],
    })
    expect(await rpc(restarted, "workbench.snapshot")).toMatchObject({
      workspaces: [home.workspace],
      channels: [home.channel],
      threads: expect.arrayContaining([home.thread, side.thread]),
      agentProfiles: expect.arrayContaining([
        expect.objectContaining({
          id: bot.id,
          botConfig: {
            ...botConfig,
            projectAccess: "all",
            memoryEnabled: false,
          },
          pinnedAt: pinned.pinnedAt,
        }),
      ]),
    })
    expect(
      restarted.store.workspaces.list().filter(isProjectWorkspace),
    ).toEqual([])
    expect(
      await rpc(restarted, "agent.setPinned", {
        ...input,
        pinned: false,
      }),
    ).not.toHaveProperty("pinnedAt")
    await rpc(restarted, "agent.remove", input)
    expect(await rpc(restarted, "workbench.snapshot")).toMatchObject({
      workspaces: [],
      channels: [],
      threads: [],
    })
    expect(restarted.store.sql("PRAGMA foreign_key_check").all()).toEqual([])
  })

  it("validates Bot identity before creating directories and keeps failed opens atomic", async () => {
    const homeDir = tmpDir("heph-bot-")
    const daemon = await startTestDaemon({ homeDir })
    const bot = daemon.store.agents.create({ name: "Bot", providerId: "codex" })
    const engine = daemon.store.agents.ensureEngine({ providerId: "codex" })
    daemon.store.agents.archive(bot.id)
    for (const agentId of ["missing", engine.id, bot.id]) {
      for (const method of ["bot.openHome", "bot.newChat"]) {
        expect(
          (await rpcCall(daemon, method, { agentId })).error?.message,
        ).toContain("active Bot")
      }
    }
    const botsPath = path.join(homeDir, "bots")
    expect(existsSync(botsPath)).toBe(false)
    daemon.store.agents.unarchive(bot.id)
    writeFileSync(botsPath, "blocked")
    expect(
      (await rpcCall(daemon, "bot.openHome", { agentId: bot.id })).error,
    ).toBeDefined()
    expect(daemon.store.workspaces.list()).toEqual([])
  })

  it("removes unused profiles and protects channel members", async () => {
    const daemon = await startTestDaemon()
    const { workspaceId } = createGraph(daemon.store)
    const [channel] = daemon.store.channels.listByWorkspace(workspaceId)
    const lead = channel.leadAgentId
    const blocked = await rpcCall(daemon, "agent.remove", { agentId: lead })
    expect(blocked.error?.message).toContain("referenced")
    expect(daemon.store.channels.get(channel.id)?.leadAgentId).toBe(lead)

    const profile = (await rpc(daemon, "agent.create", {
      name: "Disposable",
      providerId: "codex",
    })) as { id: string }
    await rpc(daemon, "agent.remove", { agentId: profile.id })
    expect(daemon.store.agents.get(profile.id)).toBeUndefined()
  })

  it("round-trips global agents, persona lifecycle, workspace.update and channel membership", async () => {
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

    const reviewer = (await rpc(daemon, "agent.create", {
      name: "Reviewer",
      providerId: "codex",
      defaultModel: "m1",
    })) as { id: string }
    expect(await rpc(daemon, "agent.list", {})).toContainEqual(
      expect.objectContaining({ id: reviewer.id, defaultModel: "m1" }),
    )
    const origin = {
      kind: "automation",
      sourceId: "schedule",
      attemptId: "attempt",
    }
    const channel = (await rpc(daemon, "channel.create", {
      workspaceId,
      leadAgentId: reviewer.id,
      memberAgentIds: [reviewer.id],
      kind: "dm",
      name: "run",
      origin,
    })) as { id: string }
    const thread = (await rpc(daemon, "thread.create", {
      workspaceId,
      channelId: channel.id,
      origin,
    })) as { id: string }
    for (const [entity, id] of [
      ["thread", thread.id],
      ["channel", channel.id],
    ]) {
      const ref = { [`${entity}Id`]: id }
      expect(
        await rpc(daemon, `${entity}.setPinned`, { ...ref, pinned: true }),
      ).toMatchObject({ origin, pinnedAt: expect.any(String) })
      await rpc(daemon, `${entity}.markRead`, { ...ref, lastReadSeq: 12 })
      expect(
        await rpc(daemon, `${entity}.markRead`, { ...ref, lastReadSeq: 4 }),
      ).toMatchObject({ lastReadSeq: 12 })
      expect(
        await rpc(daemon, `${entity}.setArchived`, { ...ref, archived: true }),
      ).toMatchObject({ archivedAt: expect.any(String) })
    }
    expect(
      await rpc(daemon, "thread.rename", {
        threadId: thread.id,
        title: "Run #1",
      }),
    ).toMatchObject({ title: "Run #1" })
    // agent.create with explicit overrides
    const overridden = (await rpc(daemon, "agent.create", {
      workspaceId,
      providerId: "codex",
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
      agentId: reviewer.id,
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
    expect(updatedAgent.id).toBe(reviewer.id)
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
      agentId: reviewer.id,
    })) as { memberAgentIds: string[]; leadAgentId: string }
    expect(afterAdd.memberAgentIds).toContain(reviewer.id)

    const afterReassign = (await rpc(daemon, "channel.reassignLead", {
      channelId,
      leadAgentId: reviewer.id,
    })) as { leadAgentId: string }
    expect(afterReassign.leadAgentId).toBe(reviewer.id)

    const removeLeadErr = await rpcCall(daemon, "channel.removeMember", {
      channelId,
      agentId: reviewer.id,
    })
    expect(removeLeadErr.error).toBeDefined()

    const afterRemove = (await rpc(daemon, "channel.removeMember", {
      channelId,
      agentId: initialAgentId,
    })) as { memberAgentIds: string[]; leadAgentId: string }
    expect(afterRemove.memberAgentIds).not.toContain(initialAgentId)
    expect(afterRemove.leadAgentId).toBe(reviewer.id)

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
      reviewer.id,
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

    await rpc(daemon, "agent.unarchive", { agentId: overridden.id })
    expect(daemon.store.agents.get(overridden.id)?.archivedAt).toBeUndefined()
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

describe("@heph/daemon workspace.resolveRoot & fs.listDirs", () => {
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

  it("workspace.resolveRoot selects the active thread worktree", async () => {
    const daemon = await startTestDaemon()
    const rootPath = tmpDir("workspace-")
    const { workspaceId, threadId } = createGraph(daemon.store, rootPath)
    const wt = daemon.store.worktrees.create({
      workspaceId,
      repoPath: rootPath,
      path: tmpDir("worktree-"),
      branch: "test",
      baseRef: "branch-point",
    })
    daemon.store.threads.bindWorktree(threadId, wt.id)
    const method = "workspace.resolveRoot"
    expect(await rpc(daemon, method, { workspaceId })).toEqual({
      workspaceId,
      rootPath,
    })
    expect(await rpc(daemon, method, { workspaceId, threadId })).toEqual({
      workspaceId,
      threadId,
      rootPath: wt.path,
      worktreeId: wt.id,
      baseRef: "branch-point",
    })
    expect(await rpc(daemon, method, { worktreePath: wt.path })).toEqual({
      workspaceId,
      rootPath: wt.path,
      worktreeId: wt.id,
      baseRef: "branch-point",
    })
    expect(await rpc(daemon, method, { worktreePath: rootPath })).toEqual({
      workspaceId,
      rootPath,
    })
    expect(
      await rpc(daemon, method, { worktreePath: path.join(rootPath, "other") }),
    ).toBeNull()
    const agent = daemon.store.agents.listByWorkspace(workspaceId)[0]
    const session = daemon.store.memberSessions.upsert({
      threadId,
      agentProfileId: agent.id,
    })
    const turn = daemon.store.turns.start({
      threadId,
      memberSessionId: session.id,
    })
    expect(await rpc(daemon, method, { workspaceId, threadId })).toMatchObject({
      activeWriter: true,
    })
    expect(await rpc(daemon, method, { worktreePath: wt.path })).toMatchObject({
      activeWriter: true,
    })
    expect(await rpc(daemon, method, { workspaceId })).not.toHaveProperty(
      "activeWriter",
    )
    daemon.store.turns.cancel(turn.id)
    daemon.store.worktrees.remove(wt.id)
    expect(await rpc(daemon, method, { worktreePath: wt.path })).toBeNull()
    expect(await rpc(daemon, method, { workspaceId, threadId })).toEqual({
      workspaceId,
      threadId,
      rootPath,
    })
    expect(
      (await rpcCall(daemon, method, { workspaceId: "missing" })).error
        ?.message,
    ).toMatch(/workspace missing not found/)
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

    expect(daemon.ctx.daemonEndpoint).toMatchObject({
      daemonUrl: `http://127.0.0.1:${daemon.port}`,
      daemonToken: daemon.token,
    })
    const seen = await rpc(daemon, "probe.endpoint", {})
    expect(daemon.ctx.daemonEndpoint).toMatchObject(seen as object)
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

  const bundled = {
    id: "heph-official",
    name: "Heph Official Plugins",
    url: "https://raw.githubusercontent.com/heph-ie/heph-plugins/main/heph-catalog.json",
    bundled: true,
  }
  const entry = {
    id: "sample.palette",
    name: "Palette",
    nameZh: "调色板",
    descriptionZh: "示例主题",
    kind: "theme",
    version: "1.0.0",
    repo: "https://github.com/org/components",
    path: "plugins/palette",
    ref: "v1",
    license: "MIT",
    author: "Author",
    tags: ["theme"],
    permissions: ["ui"],
    previewColors: ["#ffffff"],
  }

  it("persists custom sources and protects bundled sources", async () => {
    const homeDir = tmpDir("catalog-")
    const options = { homeDir }
    const daemon = await startTestDaemon(options)
    expect(await rpc(daemon, "plugin.sources.list")).toEqual([bundled])
    expect(
      (await rpcCall(daemon, "plugin.sources.remove", { id: bundled.id }))
        .error,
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

  it("preserves v1 catalog metadata and checks each repository subdirectory independently", async () => {
    const requests: string[] = []
    const other = { ...entry, id: "sample.other", path: "plugins/other" }
    const future = { ...entry, id: "sample.future", apiVersion: 2 }
    const daemon = await startTestDaemon({
      fetchImpl: async (url) => {
        requests.push(String(url))
        if (String(url) === bundled.url)
          return Response.json({ version: 1, plugins: [entry, other, future] })
        const first = String(url).includes("/palette/")
        return Response.json({
          apiVersion: first ? 1 : 2,
          id: first ? entry.id : other.id,
          permissions: ["ui"],
          name: entry.name,
          version: entry.version,
          kind: "theme",
          themes: [
            {
              id: "night",
              label: "Night",
              appearance: "dark",
              path: "themes/night.json",
            },
          ],
        })
      },
    })
    const assessment = {
      level: "supported",
      recommendedSpec: "github:org/components/plugins/palette@v1",
    }
    expect(
      await rpc(daemon, "plugin.discover", { query: "调色板" }),
    ).toMatchObject({
      entries: expect.arrayContaining([
        expect.objectContaining({ ...entry, sourceId: bundled.id, assessment }),
        expect.objectContaining({
          id: future.id,
          assessment: { level: "unsupported" },
        }),
      ]),
      warnings: [],
    })
    expect(
      await rpc(daemon, "plugin.inspectRemote", {
        id: entry.id,
        repo: entry.repo,
      }),
    ).toMatchObject({ assessment: { ...assessment, permissions: ["ui"] } })
    expect(
      await rpc(daemon, "plugin.inspectRemote", { id: other.id }),
    ).toMatchObject({ assessment: { level: "unsupported" } })
    expect(
      await rpc(daemon, "plugin.discover", { query: other.id }),
    ).toMatchObject({ entries: [{ assessment: { level: "unsupported" } }] })
    expect(requests).toEqual([
      bundled.url,
      "https://raw.githubusercontent.com/org/components/v1/plugins/palette/heph-plugin.json",
      "https://raw.githubusercontent.com/org/components/v1/plugins/other/heph-plugin.json",
    ])
  })

  it("caches catalogs and npm manifests across restarts, refreshes hourly and warns when offline", async ({
    onTestFinished,
  }) => {
    const homeDir = tmpDir("catalog-")
    const now = Date.now()
    const clock = vi.spyOn(Date, "now").mockReturnValue(now)
    onTestFinished(() => {
      clock.mockRestore()
    })
    const npm = "@sample/widget"
    const metadata = {
      id: "sample.widget",
      name: "Widget",
      version: "2.0.0",
      kind: "host",
    }
    const requests: string[] = []
    let offline = false
    const options = {
      homeDir,
      fetchImpl: async (url: Parameters<typeof fetch>[0]) => {
        requests.push(String(url))
        if (offline) throw new Error("offline")
        if (String(url) === bundled.url)
          return Response.json({ version: 1, plugins: [{ ...metadata, npm }] })
        return Response.json({
          name: npm,
          version: metadata.version,
          heph: { ...metadata, apiVersion: 1, host: "./index.js" },
        })
      },
    }
    for (const [minutes, count] of [
      [0, 1],
      [59, 1],
      [60, 2],
      [61, 3],
    ]) {
      clock.mockReturnValue(now + minutes * 60000)
      offline = minutes === 61
      const daemon = await startTestDaemon(options)
      const warnings = offline ? [expect.any(String)] : []
      expect(
        await rpc(daemon, "plugin.discover", {
          query: "WID",
          category: "host",
          refresh: offline,
        }),
      ).toMatchObject({
        entries: [{ ...metadata, npm }],
        warnings,
      })
      expect(
        await rpc(daemon, "plugin.discover", { category: "theme" }),
      ).toMatchObject({ entries: [] })
      expect(
        await rpc(daemon, "plugin.inspectRemote", {
          id: metadata.id,
          refresh: offline,
        }),
      ).toMatchObject({
        manifestSummary: { name: npm, version: metadata.version },
        assessment: {
          level: "supported",
          recommendedSpec: "npm:@sample/widget@2.0.0",
        },
        ...(offline ? { warnings } : {}),
      })
      expect(requests).toHaveLength(count * 2)
      expect(requests.at(-1)).toBe(
        "https://registry.npmjs.org/%40sample%2Fwidget/latest",
      )
      await daemon.stop()
    }
  })

  it("keeps a valid custom catalog searchable when a source has an invalid version", async () => {
    const daemon = await startTestDaemon({
      fetchImpl: async (url) =>
        Response.json({
          version: String(url) === bundled.url ? 2 : 1,
          plugins: [entry],
        }),
    })
    await rpc(daemon, "plugin.sources.add", {
      name: "Custom",
      url: "https://example.org/feed",
    })
    expect(
      await rpc(daemon, "plugin.discover", { query: "示例" }),
    ).toMatchObject({
      entries: [{ ...entry, sourceName: "Custom" }],
      warnings: [expect.stringContaining(bundled.name)],
    })
  })

  it("checks both GitHub branches and refuses a package without native metadata", async () => {
    const urls: string[] = []
    const daemon = await startTestDaemon({
      fetchImpl: async (url) => {
        urls.push(String(url))
        if (String(url).endsWith("/master/package.json"))
          return Response.json({ name: "demo", exports: { ".": "./index.js" } })
        return new Response(null, { status: 404 })
      },
    })
    expect(
      await rpc(daemon, "plugin.inspectRemote", {
        repo: "https://github.com/example/demo",
      }),
    ).toMatchObject({
      manifestSummary: { name: "demo" },
      assessment: { level: "unsupported" },
    })
    expect(urls).toEqual(
      [
        "main/heph-plugin.json",
        "main/package.json",
        "master/heph-plugin.json",
        "master/package.json",
      ].map((file) => `https://raw.githubusercontent.com/example/demo/${file}`),
    )
  })
})

describe("native plugin runtime", () => {
  const declaration = {
    id: "night",
    appearance: "dark",
    label: "Night",
    path: "themes/night.json",
  }
  function themeFixture() {
    const dir = tmpDir("theme-")
    mkdirSync(path.join(dir, "themes"))
    writeFileSync(
      path.join(dir, "heph-plugin.json"),
      JSON.stringify({
        apiVersion: 1,
        id: "palette",
        name: "Palette",
        version: "1",
        kind: "theme",
        themes: [declaration],
      }),
    )
    const file = path.join(dir, declaration.path)
    const data = {
      schemaVersion: 1,
      id: "night",
      appearance: "dark",
      tokens: { "--bg-canvas": "#111" },
    }
    writeFileSync(file, JSON.stringify(data))
    return { dir, file, data }
  }
  it("broadcasts each theme change and updates both lists immediately", async () => {
    const { dir, data } = themeFixture()
    const daemon = await startTestDaemon()
    const ws = new WebSocket(`${daemon.url}/api/events`, {
      headers: { authorization: "Bearer secret-tok" },
    })
    await once(ws, "open")
    const id = "palette"
    for (const [method, params, active] of [
      ["plugin.install", { spec: `dir:${dir}` }, true],
      ["plugin.setEnabled", { id, enabled: false }, false],
      ["plugin.setEnabled", { id, enabled: true }, true],
      ["plugin.remove", { id }, false],
    ] as const) {
      const message = once(ws, "message")
      expect(await rpc(daemon, method, params)).toMatchObject({
        requiresRestart: false,
      })
      expect(JSON.parse(String((await message)[0]))).toEqual({
        type: "plugins.themesChanged",
      })
      expect(await rpc(daemon, "theme.list")).toEqual({
        themes: active
          ? [
              {
                id: "night",
                pluginId: id,
                appearance: "dark",
                label: "Night",
                tokens: data.tokens,
              },
            ]
          : [],
      })
      expect(await rpc(daemon, "plugin.list")).toMatchObject(
        method === "plugin.remove"
          ? []
          : [
              {
                id,
                status: active ? "active" : "disabled",
                pendingRestart: false,
                health: { contributions: active ? ["theme:night"] : [] },
              },
            ],
      )
    }
    ws.close()
  })
  it("installs a catalog subdirectory over RPC and rejects traversal before cloning", async () => {
    const { dir } = themeFixture()
    const bin = tmpDir("catalog-bin-")
    writeFileSync(
      path.join(bin, "git"),
      `#!/bin/sh
set -eu
test "$1 $2 $3 $4 $5 $6" = "clone --depth 1 --branch main https://github.com/org/themes.git"
mkdir -p "$7/plugins"
cp -R "$TEST_THEME_DIR" "$7/plugins/palette"
`,
      { mode: 0o755 },
    )
    vi.stubEnv("PATH", bin + path.delimiter + process.env.PATH)
    vi.stubEnv("TEST_THEME_DIR", dir)
    try {
      const daemon = await startTestDaemon()
      const input = { spec: "palette", repo: "org/themes", ref: "main" }
      expect(
        (
          await rpcCall(daemon, "plugin.install", {
            ...input,
            path: "../escape",
          })
        ).error,
      ).toBeDefined()
      expect(
        await rpc(daemon, "plugin.install", {
          ...input,
          path: "plugins/palette",
        }),
      ).toMatchObject({ id: "palette", requiresRestart: false })
      expect(await rpc(daemon, "theme.list")).toMatchObject({
        themes: [{ id: "night" }],
      })
    } finally {
      vi.unstubAllEnvs()
    }
  })
  it("restores installed themes on boot and removes them without stale entries", async () => {
    const { dir } = themeFixture()
    const homeDir = tmpDir("reboot-")
    const first = await startTestDaemon({ homeDir })
    await rpc(first, "plugin.install", { spec: dir })
    await first.stop()
    const next = await startTestDaemon({ homeDir })
    expect(await rpc(next, "theme.list")).toMatchObject({
      themes: [{ id: "night" }],
    })
    expect(await rpc(next, "plugin.remove", { id: "palette" })).toMatchObject({
      requiresRestart: false,
    })
    expect(await rpc(next, "plugin.list")).toEqual([])
    expect(await rpc(next, "theme.list")).toEqual({ themes: [] })
  })
  it("isolates unsafe, oversized and escaping theme files", async () => {
    const { dir, file, data } = themeFixture()
    const daemon = await startTestDaemon()
    await rpc(daemon, "plugin.install", { spec: `dir:${dir}` })
    for (const content of [
      JSON.stringify({
        ...data,
        tokens: { "--bg-canvas": "#fff; background:url(x)" },
      }),
      JSON.stringify({ ...data, tokens: { "--other": "#fff" } }),
      JSON.stringify(data) + " ".repeat(128 * 1024),
      null,
    ]) {
      if (content === null) {
        const outside = path.join(tmpDir("external-"), "night.json")
        writeFileSync(outside, JSON.stringify(data))
        rmSync(file)
        symlinkSync(outside, file)
      } else writeFileSync(file, content)
      expect(await rpc(daemon, "theme.list")).toEqual({ themes: [] })
      expect(await rpc(daemon, "plugin.list")).toMatchObject([
        { status: "error", health: { host: "failed" } },
      ])
    }
  })
  it("loads external SDK imports and reports invalid leftover folders", async () => {
    const homeDir = tmpDir("plugin-home-")
    const profilesDir = writeProfilesDir(
      "headless",
      `plugins: {sample: {dir: "${homeDir}/plugins/prefix/node_modules/sample"}, broken: {}}`,
    )
    const dir = pluginFixture(
      path.join(homeDir, "plugins", "prefix", "node_modules", "sample"),
      "sample",
      { permissions: ["rpc", "storage"] },
    )
    writeFileSync(
      path.join(dir, "index.js"),
      `import {defineHostPlugin} from "@heph/plugin-sdk/host"
    export default defineHostPlugin(ctx=>{ctx.rpc.register({method:"sample.dir",handler:async()=>ctx.storage.dataDir})})`,
    )
    mkdirSync(path.join(homeDir, "plugins", "broken"))
    mkdirSync(path.join(homeDir, "plugins", "orphan"))
    const daemon = await startTestDaemon({
      homeDir,
      profilesDir,
      ...(await resolveEnabledPlugins(homeDir, "headless", profilesDir)),
    })
    expect(await rpc(daemon, "sample.dir")).toBe(
      path.join(homeDir, "plugin-data", "sample"),
    )
    for (const id of ["broken", "orphan"])
      expect(await rpc(daemon, "plugin.list")).toContainEqual(
        expect.objectContaining({
          id,
          status: "error",
          error: expect.stringMatching(/manifest/i),
        }),
      )
  })
})

describe("daily driver RPCs", () => {
  it("distinguishes root access, nested paths and sibling prefixes", () => {
    const parent = tmpDir("paths-")
    const root = path.join(parent, "repo")
    const sibling = `${root}2`
    mkdirSync(root)
    mkdirSync(sibling)
    expect(() => containedPath(root, ".")).toThrow()
    expect(containedPath(root, ".", true)).toBe(realpathSync(root))
    expect(() => containedPath(root, sibling)).toThrow()
    expect(() => containedPath(root, "sub/../file")).toThrow("Invalid path")
  })

  it("searches stored messages within a workspace", async () => {
    const d = await startTestDaemon()
    const { workspaceId, threadId } = createGraph(d.store)
    d.store.messages.append({
      threadId,
      body: "find Needle",
      authorLabel: "you",
      authorType: "human",
    })
    expect(
      await rpc(d, "message.search", {
        query: "needle",
        workspaceId,
        limit: 1,
      }),
    ).toMatchObject({ hits: [{ workspaceId, threadId, sequence: 1 }] })
    expect(
      await rpc(d, "message.search", {
        query: "needle",
        workspaceId: "elsewhere",
      }),
    ).toEqual({ hits: [] })
    expect(
      (await rpcCall(d, "message.search", { query: 123 })).error,
    ).toBeDefined()
  })
  it("imports offline transcripts under canonical engines, ignoring roles and clamped delegates", async () => {
    const { store, ctx } = await startTestDaemon()
    const { id: workspaceId } = store.workspaces.create({
      name: "demo",
      rootPath: tmpDir("project-"),
    })
    store.agents.ensureEngine({
      workspaceId,
      providerId: "codex",
      permissionPolicy: "readonly",
    })
    const profile = { name: "codex", providerId: "codex" }
    const global = store.agents.create({
      ...profile,
      permissionPolicy: "full_access",
    })
    const local = store.agents.create({
      ...profile,
      workspaceId,
      systemPrompt: "Do other work",
    })
    const importSession = async (externalSessionId: string) => {
      const { channelId, threadId } = (await ctx.rpc.dispatch(
        "thread.importTranscript",
        {
          workspaceId,
          title: "History",
          providerId: "codex",
          externalSessionId,
          messages: [{ role: "assistant", body: "reply" }],
        },
      )) as { channelId: string; threadId: string }
      const leadId = store.channels.get(channelId)?.leadAgentId ?? ""
      expect(store.messages.listByThread(threadId)[0]?.agentProfileId).toBe(
        leadId,
      )
      expect(
        store.memberSessions.getByThreadAgent(threadId, leadId)?.acpSessionId,
      ).toBe(externalSessionId)
      return store.agents.get(leadId)
    }
    const first = await importSession("one")
    expect(first).toMatchObject({
      id: "engine:codex",
      workspaceId: null,
      name: "Codex",
      kind: "engine",
      providerId: "codex",
      permissionPolicy: "ask",
    })
    expect(first?.systemPrompt).toBeUndefined()
    expect([global.id, local.id]).not.toContain(first?.id)
    expect(await importSession("two")).toEqual(first)
    store.agents.update(local.id, { name: "z-local" })
    expect(await importSession("three")).toEqual(first)
  })
  it("blocks HTTP transcript imports and allows atomic imports via an authorized host", async () => {
    const pluginsDir = tmpDir("bundled-")
    const id = "heph.import-test"
    const dir = pluginFixture(path.join(pluginsDir, id), id, {
      permissions: ["rpc", "import"],
    })
    writeFileSync(
      path.join(dir, "index.js"),
      `export default ctx => {
        ctx.rpc.register({method: "test.import", handler: params =>
          ctx.rpc.dispatch("thread.importTranscript", params)})
        ctx.rpc.register({method: "test.sessions", handler: params =>
          ctx.rpc.dispatch("thread.listExternalSessions", params)})
      }`,
    )
    const d = await startTestDaemon({
      pluginsDir,
      extraPatches: [writeExtraPatch(id)],
    })
    const { store } = d
    const sequences: number[] = []
    const unsubscribe = store.events.subscribe((event) =>
      sequences.push(event.seq),
    )
    const rootPath = tmpDir("project-")
    const { id: workspaceId } = store.workspaces.create({
      name: "demo",
      rootPath,
    })
    const input = {
      workspaceId,
      providerId: "claude-code",
      title: "  History  ",
      messages: [
        { role: "user", body: "question" },
        { role: "assistant", body: "answer" },
      ],
      externalSessionId: "native-123",
    }
    expect((await rpcCall(d, "thread.importTranscript", input)).error).toEqual({
      code: -32601,
      message: "Method not found",
    })
    const method = "test.import"
    for (const invalid of [
      { repoPath: "relative" },
      { title: " " },
      { messages: [] },
      { extra: true },
      { messages: [{ ...input.messages[0], extra: true }] },
    ]) {
      expect(
        (await rpcCall(d, method, { ...input, ...invalid })).error,
      ).toBeDefined()
    }
    const workspaceSequence = sequences.at(-1) as number
    sequences.length = 0
    store.db.exec(`CREATE TEMP TRIGGER fail_import AFTER INSERT ON member_sessions
      WHEN NEW.acp_session_id = 'native-123'
      BEGIN SELECT RAISE(ABORT, 'session failure'); END`)
    expect((await rpcCall(d, method, input)).error).toBeDefined()
    expect(sequences).toEqual([])
    expect(store.agents.listByWorkspace(workspaceId)).toEqual([])
    expect(store.channels.listByWorkspace(workspaceId)).toEqual([])
    for (const table of ["threads", "messages", "member_sessions"]) {
      expect(store.db.prepare(`SELECT * FROM ${table}`).all()).toEqual([])
    }
    store.db.exec("DROP TRIGGER fail_import")
    const result = (await rpc(d, method, input)) as {
      channelId: string
      threadId: string
    }
    unsubscribe()
    expect(sequences[0]).toBe(workspaceSequence + 1)
    const { channelId, threadId } = result
    expect(result).toEqual({
      workspaceId,
      channelId,
      threadId,
      title: "History",
      importedMessages: 2,
    })
    expect(store.workspaces.get(workspaceId)?.rootPath).toBe(rootPath)
    const [lead] = store.agents.listByWorkspace(workspaceId)
    expect(lead).toMatchObject({
      providerId: input.providerId,
      permissionPolicy: "ask",
    })
    expect(store.channels.get(channelId)).toMatchObject({
      workspaceId,
      name: "History",
      leadAgentId: lead.id,
      memberAgentIds: [lead.id],
    })
    expect(store.threads.get(threadId)).toMatchObject({
      workspaceId,
      channelId,
      title: "History",
      repoPath: rootPath,
    })
    expect(store.messages.listByThread(threadId)).toMatchObject([
      {
        authorType: "human",
        authorLabel: "you",
        body: "question",
        sequence: 1,
      },
      {
        authorType: "agent",
        authorLabel: lead.name,
        agentProfileId: lead.id,
        body: "answer",
        sequence: 2,
      },
    ])
    expect(
      store.memberSessions.getByThreadAgent(threadId, lead.id),
    ).toMatchObject({
      acpSessionId: input.externalSessionId,
      status: "idle",
      lastSeenSequence: 2,
    })

    const list = () => rpc(d, "test.sessions", { workspaceId })
    expect(await list()).toEqual([
      {
        threadId,
        channelId,
        providerId: input.providerId,
        externalSessionId: input.externalSessionId,
      },
    ])
    expect(await rpc(d, method, { ...input, title: "Retry" })).toEqual({
      ...result,
      importedMessages: 0,
      alreadyImported: true,
    })
    expect(store.channels.listByWorkspace(workspaceId)).toHaveLength(1)
    expect(store.messages.listByThread(threadId)).toHaveLength(2)
    store.channels.delete(channelId)
    expect(await list()).toEqual([])

    const wt = store.worktrees.create({
      workspaceId,
      repoPath: rootPath,
      path: tmpDir("worktree-"),
      branch: "test",
    })
    const other = store.workspaces.create({
      name: "other",
      rootPath: tmpDir("other-"),
    })
    const worktreeInput = {
      ...input,
      worktreeId: wt.id,
      repoPath: path.join(wt.path, "subdir"),
    }
    expect(
      (await rpcCall(d, method, { ...worktreeInput, workspaceId: other.id }))
        .error?.message,
    ).toMatch(/worktree/)
    const restored = (await rpc(d, method, worktreeInput)) as {
      threadId: string
    }
    expect(restored.threadId).not.toBe(threadId)
    expect(store.threads.get(restored.threadId)).toMatchObject({
      worktreeId: wt.id,
      repoPath: worktreeInput.repoPath,
    })
    store.worktrees.remove(wt.id)
    expect(
      (
        await rpcCall(d, method, {
          ...worktreeInput,
          externalSessionId: "other",
        })
      ).error?.message,
    ).toMatch(/worktree/)
  })
})

describe("daemon ownership and capabilities", () => {
  it("keeps history cursors stable while fetching successive pages", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] })
    try {
      const daemon = await startTestDaemon()
      const { store } = daemon
      const { workspaceId, threadId } = createGraph(store)
      const session = store.memberSessions.upsert({
        threadId,
        agentProfileId: store.agents.listByWorkspace(workspaceId)[0].id,
        status: "running",
      })
      const { id } = store.turns.start({
        threadId,
        memberSessionId: session.id,
      })
      for (const text of ["a", "b", "c"])
        store.turnEvents.append({
          turnId: id,
          kind: "text_delta",
          payload: { text },
        })
      // Simulate a legacy turn settled before turn-end compaction existed.
      store.sql("UPDATE turns SET status='completed' WHERE id=?").run(id)
      vi.advanceTimersByTime(9_000)
      const page = (await daemon.ctx.rpc.dispatch("turn.getEvents", {
        threadId,
        limit: 2,
      })) as TurnEventsPage
      expect(page.hasMore).toBe(true)
      vi.advanceTimersByTime(2_000)
      expect(
        await daemon.ctx.rpc.dispatch("turn.getEvents", {
          threadId,
          afterSequence: page.nextAfterSequence,
        }),
      ).toMatchObject({
        events: [{ payload: { text: "c" } }],
        hasMore: false,
      })
      vi.advanceTimersByTime(8_000)
      expect(store.turnEvents.listByTurn(id)).toMatchObject([
        { payload: { text: "abc" } },
      ])
    } finally {
      vi.useRealTimers()
    }
  })

  it("defers idle maintenance during holds, drains in batches and cancels on stop", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] })
    try {
      const daemon = await startTestDaemon()
      const { store } = daemon
      store.db.exec(`CREATE TABLE reclaimable(bytes BLOB);
        INSERT INTO reclaimable VALUES(zeroblob(131072));
        DROP TABLE reclaimable;`)
      const pages = () =>
        Number(store.sql("PRAGMA freelist_count").get()?.freelist_count)
      store.sql("INSERT INTO runtime_holds VALUES ('hold','thread','{}')").run()
      store
        .sql(`WITH RECURSIVE ids(n) AS (
        VALUES(1) UNION ALL SELECT n+1 FROM ids WHERE n < 501
      ) INSERT INTO outbox_effects
        (id,lane,kind,payload,status,created_at,dispatched_at)
        SELECT n,'acp','test','{}','failed','2020-01-01','2020-01-01' FROM ids`)
        .run()
      const count = () =>
        store.sql("SELECT COUNT(*) AS n FROM outbox_effects").get()?.n
      const before = pages()
      expect(before).toBeGreaterThan(0)
      vi.advanceTimersByTime(10_000)
      expect(pages()).toBe(before)
      expect(count()).toBe(501)
      store.sql("DELETE FROM runtime_holds").run()
      vi.advanceTimersByTime(10_000)
      expect(count()).toBe(1)
      expect(pages()).toBe(0)
      vi.advanceTimersByTime(250)
      expect(count()).toBe(0)
      expect(vi.getTimerCount()).toBeGreaterThan(0)
      await daemon.stop()
      expect(vi.getTimerCount()).toBe(0)
    } finally {
      vi.useRealTimers()
    }
  })

  it("publishes the bound address before plugin readiness without admitting shutdown", async () => {
    const homeDir = tmpDir("heph-boot-")
    const release = Promise.withResolvers<void>()
    const boot = startTestDaemon({
      homeDir,
      extraPatches: [writeExtraPatch("slow")],
      resolvePlugin: () => () => release.promise,
    })
    const lock = () =>
      JSON.parse(readFileSync(path.join(homeDir, "daemon.lock"), "utf8"))
    try {
      await expect.poll(() => lock().port).toBeGreaterThan(0)
      const { url } = lock()
      const headers = { authorization: "Bearer secret-tok" }
      const response = await fetch(`${url}/api/health`, { headers })
      expect(response.status).toBe(503)
      expect(await response.json()).toMatchObject({
        status: "starting",
        ownerKind: "standalone",
        restartSafe: false,
      })
      const write = await fetch(`${url}/api/rpc`, {
        method: "POST",
        headers,
        body: JSON.stringify({
          id: "write",
          method: "workspace.create",
          params: { name: "early", rootPath: homeDir },
        }),
      })
      expect(await write.json()).toMatchObject({
        error: { code: -32000, message: "Daemon not ready" },
      })
      const control = await fetch(`${url}/api/rpc`, {
        method: "POST",
        headers,
        body: JSON.stringify({
          id: "stop",
          method: "daemon.shutdown",
          params: { force: true },
        }),
      })
      expect(await control.json()).toMatchObject({
        result: { ok: false, busy: true },
      })
    } finally {
      release.resolve()
    }
    const daemon = await boot
    expect(await rpc(daemon, "daemon.health")).toMatchObject({
      status: "ok",
      restartSafe: true,
    })
  })

  it("keeps control and recovery RPCs available during restart and reopens after failure", async () => {
    const restart = Promise.withResolvers<void>()
    const started = Promise.withResolvers<void>()
    const onRestart = vi.fn(() => {
      started.resolve()
      return restart.promise
    })
    const daemon = await startTestDaemon({ onRestart, logger: vi.fn() })
    const controls = ["channels.stopThread", "gate.resolve", "delivery.resume"]
    for (const method of controls)
      daemon.ctx.rpc.register({ method, handler: () => method })
    expect(await rpc(daemon, "daemon.restart")).toMatchObject({ ok: true })
    await started.promise
    expect(await rpc(daemon, "daemon.restart")).toMatchObject({ ok: true })
    expect(await rpc(daemon, "daemon.health")).toMatchObject({
      status: "stopping",
      restartSafe: false,
    })
    for (const method of controls)
      expect(await rpc(daemon, method)).toBe(method)
    expect(await rpcCall(daemon, "workspace.list")).toMatchObject({
      error: { code: -32000, message: "Daemon not ready" },
    })
    restart.reject(new Error("restart failed"))
    await expect
      .poll(() => rpc(daemon, "daemon.health"))
      .toMatchObject({
        status: "ok",
        restartSafe: true,
      })
    expect(await rpc(daemon, "workspace.list")).toEqual([])
    expect(onRestart).toHaveBeenCalledOnce()
  })

  it("reports live workload and refuses unsafe or misdirected shutdown", async () => {
    const homeDir = tmpDir("heph-shutdown-")
    const file = path.join(homeDir, "daemon.lock")
    const stopped = Promise.withResolvers<void>()
    const daemon = await startTestDaemon({
      homeDir,
      ownerKind: "desktop-managed",
      dbPath: path.join(homeDir, "state.db"),
      onShutdown: stopped.resolve,
    })
    const lock = JSON.parse(readFileSync(file, "utf8"))
    expect(lock).toMatchObject({
      ownerKind: "desktop-managed",
      port: daemon.port,
      url: daemon.url,
      protocolVersion: 2,
      processStartedAt: expect.any(Number),
    })
    const { store } = daemon
    expect(await rpc(daemon, "daemon.health")).toMatchObject({
      daemonInstanceId: lock.daemonInstanceId,
      ownerKind: lock.ownerKind,
      protocolVersion: lock.protocolVersion,
      appVersion: lock.appVersion,
      restartSafe: true,
    })
    expect(
      await rpc(daemon, "daemon.shutdown", {
        force: true,
        daemonInstanceId: "stale",
      }),
    ).toMatchObject({ ok: false, reason: "instance_mismatch" })
    const graph = createGraph(store)
    const { threadId, workspaceId } = graph
    const agentProfileId = store.agents.listByWorkspace(workspaceId)[0].id
    const session = store.memberSessions.upsert({
      threadId,
      agentProfileId,
      status: "running",
    })
    store.turns.start({ threadId, memberSessionId: session.id })
    store.gates.raise({
      ...graph,
      kind: "permission",
      title: "allow?",
      payload: {},
    })
    store.orchestrator.dispatch({
      type: "acp.hold_changed",
      hold: {
        threadId,
        agentProfileId,
        heldSince: "2026-12-29",
        handleId: "held",
        backgroundTaskCount: 1,
      },
    })
    const workload = {
      restartSafe: false,
      activeTurns: 1,
      waitingGates: 1,
      activeHolds: 1,
    }
    expect(await rpc(daemon, "daemon.shutdown")).toMatchObject({
      ok: false,
      busy: true,
      ...workload,
    })
    expect(await rpc(daemon, "daemon.health")).toMatchObject(workload)
    expect(
      await rpc(daemon, "daemon.shutdown", {
        force: true,
        daemonInstanceId: lock.daemonInstanceId,
      }),
    ).toEqual({
      ok: true,
      stopping: true,
      pid: process.pid,
      daemonInstanceId: lock.daemonInstanceId,
    })
    await stopped.promise
    expect(store.db.isOpen).toBe(false)
    expect(existsSync(file)).toBe(false)
  })

  it("closes RPC and turn admission synchronously after checking outstanding calls", async () => {
    const daemon = await startTestDaemon()
    const { store, ctx } = daemon
    const { threadId, workspaceId } = createGraph(store)
    const session = store.memberSessions.upsert({
      threadId,
      agentProfileId: store.agents.listByWorkspace(workspaceId)[0].id,
      status: "idle",
    })
    const release = Promise.withResolvers<void>()
    ctx.rpc.register({ method: "test.write", handler: () => release.promise })
    const pending = ctx.rpc.dispatch("test.write", {})
    expect(await rpc(daemon, "daemon.shutdown")).toMatchObject({
      ok: false,
      busy: true,
      activeWrites: 1,
    })
    release.resolve()
    await pending
    const shutdown = ctx.rpc.dispatch("daemon.shutdown", {})
    const rejected = ctx.rpc.dispatch("thread.create", {})
    expect(() =>
      store.turns.start({
        threadId,
        memberSessionId: session.id,
      }),
    ).toThrow(/shutting down/)
    await expect(rejected).rejects.toThrow(/shutting down/)
    await expect(shutdown).resolves.toMatchObject({ ok: true, stopping: true })
    await daemon.stop()
  })

  it("recovers a dead lock and releases it on bind failure", async () => {
    const homeDir = tmpDir("heph-stale-")
    const file = path.join(homeDir, "daemon.lock")
    writeFileSync(
      file,
      JSON.stringify({
        pid: 2147483647,
        daemonInstanceId: "dead",
        startedAt: 0,
      }),
    )
    const other = await startTestDaemon()
    await expect(
      startTestDaemon({ homeDir, port: other.port }),
    ).rejects.toMatchObject({ code: "EADDRINUSE" })
    expect(existsSync(file)).toBe(false)
    const daemon = await startTestDaemon({ homeDir })
    const replacement = JSON.stringify({
      pid: process.pid,
      daemonInstanceId: "replacement",
      startedAt: 1,
    })
    writeFileSync(file, replacement)
    await daemon.stop()
    expect(existsSync(file)).toBe(true)
  })
  it("rejects a competing boot before recovery touches a live turn", async () => {
    const homeDir = tmpDir("heph-lock-")
    const options = { homeDir, dbPath: path.join(homeDir, "state.db") }
    const daemon = await startTestDaemon(options)
    const { workspaceId, threadId } = createGraph(daemon.store)
    const session = daemon.store.memberSessions.upsert({
      threadId,
      agentProfileId: daemon.store.agents.listByWorkspace(workspaceId)[0].id,
      status: "running",
    })
    const turn = daemon.store.turns.start({
      threadId,
      memberSessionId: session.id,
    })
    await expect(startTestDaemon(options)).rejects.toMatchObject({
      name: "DaemonLockUnavailableError",
      owner: { pid: process.pid },
    })
    expect(daemon.store.turns.get(turn.id)?.status).toBe("running")
    const health = (await fetch(`${daemon.url}/api/health`, {
      headers: { authorization: `Bearer ${daemon.token}` },
    }).then((r) => r.json())) as {
      daemonInstanceId: string
      buildFingerprint: string
    }
    expect(health).toMatchObject({
      buildFingerprint: expect.stringMatching(/^[a-f0-9]{64}$/),
      pid: process.pid,
      daemonInstanceId: expect.any(String),
    })
    expect(await rpc(daemon, "daemon.info")).toMatchObject({
      buildFingerprint: health.buildFingerprint,
    })
    expect(await rpc(daemon, "system.info")).toMatchObject({
      pid: process.pid,
      daemonInstanceId: health.daemonInstanceId,
    })
    await daemon.stop()
    expect(existsSync(path.join(homeDir, "daemon.lock"))).toBe(false)
  })
  it("limits collaboration tokens to one session and endpoint", async () => {
    const daemon = await startTestDaemon()
    const invoke = vi.fn(() => "done")
    daemon.ctx.rpc.register({
      method: "collab.invoke",
      internal: true,
      handler: invoke,
    })
    const session = {
      threadId: "thread",
      agentProfileId: "agent",
      isSubagent: false,
      handleId: "original",
    }
    const token = daemon.ctx.daemonEndpoint?.mintCollabToken?.(session)
    const body = { ...session, tool: "send", params: {} }
    const post = (patch: object, route = "collab") =>
      fetch(`${daemon.url}/api/${route}`, {
        method: "POST",
        headers: { authorization: `Bearer ${token}` },
        body: JSON.stringify({ ...body, ...patch }),
      })
    expect(await (await post({})).json()).toEqual({ result: "done" })
    expect(invoke).toHaveBeenCalledWith(body)
    const discovery = { tools: [], instructions: "test policy" }
    const list = vi.fn(() => discovery)
    daemon.ctx.rpc.register({
      method: "collab.listTools",
      internal: true,
      handler: list,
    })
    expect(await (await post({ method: "collab.listTools" })).json()).toEqual({
      result: discovery,
    })
    expect(list).toHaveBeenCalledWith(session)
    expect(
      (await post({ method: "collab.listTools", threadId: "other" })).status,
    ).toBe(401)
    expect(list).toHaveBeenCalledTimes(1)
    for (const patch of [
      { threadId: "other" },
      { agentProfileId: "other" },
      { isSubagent: true },
      { handleId: "replacement" },
      { handleId: undefined },
    ])
      expect((await post(patch)).status).toBe(401)
    expect((await post({}, "rpc")).status).toBe(401)
    expect(invoke).toHaveBeenCalledTimes(1)
  })
  it("normalizes void and separates input errors from handler validation", async () => {
    const daemon = await startTestDaemon()
    daemon.ctx.rpc.register({ method: "test.void", handler: () => undefined })
    daemon.ctx.rpc.register({
      method: "test.invalid",
      inputSchema: z.object({}),
      handler: () => z.string().parse(1),
    })
    expect(await rpc(daemon, "test.void")).toBeNull()
    daemon.ctx.rpc.register({
      method: "test.validate",
      inputSchema: z.object({
        config: z.object({
          model: z.string().min(1, "Choose a model"),
        }),
      }),
      handler: () => null,
    })
    expect(
      (await rpcCall(daemon, "test.validate", { config: { model: "" } })).error,
    ).toMatchObject({
      code: -32602,
      message: expect.stringMatching(/config\.model.*Choose a model/),
    })
    expect((await rpcCall(daemon, "test.invalid", 1)).error?.code).toBe(-32602)
    expect((await rpcCall(daemon, "test.invalid")).error?.code).toBe(-32603)
  })
  it("broadcasts effective settings after persistence", async () => {
    const onSettingsChanged = vi.fn()
    const daemon = await startTestDaemon({ onSettingsChanged })
    const ws = new WebSocket(`${daemon.url.replace("http", "ws")}/api/events`, [
      daemon.token,
    ])
    await once(ws, "open")
    const event = once(ws, "message")
    const result = await rpc(daemon, "settings.update", { maxAutoHops: 3 })
    expect(onSettingsChanged).toHaveBeenCalledWith(
      expect.objectContaining({ maxAutoHops: 3 }),
    )
    expect(result).toMatchObject({
      maxAutoHops: 3,
      effectiveSettings: { maxAutoHops: 3 },
      restartRequired: [],
    })
    expect(JSON.parse(String((await event)[0]))).toMatchObject({
      type: "settings.updated",
      effectiveSettings: { maxAutoHops: 3 },
    })
    expect(await rpc(daemon, "settings.get")).toMatchObject({ maxAutoHops: 3 })
    const { workspaceId } = createGraph(daemon.store)
    const { id: leadAgentId } =
      daemon.store.agents.listByWorkspace(workspaceId)[0]
    expect(
      await rpc(daemon, "channel.create", {
        workspaceId,
        kind: "channel",
        name: "new",
        leadAgentId,
        memberAgentIds: [leadAgentId],
      }),
    ).toMatchObject({ maxAutoHops: 3 })
    ws.close()
  })
})
