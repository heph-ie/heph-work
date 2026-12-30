import { mkdtempSync, rmSync } from "node:fs"
import os from "node:os"
import path from "node:path"
import { type DaemonHandle, startDaemon } from "@heph/daemon"
import type { ArtifactRef, DecisionGate } from "@heph/protocol"
import { afterEach, describe, expect, it, vi } from "vitest"
import {
  DaemonAuthError,
  type DaemonEndpoint,
  DaemonRpcClient,
  RequestAbortedError,
  RpcCallError,
} from "./rpc-client.js"
import { createWorkbenchStores } from "./stores.js"

const tmpDirs: string[] = []
const daemons: DaemonHandle[] = []

afterEach(async () => {
  for (const daemon of daemons.splice(0)) {
    await daemon.stop()
  }
  for (const dir of tmpDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true })
  }
})

function tmpHomeDir(): string {
  const dir = mkdtempSync(path.join(os.tmpdir(), "heph-wbui-home-"))
  tmpDirs.push(dir)
  return dir
}

function isEaddrinuse(error: unknown): boolean {
  return (
    typeof error === "object" &&
    error !== null &&
    "code" in error &&
    (error as { code?: unknown }).code === "EADDRINUSE"
  )
}

/** Same-port rebinds can reject transiently; retry so CI never flakes. */
async function startTestDaemon(
  opts: Partial<Parameters<typeof startDaemon>[0]> = {},
): Promise<DaemonHandle> {
  const token = opts.token ?? `tok-${Math.random().toString(36).slice(2)}`
  let lastError: unknown
  for (let attempt = 0; attempt < 20; attempt += 1) {
    try {
      const daemon = await startDaemon({
        host: "127.0.0.1",
        port: opts.port ?? 0,
        token,
        dbPath: opts.dbPath ?? ":memory:",
        profile: opts.profile ?? "headless",
        homeDir: opts.homeDir ?? tmpHomeDir(),
      })
      daemons.push(daemon)
      return daemon
    } catch (error) {
      lastError = error
      if (!isEaddrinuse(error)) {
        throw error
      }
      await new Promise((resolve) => setTimeout(resolve, 100))
    }
  }
  throw lastError
}

function endpointOf(daemon: DaemonHandle, token?: string): DaemonEndpoint {
  return {
    url: daemon.url,
    token: token ?? daemon.token,
    label: "test",
  }
}

const FAST_BACKOFF = { baseMs: 60, maxMs: 400 }

function waitFor<T>(
  read: () => T | undefined | null | false,
  timeoutMs = 4000,
  what = "condition",
): Promise<T> {
  return new Promise((resolve, reject) => {
    const started = Date.now()
    const tick = () => {
      const value = read()
      if (value) {
        resolve(value)
        return
      }
      if (Date.now() - started > timeoutMs) {
        reject(new Error(`timeout waiting for ${what}`))
        return
      }
      setTimeout(tick, 25)
    }
    tick()
  })
}

async function delay(ms: number): Promise<void> {
  await new Promise((resolve) => setTimeout(resolve, ms))
}

function createGraph(daemon: DaemonHandle): {
  workspaceId: string
  threadId: string
  agentProfileId: string
} {
  const workspace = daemon.store.workspaces.create({
    name: "demo",
    rootPath: "/tmp/demo",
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
    name: "core",
    leadAgentId: agent.id,
    memberAgentIds: [agent.id],
  })
  const thread = daemon.store.threads.create({
    channelId: channel.id,
    workspaceId: workspace.id,
  })
  return {
    workspaceId: workspace.id,
    threadId: thread.id,
    agentProfileId: agent.id,
  }
}

function raiseGate(
  daemon: DaemonHandle,
  graph: { workspaceId: string; threadId: string },
  title: string,
): DecisionGate {
  return daemon.store.gates.raise({
    workspaceId: graph.workspaceId,
    threadId: graph.threadId,
    kind: "question",
    title,
    payload: {},
  })
}

describe("DaemonRpcClient against real startDaemon", () => {
  it("round-trips POST /api/rpc calls with Bearer auth", async () => {
    const daemon = await startTestDaemon()
    const client = new DaemonRpcClient({
      endpoint: endpointOf(daemon),
      backoff: FAST_BACKOFF,
    })
    const health = await client.call<{ status: string }>("daemon.health")
    expect(health.status).toBe("ok")
    await client.call("daemon.health", {})
    await client.close()
  })

  it("maps rpc error bodies and http failures to typed errors", async () => {
    const daemon = await startTestDaemon()
    const client = new DaemonRpcClient({
      endpoint: endpointOf(daemon),
      backoff: FAST_BACKOFF,
    })
    await expect(client.call("no.such_method")).rejects.toBeInstanceOf(
      RpcCallError,
    )
    const badAuth = new DaemonRpcClient({
      endpoint: endpointOf(daemon, "wrong-token"),
      backoff: FAST_BACKOFF,
    })
    await expect(badAuth.call("daemon.health")).rejects.toBeInstanceOf(
      DaemonAuthError,
    )
    await client.close()
    await badAuth.close()
  })

  it("delivers unsequenced theme invalidations without advancing the event cursor", async () => {
    const daemon = await startTestDaemon()
    const stores = createWorkbenchStores()
    const sockets: WebSocket[] = []
    vi.stubGlobal(
      "WebSocket",
      class extends WebSocket {
        constructor(url: string, protocols: string[]) {
          super(url, protocols)
          sockets.push(this)
        }
      },
    )
    const client = new DaemonRpcClient({
      endpoint: endpointOf(daemon),
      daemonStore: stores.daemon,
      onEnvelope: stores.applyEnvelope,
    })
    try {
      client.connect()
      await waitFor(
        () => (stores.daemon.getSnapshot().state === "online" ? true : null),
        4000,
        "online state",
      )
      const seq = client.getLastSeq()
      sockets[0]?.dispatchEvent(
        new MessageEvent("message", {
          data: JSON.stringify({ type: "plugins.themesChanged" }),
        }),
      )
      expect(stores.themeRevision.getSnapshot()).toBe(1)
      expect(client.getLastSeq()).toBe(seq)
    } finally {
      vi.unstubAllGlobals()
      await client.close()
    }
  })

  it("opens the event socket with the echoed token subprotocol and streams envelopes", async () => {
    const daemon = await startTestDaemon()
    const stores = createWorkbenchStores()
    const client = new DaemonRpcClient({
      endpoint: endpointOf(daemon),
      daemonStore: stores.daemon,
      onEnvelope: (envelope) => stores.applyEnvelope(envelope),
      backoff: FAST_BACKOFF,
    })
    client.connect()
    await waitFor(
      () => (stores.daemon.getSnapshot().state === "online" ? true : null),
      4000,
      "online state",
    )
    const connection = client.describeConnection()
    expect(connection?.protocol).toBe(daemon.token)
    expect(connection?.socketState).toBe("open")

    const events = vi.fn()
    const unsubscribe = client.subscribeEvents(events)
    const graph = createGraph(daemon)
    const gate = raiseGate(daemon, graph, "Approve launch?")
    await waitFor(
      () =>
        stores.gate.getSnapshot().some((g) => g.id === gate.id) ? true : null,
      4000,
      "gate envelope",
    )
    expect(events).toHaveBeenCalledWith(
      expect.objectContaining({ type: "workspace.created", seq: 1 }),
    )
    unsubscribe()
    // graph creation streamed 4 events; the gate is the 5th
    expect(client.getLastSeq()).toBe(5)
    expect(stores.daemon.getSnapshot().missedEvents).toBe(false)
    await client.close()
    expect(stores.daemon.getSnapshot().state).toBe("closed")
  })

  it("transitions to terminal auth_failed on a wrong token and stops reconnecting", async () => {
    const daemon = await startTestDaemon()
    const stores = createWorkbenchStores()
    const client = new DaemonRpcClient({
      endpoint: endpointOf(daemon, "wrong-token"),
      daemonStore: stores.daemon,
      backoff: FAST_BACKOFF,
    })
    client.connect()
    await waitFor(
      () => (stores.daemon.getSnapshot().state === "auth_failed" ? true : null),
      4000,
      "auth_failed state",
    )
    const probesAfterFailure = client
      .getProbeLog()
      .filter((url) => url === daemon.url).length
    expect(probesAfterFailure).toBe(1)
    await delay(400)
    expect(
      client.getProbeLog().filter((url) => url === daemon.url),
    ).toHaveLength(1)

    client.retry()
    await waitFor(
      () =>
        client.getProbeLog().filter((url) => url === daemon.url).length >= 2
          ? true
          : null,
      2000,
      "explicit retry probes once",
    )
    await waitFor(
      () => (stores.daemon.getSnapshot().state === "auth_failed" ? true : null),
      2000,
      "auth_failed persists on retry",
    )

    client.switchDaemon(endpointOf(daemon))
    await waitFor(
      () => (stores.daemon.getSnapshot().state === "online" ? true : null),
      4000,
      "online after switchDaemon",
    )
    await client.close()
  })

  it("restarts the daemon on the same port and resumes envelopes after seq reset", {
    timeout: 20_000,
  }, async () => {
    const token = `tok-restart-${Math.random().toString(36).slice(2)}`
    const homeDir = tmpHomeDir()
    const fixedPort = 18000 + Math.floor(Math.random() * 2000)
    const daemon = await startTestDaemon({ port: fixedPort, token, homeDir })

    const stores = createWorkbenchStores()
    const client = new DaemonRpcClient({
      endpoint: endpointOf(daemon),
      daemonStore: stores.daemon,
      onEnvelope: (envelope) => stores.applyEnvelope(envelope),
      backoff: FAST_BACKOFF,
    })
    client.connect()
    await waitFor(
      () => (stores.daemon.getSnapshot().state === "online" ? true : null),
      4000,
      "online state",
    )
    // Everything the client must observe is emitted only after it is
    // online, so the stream has no gap and missedEvents stays false.
    const graph = createGraph(daemon)
    const staleGate = raiseGate(daemon, graph, "before restart")
    await waitFor(
      () =>
        stores.gate.getSnapshot().some((g) => g.id === staleGate.id)
          ? true
          : null,
      4000,
      "pre-restart envelope",
    )
    // graph creation streamed 4 events; the stale gate is the 5th
    expect(client.getLastSeq()).toBe(5)

    await daemon.stop()
    daemons.splice(daemons.indexOf(daemon), 1)
    await waitFor(
      () => (stores.daemon.getSnapshot().state === "offline" ? true : null),
      4000,
      "offline after daemon stop",
    )

    const restarted = await startTestDaemon({ port: fixedPort, token, homeDir })
    await waitFor(
      () => (stores.daemon.getSnapshot().state === "online" ? true : null),
      8000,
      "online after restart",
    )
    const freshGraph = createGraph(restarted)
    const freshGate = raiseGate(restarted, freshGraph, "after restart")
    await waitFor(
      () =>
        stores.gate.getSnapshot().some((g) => g.id === freshGate.id)
          ? true
          : null,
      8000,
      "post-restart envelope",
    )
    // Without the per-open watermark reset the fresh daemon's seq
    // (restarted at 1) would all sit at or below the pre-restart
    // watermark of 5 and this gate would never be applied.
    expect(client.getLastSeq()).toBe(5)
    expect(stores.daemon.getSnapshot().missedEvents).toBe(false)
    await client.close()
  })

  it("discards a JSON body decoded after a same-URL credential switch", async () => {
    const endpoint = { url: "https://daemon.test", token: "first" }
    const client = new DaemonRpcClient({ endpoint })
    const decoding = Promise.withResolvers<void>()
    const body = Promise.withResolvers<unknown>()
    const response = Response.json({})
    vi.spyOn(response, "json").mockImplementation(() => {
      decoding.resolve()
      return body.promise
    })
    const fetch = vi
      .fn()
      .mockResolvedValueOnce(response)
      .mockResolvedValue(new Response(null, { status: 401 }))
    vi.stubGlobal("fetch", fetch)
    try {
      const pending = client.call("agent.list")
      await decoding.promise
      client.switchDaemon({ ...endpoint, token: "second" })
      body.resolve({ id: "stale", result: [{ id: "agent-A" }] })
      await expect(pending).rejects.toBeInstanceOf(RequestAbortedError)
      client.close()
      fetch.mockClear()
      await expect(client.call("agent.list")).rejects.toBeInstanceOf(
        RequestAbortedError,
      )
      expect(fetch).not.toHaveBeenCalled()
    } finally {
      client.close()
      vi.unstubAllGlobals()
    }
  })

  it("switches daemons without leaking subscriptions, sockets or events", async () => {
    const daemonA = await startTestDaemon()
    const daemonB = await startTestDaemon()
    const graphA = createGraph(daemonA)
    const graphB = createGraph(daemonB)
    const stores = createWorkbenchStores()
    const client = new DaemonRpcClient({
      endpoint: endpointOf(daemonA),
      daemonStore: stores.daemon,
      onEnvelope: (envelope) => stores.applyEnvelope(envelope),
      backoff: FAST_BACKOFF,
    })
    client.connect()
    await waitFor(
      () => (stores.daemon.getSnapshot().state === "online" ? true : null),
      4000,
      "online on A",
    )
    const gateA1 = raiseGate(daemonA, graphA, "a before switch")
    await waitFor(
      () =>
        stores.gate.getSnapshot().some((g) => g.id === gateA1.id) ? true : null,
      4000,
      "envelope from A",
    )

    const inflight = client.call("daemon.health")
    client.switchDaemon(endpointOf(daemonB))
    await expect(inflight).rejects.toBeInstanceOf(RequestAbortedError)

    await waitFor(
      () =>
        stores.daemon.getSnapshot().state === "online" &&
        client.describeConnection()?.url === daemonB.url
          ? true
          : null,
      4000,
      "online on B",
    )
    const health = await client.call<{ status: string }>("daemon.health")
    expect(health.status).toBe("ok")

    await waitFor(
      () => {
        const states = client.getSocketStates()
        return states.some(
          (s) => s.url === daemonA.url && s.state === "closed",
        ) && states.some((s) => s.url === daemonB.url && s.state === "open")
          ? true
          : null
      },
      4000,
      "old socket closed and new socket open",
    )
    expect(
      client.getProbeLog().filter((url) => url === daemonA.url),
    ).toHaveLength(1)

    const gateB1 = raiseGate(daemonB, graphB, "b after switch")
    await waitFor(
      () =>
        stores.gate.getSnapshot().some((g) => g.id === gateB1.id) ? true : null,
      4000,
      "envelope from B",
    )
    const deliveriesAfterSwitch = stores.gate.getSnapshot().length
    raiseGate(daemonA, graphA, "a after switch")
    await delay(300)
    expect(stores.gate.getSnapshot()).toHaveLength(deliveriesAfterSwitch)
    expect(
      stores.gate.getSnapshot().some((g) => g.title === "a after switch"),
    ).toBe(false)

    await daemonA.stop()
    daemons.splice(daemons.indexOf(daemonA), 1)
    await delay(300)
    expect(stores.daemon.getSnapshot().state).toBe("online")
    await client.close()
  })

  it("ticks an injectable keepalive only while the page is visible", async () => {
    const daemon = await startTestDaemon()
    const keepalive = vi.fn()
    const client = new DaemonRpcClient({
      endpoint: endpointOf(daemon),
      backoff: FAST_BACKOFF,
      keepalive: { intervalMs: 40, callback: keepalive },
    })
    client.connect()
    await waitFor(
      () => (keepalive.mock.calls.length >= 2 ? true : null),
      4000,
      "keepalive ticks",
    )

    const documentWithHidden = { hidden: true }
    ;(globalThis as { document?: unknown }).document = documentWithHidden
    const countWhileVisible = keepalive.mock.calls.length
    await delay(150)
    ;(globalThis as { document?: unknown }).document = undefined
    expect(keepalive.mock.calls.length).toBe(countWhileVisible)
    await client.close()
  })

  it("uploads attachments via POST /api/attachments and returns ArtifactRef", async () => {
    const daemon = await startTestDaemon()
    const graph = createGraph(daemon)
    const client = new DaemonRpcClient({
      endpoint: endpointOf(daemon),
      backoff: FAST_BACKOFF,
    })
    const bytes = new TextEncoder().encode("attachment payload")
    const file = new File([bytes], "notes.txt", { type: "text/plain" })
    const artifact: ArtifactRef = await client.uploadAttachment(file, {
      workspaceId: graph.workspaceId,
      threadId: graph.threadId,
      kind: "file",
      label: "notes",
    })
    expect(artifact.id.length).toBeGreaterThan(0)
    expect(artifact.uri.startsWith("file://")).toBe(true)
    expect((artifact.metadata as { size: number }).size).toBe(bytes.length)
    expect(artifact.uri.endsWith(".txt")).toBe(true)
    await client.close()
  })

  it("anchors the first live seq on a warm daemon without false missedEvents", async () => {
    const daemon = await startTestDaemon()
    // Emit 4 events BEFORE any browser connects so daemon seq is already > 0.
    const graph = createGraph(daemon)
    const stores = createWorkbenchStores()
    const client = new DaemonRpcClient({
      endpoint: endpointOf(daemon),
      daemonStore: stores.daemon,
      onEnvelope: (envelope) => stores.applyEnvelope(envelope),
      backoff: FAST_BACKOFF,
    })
    client.connect()
    await waitFor(
      () => (stores.daemon.getSnapshot().state === "online" ? true : null),
      4000,
      "online on warm daemon",
    )

    const gate = raiseGate(daemon, graph, "first live event after connect")
    await waitFor(
      () =>
        stores.gate.getSnapshot().some((g) => g.id === gate.id) ? true : null,
      4000,
      "live gate on warm daemon",
    )
    expect(client.getLastSeq()).toBe(5)
    expect(stores.daemon.getSnapshot().missedEvents).toBe(false)
    await client.close()
  })

  it("falls back cleanly when crypto.randomUUID is unavailable over HTTP", async () => {
    const daemon = await startTestDaemon()
    const client = new DaemonRpcClient({
      endpoint: endpointOf(daemon),
      backoff: FAST_BACKOFF,
    })
    const descriptor = Object.getOwnPropertyDescriptor(crypto, "randomUUID")
    Object.defineProperty(crypto, "randomUUID", {
      value: undefined,
      configurable: true,
      writable: true,
    })
    const fetchSpy = vi.spyOn(globalThis, "fetch")
    try {
      const health = await client.call<{ status: string }>("daemon.health")
      expect(health.status).toBe("ok")
      const rpcCall = fetchSpy.mock.calls.find(([url]) =>
        String(url).endsWith("/api/rpc"),
      )
      expect(rpcCall).toBeDefined()
      const sent = JSON.parse(String(rpcCall?.[1]?.body)) as { id?: unknown }
      expect(typeof sent.id).toBe("string")
      expect((sent.id as string).length).toBeGreaterThan(0)
    } finally {
      fetchSpy.mockRestore()
      if (descriptor) {
        Object.defineProperty(crypto, "randomUUID", descriptor)
      }
      await client.close()
    }
  })
})

it("routes Git, files, search and skills through the daemon RPC contract", async () => {
  const client = new DaemonRpcClient({
    endpoint: { url: "http://localhost", token: "test" },
  })
  const call = vi.spyOn(client, "call").mockResolvedValue({ ok: true })
  const worktreePath = "/project"
  const paths = ["notes.md"]
  const files = [{ path: "notes.md", reviewToken: "reviewed" }]
  const commit = {
    worktreePath,
    message: "Update notes",
    mode: "staged" as const,
    expectedSnapshot: "snapshot",
  }
  const push = { worktreePath, setUpstream: true }
  const merge = {
    worktreePath,
    targetBranch: "main",
    expectedSourceSha: "feature-sha",
    expectedTargetSha: "main-sha",
    squash: true,
  }
  const revert = { worktreePath, checkpointId: "cp" }
  const workspaceId = "ws"
  const file = { workspaceId, path: "notes.md" }
  const search = { workspaceId, query: "notes", limit: 5 }

  await client.worktreeStatus({ worktreeId: "wt" })
  await client.worktreeGitStatus(worktreePath)
  await client.worktreeStage(worktreePath)
  await client.worktreeUnstage(worktreePath, paths)
  await client.worktreeDiscard(worktreePath, files)
  await client.worktreeCommit(commit)
  await client.worktreePush(push)
  await client.worktreeMerge(merge)
  await client.worktreeRevertCheckpoint(revert)
  const dir = { workspaceId, threadId: "thread", path: "src" }
  await client.workspaceListDir(dir)
  await client.workspaceReadFile(file)
  await client.workspaceListExternalApps()
  await client.workspaceOpenIn({ ...file, app: "zed" })
  await client.messageSearch(search)
  await client.skillsList(workspaceId)

  expect(call.mock.calls).toEqual([
    ["worktree.status", { worktreeId: "wt" }],
    ["worktree.status", { worktreePath }],
    ["worktree.stage", { worktreePath }],
    ["worktree.unstage", { worktreePath, paths }],
    ["worktree.discard", { worktreePath, files }],
    ["worktree.commit", commit],
    ["worktree.push", push],
    ["worktree.merge", merge],
    ["worktree.revertCheckpoint", revert],
    ["workspace.listDir", dir],
    ["workspace.readFile", file],
    ["workspace.listExternalApps"],
    ["workspace.openIn", { ...file, app: "zed" }],
    ["message.search", search],
    ["skills.list", { workspaceId }],
  ])
})

it("resynchronizes mounted resource subscribers on socket replacement", async () => {
  const daemon = await startTestDaemon()
  const client = new DaemonRpcClient({ endpoint: endpointOf(daemon) })
  try {
    client.connect()
    await waitFor(() => client.describeConnection().socketState === "open")
    const refresh = vi.fn()
    const event = vi.fn()
    const unsubscribe = client.subscribeEvents(event, refresh)
    const { workspaceId, agentProfileId } = createGraph(daemon)
    const todo = daemon.store.todos.create({
      workspaceId,
      agentProfileId,
      title: "Review",
      prompt: "Review",
      isolation: "worktree",
      status: "backlog",
      priority: "normal",
    })
    await waitFor(() =>
      event.mock.calls.some(([row]) => row.type === "work_todo.changed"),
    )
    expect(event).toHaveBeenCalledWith(
      expect.objectContaining({
        type: "work_todo.changed",
        workspaceId,
        payload: { entityId: todo.id },
      }),
    )
    client.connect()
    await waitFor(() => refresh.mock.calls.length === 1)
    unsubscribe()
    client.connect()
    await waitFor(() => client.describeConnection().socketState === "open")
    expect(refresh).toHaveBeenCalledTimes(1)
  } finally {
    client.close()
  }
})

it("keeps B pinging when A closes late", async () => {
  const daemon = await startTestDaemon()
  const sockets: WebSocket[] = []
  vi.stubGlobal(
    "WebSocket",
    class extends WebSocket {
      constructor(url: string, protocols: string[]) {
        super(url, protocols)
        sockets.push(this)
      }
    },
  )
  const ping = vi.fn()
  const client = new DaemonRpcClient({
    endpoint: endpointOf(daemon),
    keepalive: { intervalMs: 15, callback: ping },
  })
  try {
    client.connect()
    await waitFor(() => ping.mock.calls.length > 0)
    const first = sockets[0]
    if (!first?.onclose) throw new Error("Missing first socket")
    const late = first.onclose
    client.connect()
    await waitFor(() => sockets[1]?.readyState === WebSocket.OPEN)
    late.call(first, new CloseEvent("close"))
    ping.mockClear()
    await delay(80)
    expect(ping).toHaveBeenCalled()
  } finally {
    vi.unstubAllGlobals()
    await client.close()
  }
})

it("resets the cursor and reconnects when a snapshot detects a changed daemon on the same socket", async () => {
  const daemon = await startTestDaemon()
  const client = new DaemonRpcClient({ endpoint: endpointOf(daemon) })
  try {
    client.connect()
    await waitFor(() => client.describeConnection().socketState === "open")
    const gen = client.describeConnection().generation
    client.acceptSnapshot("old", 100)
    client.acceptSnapshot("new", 1)
    expect(client.getLastSeq()).toBe(1)
    expect(client.describeConnection().generation).toBeGreaterThan(gen)
  } finally {
    await client.close()
  }
})
