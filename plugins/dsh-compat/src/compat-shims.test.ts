import {
  cpSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs"
import { createRequire } from "node:module"
import os from "node:os"
import path from "node:path"
import { pathToFileURL } from "node:url"
import { AcpRuntimeService } from "@core/acp-runtime"
import {
  createClientKernel,
  createStore,
  createWorkbenchStores,
  type DaemonRpcClient,
  type MainRoute,
} from "@core/workbench-ui"
import { type DaemonHandle, startDaemon } from "@heph/daemon"
import { createHostContext, defaultProfilesDir } from "@heph/kernel"
import { type HephStore, openStore } from "@heph/store"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { clientRuntimeComponent } from "./client-runtime.js"
import { mountDshClientShims } from "./client-shims.js"
import { translateTurnEvent } from "./host-sessions-shim.js"
import { isReservedDshPath } from "./host-webserver-shim.js"
import { canAdoptPlugin, DshCompatPlugin } from "./index.js"

const tmpDirs: string[] = []

function tmpDir(prefix: string): string {
  const dir = mkdtempSync(path.join(os.tmpdir(), prefix))
  tmpDirs.push(dir)
  return dir
}

afterEach(() => {
  for (const dir of tmpDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true })
  }
})

const SRC_DIR = path.dirname(new URL(import.meta.url).pathname)
const FIXTURE_DIR = path.resolve(SRC_DIR, "../tests/fixtures/dsh-fixture")

describe("DSH plugin adapter", () => {
  it("recognizes DSH packages without adopting native or empty directories", () => {
    const dir = tmpDir("heph-broken-")
    for (const dsh of [{}, { host: "missing.js" }, null, "invalid"]) {
      writeFileSync(path.join(dir, "package.json"), JSON.stringify({ dsh }))
      expect(canAdoptPlugin(dir)).toBe(Boolean(dsh && typeof dsh === "object"))
    }
    expect(canAdoptPlugin(FIXTURE_DIR)).toBe(true)
    expect(canAdoptPlugin(path.resolve(SRC_DIR, ".."))).toBe(false)
    expect(canAdoptPlugin(tmpDir("heph-empty-"))).toBe(false)
  })

  it.each([false, true])(
    "mounts adopted plugins once with explicit config %s",
    async (explicit) => {
      const homeDir = tmpDir("heph-adopt-")
      const extra = path.join(homeDir, "plugins.yml")
      const fixture = {
        id: "test/dsh-fixture",
        dir: path.join(homeDir, "fixture"),
      }
      cpSync(FIXTURE_DIR, fixture.dir, { recursive: true })
      const duplicate = { ...fixture, dir: homeDir }
      writeFileSync(
        extra,
        JSON.stringify({
          plugins: {
            "@core/dsh-compat": {
              enabled: true,
              dshPlugins: explicit
                ? [{ id: "broken", dir: homeDir }, fixture]
                : [],
              adoptedPlugins: [
                { id: "broken", dir: homeDir },
                ...(explicit ? [duplicate] : [fixture, duplicate]),
              ],
            },
          },
        }),
      )
      const store = openStore(":memory:")
      const logger = vi.fn()
      const ctx = createHostContext({
        store,
        homeDir,
        logger,
        profile: "headless",
        profilesDir: defaultProfilesDir(),
        extraPatches: [extra],
        resolvePlugin: (id) =>
          id === "@core/dsh-compat" ? DshCompatPlugin : undefined,
      })
      const reportPluginError = vi.fn()
      Object.assign(ctx, { reportPluginError })
      try {
        await ctx.start()
        expect(reportPluginError).toHaveBeenCalledExactlyOnceWith(
          "broken",
          expect.any(Error),
        )
        expect(ctx.http.has("GET", "/fixture/exact")).toBe(true)
        expect(logger).toHaveBeenCalledWith(
          expect.stringContaining("DSH plugin broken"),
          expect.any(Error),
        )
        expect(logger).not.toHaveBeenCalledWith(
          expect.stringContaining("DSH plugin test/dsh-fixture"),
          expect.anything(),
        )
      } finally {
        await ctx.dispose()
        store.db.close()
      }
    },
  )
})

interface FixtureState {
  received: Array<[string, ...unknown[]]>
  guardErrors: string[]
  config: Record<string, unknown> | undefined
  disposed: number
}

async function fetchState(daemon: DaemonHandle): Promise<FixtureState> {
  const response = await fetch(`${daemon.url}/fixture/state`, {
    headers: { authorization: "Bearer secret-tok" },
  })
  return (await response.json()) as FixtureState
}

async function loadFixture(): Promise<{
  state: FixtureState
  mod: Record<string, unknown>
}> {
  const mod = (await import(
    pathToFileURL(path.join(FIXTURE_DIR, "index.js")).href
  )) as unknown as Record<string, unknown>
  return { state: mod.state as FixtureState, mod }
}

async function startCompatDaemon(dbPath: string): Promise<DaemonHandle> {
  const extra = path.join(tmpDir("heph-extra-"), "plugins.yml")
  mkdirSync(path.dirname(extra), { recursive: true })
  writeFileSync(
    extra,
    [
      "plugins:",
      '  "@core/dsh-compat":',
      "    enabled: true",
      "    dshPlugins:",
      "      - id: test/dsh-fixture",
      `        dir: ${JSON.stringify(FIXTURE_DIR)}`,
    ].join("\n"),
    "utf8",
  )
  return await startDaemon({
    host: "127.0.0.1",
    port: 0,
    token: "secret-tok",
    dbPath,
    profile: "headless",
    homeDir: tmpDir("heph-home-"),
    profilesDir: defaultProfilesDir(),
    extraPatches: [extra],
    resolvePlugin: (id) => {
      if (id !== "@core/dsh-compat") return undefined
      // Test wiring mirrors production shape: the ACP runtime mounts as a
      // child of this plugin's fiber and the fork bridge resolves it via
      // the duck-typed getAcp override (cordis sibling access throws).
      return {
        name: "@core/dsh-compat",
        async apply(ctx: import("cordis").Context, config: unknown) {
          const acp = new AcpRuntimeService(ctx)
          await DshCompatPlugin.apply(ctx, {
            ...(config as Record<string, never>),
            getAcp: () => acp,
          })
        },
      }
    },
    logger: () => {},
  })
}

interface SeedResult {
  workspaceId: string
  agentId: string
  threadId: string
  turn1Id: string
  turn2Id: string
}

/** 2 turns / 7 turn events: turn1 [text_delta, tool_call], turn2
 * [tool_result, thinking, plan_step, diff, error]. */
function seedGraph(store: HephStore): SeedResult {
  const workspace = store.workspaces.create({
    name: "demo",
    rootPath: "/tmp/demo-root",
  })
  const agent = store.agents.create({
    workspaceId: workspace.id,
    name: "claude",
    providerId: "claude-code",
    permissionPolicy: "ask",
  })
  const channel = store.channels.create({
    workspaceId: workspace.id,
    kind: "dm",
    name: "dm:claude",
    leadAgentId: agent.id,
    memberAgentIds: [agent.id],
  })
  const thread = store.threads.create({
    channelId: channel.id,
    workspaceId: workspace.id,
    title: "Fork me",
  })
  const member = store.memberSessions.upsert({
    threadId: thread.id,
    agentProfileId: agent.id,
  })
  const turn1 = store.turns.start({
    threadId: thread.id,
    memberSessionId: member.id,
    agentProfileId: agent.id,
    triggerSequence: 1,
  })
  store.turnEvents.append({
    turnId: turn1.id,
    kind: "text_delta",
    payload: { text: "hello" },
  })
  store.turnEvents.append({
    turnId: turn1.id,
    kind: "tool_call",
    payload: { toolCallId: "call_1", title: "Read file", rawInput: { p: 1 } },
  })
  const turn2 = store.turns.start({
    threadId: thread.id,
    memberSessionId: member.id,
    agentProfileId: agent.id,
    triggerSequence: 2,
  })
  const turn2Events: Array<[TurnEventKind, unknown]> = [
    [
      "tool_result",
      {
        toolCallId: "call_1",
        status: "completed",
        content: [{ type: "text", text: "done" }],
      },
    ],
    ["thinking", { text: "pondering" }],
    ["plan_step", { entries: [{ status: "completed", content: "step one" }] }],
    ["diff", { path: "a.txt", additions: 1 }],
    ["error", { text: "tool exploded" }],
  ]
  for (const [kind, payload] of turn2Events) {
    store.turnEvents.append({ turnId: turn2.id, kind, payload })
  }
  return {
    workspaceId: workspace.id,
    agentId: agent.id,
    threadId: thread.id,
    turn1Id: turn1.id,
    turn2Id: turn2.id,
  }
}

type TurnEventKind = Parameters<typeof translateTurnEvent>[0]["kind"]

describe("DSH webServer shim bridge (auth, matching, guard, teardown)", () => {
  it("serves fixture routes through the daemon with Bearer/?token= auth", async () => {
    const daemon = await startCompatDaemon(":memory:")
    try {
      const base = daemon.url
      const unauth = await fetch(`${base}/fixture/exact`)
      expect(unauth.status).toBe(401)
      const authed = await fetch(`${base}/fixture/exact`, {
        headers: { authorization: "Bearer secret-tok" },
      })
      expect(authed.status).toBe(201)
      expect(authed.headers.get("x-fixture")).toBe("yes")
      expect(await authed.text()).toBe("exact-body")
      const queryAuth = await fetch(`${base}/fixture/exact?token=secret-tok`)
      expect(queryAuth.status).toBe(201)
      const prefix = await fetch(`${base}/fixture/api/items?x=1`, {
        headers: { authorization: "Bearer secret-tok" },
      })
      expect(prefix.status).toBe(200)
      expect(await prefix.text()).toBe("prefix:/fixture/api/items?x=1")
      // Same-level neighbours must not match the prefix rule.
      const neighbour = await fetch(`${base}/fixture/apiX`, {
        headers: { authorization: "Bearer secret-tok" },
      })
      expect(neighbour.status).toBe(404)
      // Adapter: chainable headers, UTF-8 body, promise-settle completion.
      const adapter = await fetch(`${base}/fixture/adapter`, {
        headers: { authorization: "Bearer secret-tok" },
      })
      expect(adapter.status).toBe(200)
      expect(adapter.headers.get("x-adapter")).toBe("1")
      expect(await adapter.text()).toBe("héllo")
      // Reserved-namespace guard rejected inside the shim.
      const state = await fetchState(daemon)
      expect(state.guardErrors).toHaveLength(2)
      for (const message of state.guardErrors) {
        expect(message).toMatch(/reserved core namespace/)
      }
      // dshHomePath resolved against the daemon homeDir; patch config
      // extracted from the bundle patch insert entry.
      expect(state.config).toEqual({
        dataFile: path.join(daemon.ctx.homeDir ?? "", "fixture/data.json"),
        marker: "fixture-config",
      })
      // Projection RPC surface is authenticated like the rest of /api.
      const rpc = await fetch(`${base}/api/rpc`, {
        method: "POST",
        headers: {
          authorization: "Bearer secret-tok",
          "content-type": "application/json",
        },
        body: JSON.stringify({
          id: "1",
          method: "dsh.sessions.list",
          params: {},
        }),
      })
      expect(rpc.status).toBe(200)
      const payload = (await rpc.json()) as { result: unknown[] }
      expect(Array.isArray(payload.result)).toBe(true)
    } finally {
      await daemon.stop()
    }
  })

  it("reserves / and /api/* only inside the shim (kernel stays generic)", () => {
    expect(isReservedDshPath("/")).toBe(true)
    expect(isReservedDshPath("/api")).toBe(true)
    expect(isReservedDshPath("/api/rpc")).toBe(true)
    expect(isReservedDshPath("/synapse")).toBe(false)
    expect(isReservedDshPath("/synapse/api")).toBe(false)
  })
})

describe("DSH sessions projection, fork bridge and atSeq index", () => {
  it("projects threads 1:1 with turn_events and bridges fork({atSeq})", async () => {
    const dbPath = path.join(tmpDir("heph-db-"), "heph.db")
    const daemon = await startCompatDaemon(dbPath)
    await fetch(`${daemon.url}/fixture/reset`, {
      method: "POST",
      headers: { authorization: "Bearer secret-tok" },
    })
    const seeded = seedGraph(daemon.store)
    const sessions = daemon.ctx.sessions
    const list = sessions.list()
    const self = list.find((session) => session.id === seeded.threadId)
    expect(self).toBeDefined()
    expect(self?.title).toBe("Fork me")
    expect(self?.header.cwd).toBe("/tmp/demo-root")
    expect(self?.inheritedEventCount).toBe(0)
    const events = self?.snapshotEvents() ?? []
    expect(events.map((event) => event.type)).toEqual([
      "assistant/message",
      "tool/call",
      "tool/result",
      "thinking",
      "todo/write",
      "diff",
      "turn/end",
    ])
    expect(events.map((event) => event.seq)).toEqual([0, 1, 2, 3, 4, 5, 6])
    expect(events[2]?.data).toMatchObject({
      message: { source: { callId: "call_1" } },
    })

    // Live header: bind a worktree and the cwd getter follows.
    const worktree = daemon.store.worktrees.create({
      workspaceId: seeded.workspaceId,
      repoPath: "/tmp/demo-root",
      path: "/tmp/wt-fork",
      branch: "wt/fork",
    })
    daemon.store.threads.bindWorktree(seeded.threadId, worktree.id)
    expect(sessions.session(seeded.threadId)?.header.cwd).toBe("/tmp/wt-fork")

    // Fork bridge: atSeq=2 snaps to turn1 → inheritedEventCount 2.
    const forked = await sessions.fork({
      sessionId: seeded.threadId,
      atSeq: 2,
      increaseTitle: true,
    })
    const child = daemon.store.threads.get(forked.id)
    expect(child?.parentThreadId).toBe(seeded.threadId)
    expect(child?.forkFromTurnId).toBe(seeded.turn1Id)
    expect(forked.inheritedEventCount).toBe(2)
    expect(child?.title).toBe("Fork me (fork)")
    const childSession = sessions.session(forked.id)
    expect(childSession?.inheritedEventCount).toBe(2)
    expect(childSession?.header.parentSession).toBe(seeded.threadId)
    // atSeq pointing into turn2 snaps to the whole turn (7 events).
    const intoTurn2 = await sessions.fork({
      sessionId: seeded.threadId,
      atSeq: 4,
    })
    expect(daemon.store.threads.get(intoTurn2.id)?.forkFromTurnId).toBe(
      seeded.turn2Id,
    )
    expect(intoTurn2.inheritedEventCount).toBe(7)
    await expect(
      sessions.fork({ sessionId: seeded.threadId, atSeq: 0 }),
    ).rejects.toThrow(/atSeq/)
    await expect(
      sessions.fork({ sessionId: seeded.threadId, atSeq: 99 }),
    ).rejects.toThrow(/exceeds/)

    // Real-time: a post-subscribe event lands with the next seq (7).
    const memberRow = daemon.store.memberSessions.listByThread(
      seeded.threadId,
    )[0]
    const turn3 = daemon.store.turns.start({
      threadId: seeded.threadId,
      memberSessionId: memberRow?.id as string,
      agentProfileId: seeded.agentId,
      triggerSequence: 3,
    })
    daemon.store.turnEvents.append({
      turnId: turn3.id,
      kind: "text_delta",
      payload: { text: "again" },
    })
    const stateNow = await fetchState(daemon)
    const lastEvent = stateNow.received.find(
      (entry) => entry[0] === "event" && entry[2] === 7,
    )
    expect(lastEvent).toBeDefined()
    expect(lastEvent?.[3]).toBe("assistant/message")
    // Forked session/created carried the recomputed fork cut.
    expect(
      stateNow.received.find(
        (entry) => entry[0] === "created" && entry[1] === forked.id,
      ),
    ).toEqual(["created", forked.id, 2, "/tmp/wt-fork"])

    // Restart: the projection rebuilds fully from SQLite.
    await daemon.stop()
    const revived = await startCompatDaemon(dbPath)
    try {
      const revivedSelf = revived.ctx.sessions.list()
      const ids = revivedSelf.map((session) => session.id)
      expect(ids).toContain(seeded.threadId)
      expect(ids).toContain(forked.id)
      const revivedChild = revivedSelf.find((s) => s.id === forked.id)
      expect(revivedChild?.inheritedEventCount).toBe(2)
    } finally {
      await revived.stop()
    }
  })

  it("projects human messages as user/message rows inside the fork cut", async () => {
    const dbPath = path.join(tmpDir("heph-db-"), "heph.db")
    const daemon = await startCompatDaemon(dbPath)
    await fetch(`${daemon.url}/fixture/reset`, {
      method: "POST",
      headers: { authorization: "Bearer secret-tok" },
    })
    try {
      // Seed message-first so the human row chronologically precedes
      // turn1's events.
      const workspace = daemon.store.workspaces.create({
        name: "human-msg",
        rootPath: "/tmp/human-root",
      })
      const agent = daemon.store.agents.create({
        workspaceId: workspace.id,
        name: "claude",
        providerId: "claude-code",
        permissionPolicy: "ask",
      })
      const channel = daemon.store.channels.create({
        workspaceId: workspace.id,
        kind: "dm",
        name: "dm:claude",
        leadAgentId: agent.id,
        memberAgentIds: [agent.id],
      })
      const thread = daemon.store.threads.create({
        channelId: channel.id,
        workspaceId: workspace.id,
        title: "Human first",
      })
      const member = daemon.store.memberSessions.upsert({
        threadId: thread.id,
        agentProfileId: agent.id,
      })
      await new Promise((resolve) => setTimeout(resolve, 5))
      daemon.store.messages.append({
        threadId: thread.id,
        authorType: "human",
        authorLabel: "human",
        body: "please fork from the first turn",
      })
      const turn1 = daemon.store.turns.start({
        threadId: thread.id,
        memberSessionId: member.id,
        agentProfileId: agent.id,
        triggerSequence: 1,
      })
      daemon.store.turnEvents.append({
        turnId: turn1.id,
        kind: "text_delta",
        payload: { text: "on it" },
      })

      const session = daemon.ctx.sessions.session(thread.id)
      const events = session?.snapshotEvents() ?? []
      expect(events.map((event) => event.type)).toEqual([
        "user/message",
        "assistant/message",
      ])
      expect(events[0]?.seq).toBe(0)
      expect(events[1]?.seq).toBe(1)

      // Fork through turn1: cut = 1 message + 1 turn event = 2.
      const forked = await daemon.ctx.sessions.fork({
        sessionId: thread.id,
        atSeq: 2,
      })
      expect(daemon.store.threads.get(forked.id)?.forkFromTurnId).toBe(turn1.id)
      expect(forked.inheritedEventCount).toBe(2)
      const childSession = daemon.ctx.sessions.session(forked.id)
      expect(childSession?.inheritedEventCount).toBe(2)

      // Session log files exist for the golden projection (zstd JSONL).
      const { existsSync } = await import("node:fs")
      const path = await import("node:path")
      const logRoot = path.join(
        daemon.ctx.homeDir as string,
        "sessions",
        "heph",
      )
      expect(
        existsSync(path.join(logRoot, thread.id, "session.jsonl.zstd")),
      ).toBe(true)
      // Forked children are seeded with the ancestor universe so the
      // golden projection can replay them in the same run.
      expect(
        existsSync(path.join(logRoot, forked.id, "session.jsonl.zstd")),
      ).toBe(true)
    } finally {
      await daemon.stop()
    }
  })

  it("translates every TurnEvent kind structurally", () => {
    const mk = (kind: TurnEventKind, payload: unknown) =>
      translateTurnEvent(
        {
          id: "te_1",
          turnId: "t_1",
          sequence: 0,
          kind,
          payload,
          createdAt: "2026-12-25T00:00:00.000Z",
        },
        5,
      )
    expect(mk("text_delta", { text: "hi" })).toEqual({
      seq: 5,
      type: "assistant/message",
      data: { message: { content: [{ type: "text", text: "hi" }] } },
      time: "2026-12-25T00:00:00.000Z",
    })
    expect(mk("tool_call", { toolCallId: "c1", title: "Bash" }).type).toBe(
      "tool/call",
    )
    expect(mk("thinking", { text: "hmm" }).type).toBe("thinking")
    expect(mk("plan_step", { entries: [] }).type).toBe("todo/write")
    expect(mk("diff", { path: "x" }).type).toBe("diff")
    expect(mk("error", { text: "boom" })).toEqual({
      seq: 5,
      type: "turn/end",
      data: { reason: { kind: "error", error: "boom" } },
      time: "2026-12-25T00:00:00.000Z",
    })
  })
})

describe("Cordis delivery: session/created + session/event with teardown", () => {
  it("delivers projected events to injected plugins and unwinds on dispose", async () => {
    const { state } = await loadFixture()
    // The exported module state is shared with the daemon suites in this
    // worker; this suite mounts its own fixture instance, so reset first.
    state.received = []
    state.guardErrors = []
    state.disposed = 0
    const store = openStore(":memory:")
    const extra = path.join(tmpDir("heph-extra-"), "plugins.yml")
    mkdirSync(path.dirname(extra), { recursive: true })
    writeFileSync(
      extra,
      [
        "plugins:",
        '  "@core/dsh-compat":',
        "    enabled: true",
        "    dshPlugins:",
        "      - id: test/dsh-fixture",
        `        dir: ${JSON.stringify(FIXTURE_DIR)}`,
      ].join("\n"),
      "utf8",
    )
    const ctx = createHostContext({
      store,
      profile: "headless",
      homeDir: tmpDir("heph-home-"),
      profilesDir: defaultProfilesDir(),
      extraPatches: [extra],
      resolvePlugin: (id) =>
        id === "@core/dsh-compat" ? DshCompatPlugin : undefined,
    })
    await ctx.start()
    const seeded = seedGraph(store)
    expect(
      state.received.filter((entry) => entry[0] === "created"),
    ).toHaveLength(1)
    expect(state.received.filter((entry) => entry[0] === "event")).toHaveLength(
      7,
    )
    // A throwing listener must not break delivery to the fixture.
    const thrower = ctx.plugin((sub) => {
      sub.on("session/event", () => {
        throw new Error("boom")
      })
    })
    await thrower
    const turn = store.turns.listByThread(seeded.threadId)[0]
    store.turnEvents.append({ turnId: turn.id, kind: "error", payload: {} })
    expect(state.received.filter((entry) => entry[0] === "event")).toHaveLength(
      8,
    )
    // Full teardown: routes, subscription and the fixture's own effect.
    await ctx.dispose()
    expect(state.disposed).toBe(1)
    expect(ctx.http.has("GET", "/fixture/exact")).toBe(false)
    store.turnEvents.append({ turnId: turn.id, kind: "error", payload: {} })
    expect(state.received.filter((entry) => entry[0] === "event")).toHaveLength(
      8,
    )
    store.db.close()
  })
})

interface ShimmedSessions {
  list(): Promise<unknown[]>
  binding(id: string): { id: string } | undefined
  create(input: Record<string, unknown>): Promise<{ id: string }>
  fork(input: {
    sessionId: string
    atSeq: number
    increaseTitle?: boolean
  }): Promise<{ id: string; inheritedEventCount: number }>
  retain(id: string, options?: { source?: string }): { release(): void }
  retainCount(id: string): number
}

describe("DSH client shims (browser side)", () => {
  it("provides all five tokens, refcounts retains and bridges fork/UI", async () => {
    const stores = createWorkbenchStores()
    const kernel = createClientKernel(stores)
    const mockClient = {
      call: vi.fn(async (method: string, _params?: unknown) => {
        if (method === "dsh.sessions.list") {
          return [{ id: "th_1", header: {}, inheritedEventCount: 0 }]
        }
        if (method === "dsh.sessions.fork") {
          return { id: "th_child", inheritedEventCount: 4 }
        }
        if (method === "dsh.sessions.create") {
          return { id: "th_new" }
        }
        return {}
      }),
    } as unknown as DaemonRpcClient
    const shimFiber = kernel.ctx.plugin((sub) => {
      mountDshClientShims(sub, {
        client: mockClient,
        stores,
        nav: kernel.nav,
        shellLayout: kernel.shellLayout,
      })
    })
    await shimFiber
    const sessions = kernel.ctx.sessions as unknown as ShimmedSessions
    expect(kernel.ctx.uiWorkspace).toBeDefined()
    expect(sessions).toBeDefined()
    // Refcounting.
    const ref1 = sessions.retain("th_1", { source: "map" })
    const ref2 = sessions.retain("th_1", { source: "panel" })
    expect(sessions.retainCount("th_1")).toBe(2)
    ref1.release()
    expect(sessions.retainCount("th_1")).toBe(1)
    ref2.release()
    expect(sessions.retainCount("th_1")).toBe(0)
    // Fork bridge hits the daemon RPC and resolves the new session id.
    const forked = await sessions.fork({
      sessionId: "th_1",
      atSeq: 4,
      increaseTitle: true,
    })
    expect(forked).toEqual({ id: "th_child", inheritedEventCount: 4 })
    expect(mockClient.call).toHaveBeenCalledWith("dsh.sessions.fork", {
      sessionId: "th_1",
      atSeq: 4,
      increaseTitle: true,
    })
    await sessions.list()
    expect(mockClient.call).toHaveBeenCalledWith("dsh.sessions.list")
    await sessions.create({ cwd: "/tmp/x" })
    expect(mockClient.call).toHaveBeenCalledWith("dsh.sessions.create", {
      cwd: "/tmp/x",
    })

    // openSession navigates through the generic NavService.
    const now = "2026-12-24T00:00:00.000Z"
    const envelope = (
      id: string,
      seq: number,
      type: string,
      payload: unknown,
    ) => ({ id, seq, type, workspaceId: "ws_1", createdAt: now, payload })
    stores.applyEnvelope(
      envelope("e1", 1, "channel.created", {
        channel: {
          id: "ch_room",
          workspaceId: "ws_1",
          kind: "channel",
          name: "core",
          leadAgentId: "ag_1",
          memberAgentIds: ["ag_1"],
          maxAutoHops: 5,
        },
      }) as never,
    )
    stores.applyEnvelope(
      envelope("e2", 2, "thread.created", {
        thread: {
          id: "th_child",
          channelId: "ch_room",
          workspaceId: "ws_1",
          createdAt: now,
        },
      }) as never,
    )
    kernel.ctx.uiWorkspace.openSession("th_child")
    expect(kernel.nav.route.getSnapshot()).toEqual({
      kind: "channel",
      channelId: "ch_room",
      threadId: "th_child",
    })
    // Conversation binding: target('chat') closes any plugin main view.
    kernel.nav.setMainView("synapse-map")
    kernel.ctx.uiConversation.binding("th_child").target("chat")
    expect(kernel.nav.mainView.getSnapshot()).toBeNull()
    // DSH layout alias toggles the generic shell layout state.
    expect(kernel.shellLayout.sidebarCollapsed.getSnapshot()).toBe(false)
    kernel.ctx.layout.toggleSidebar()
    expect(kernel.shellLayout.sidebarCollapsed.getSnapshot()).toBe(true)
    // Slot registration through the DSH layout token; the reversible
    // effects bind to the shim's own mounting fiber.
    kernel.ctx.layout.registerMainView({
      id: "synapse-map",
      title: "Map",
      mount: () => {},
    })
    kernel.ctx.layout.registerTopbarToggle({
      id: "synapse-toggle",
      label: "Map",
    })
    expect(kernel.ui.get("mainView").map((v) => v.id)).toEqual(["synapse-map"])
    expect(kernel.ui.get("topbarPill").map((p) => p.id)).toEqual([
      "synapse-toggle",
    ])
    // Disposing the shim fiber removes every provided token AND slot.
    await shimFiber.dispose()
    expect(kernel.ui.get("mainView")).toEqual([])
    expect(kernel.ui.get("topbarPill")).toEqual([])
    const afterDispose = (() => {
      try {
        return kernel.ctx.uiWorkspace
      } catch {
        return "thrown"
      }
    })()
    expect(afterDispose === undefined || afterDispose === "thrown").toBe(true)
  })
})

describe("DSH browser runtime", () => {
  // Keep Node's file URLs for daemon tests. Scope Vitest's jsdom peer to
  // the browser bridge, including its real MutationObserver.
  const { JSDOM } = createRequire(import.meta.resolve("vitest"))("jsdom")
  let root: HTMLElement
  const cleanups: (() => void)[] = []
  beforeEach(() => {
    const { window } = new JSDOM()
    for (const key of [
      "window",
      "document",
      "DOMRect",
      "Element",
      "MutationObserver",
    ]) {
      vi.stubGlobal(key, window[key])
    }
    root = document.documentElement
  })
  afterEach(() => {
    for (const dispose of cleanups.splice(0).reverse()) dispose()
    window.close()
    vi.unstubAllGlobals()
  })

  async function mount(minimal = false) {
    const route = createStore<MainRoute | null>({ kind: "dm", channelId: "c2" })
    const thread = createStore([
      { id: "a", channelId: "c1" },
      { id: "b", channelId: "c2" },
    ])
    const workspace = createStore([
      { id: "p", name: "Project", rootPath: "/project" },
    ])
    const channel = createStore([{ id: "c2", workspaceId: "p" }])
    const sidebarCollapsed = createStore(false)
    const toggleSidebar = vi.fn(() => sidebarCollapsed.set((value) => !value))
    const services: Record<string, unknown> = {}
    await clientRuntimeComponent.apply(
      {
        provide(name, value) {
          services[name] = value
        },
        plugin: vi.fn(),
        effect(setup) {
          cleanups.push(setup())
        },
      },
      {
        plugins: [],
        stores: {
          thread,
          turn: createStore([]),
          ...(!minimal && { channel, workspace }),
        },
        nav: {
          openThread: vi.fn(),
          closeMainView: vi.fn(),
          route: minimal ? undefined : route,
        },
        shellLayout: { sidebarCollapsed, toggleSidebar },
        client: {
          call: async () =>
            thread.getSnapshot().map((row) => ({ ...row, header: {} })),
        },
      },
    )
    const sessions = services.sessions as {
      list: {
        getSnapshot(): {
          byId: Record<string, { retainedBy: Record<string, number> }>
        }
      }
      retain(id: string, options: { source: string }): { release(): void }
    }
    const workspaces = services.workspaces as {
      list: { getSnapshot(): { items: unknown[] } }
    }
    return {
      route,
      channel,
      workspace,
      thread,
      toggleSidebar,
      sidebarCollapsed,
      toggle: (services.layout as { toggleSidebar(): void }).toggleSidebar,
      open: (services.uiWorkspace as { openSession(id: string): void })
        .openSession,
      sessions,
      rows: () => sessions.list.getSnapshot().byId,
      groups: () => workspaces.list.getSnapshot().items,
    }
  }

  it("tracks desktop chrome, system and explicit themes and restores on disposal", async () => {
    Object.assign(window, { __HEPH_DESKTOP__: { platform: "darwin" } })
    const media = Object.assign(new window.EventTarget(), { matches: false })
    Object.assign(window, { matchMedia: () => media })
    const key = "--dsh-frame-chrome-top"
    root.style.setProperty(key, "7px")
    root.dataset.platform = "original"
    root.dataset.theme = "dark"
    const dark = () => document.body.hasAttribute("data-ds-dark-theme")
    await mount()
    expect(root.style.getPropertyValue(key)).toBe("54px")
    expect(root.dataset.platform).toBe("darwin")
    expect(dark()).toBe(true)
    root.dataset.theme = "light"
    await Promise.resolve()
    expect(dark()).toBe(false)
    delete root.dataset.theme
    media.matches = true
    media.dispatchEvent(new window.Event("change"))
    expect(dark()).toBe(true)
    media.matches = false
    media.dispatchEvent(new window.Event("change"))
    expect(dark()).toBe(false)
    root.classList.add("dark")
    await Promise.resolve()
    expect(dark()).toBe(true)
    for (const dispose of cleanups.splice(0)) dispose()
    media.dispatchEvent(new window.Event("change"))
    expect(root.dataset.platform).toBe("original")
    expect(root.style.getPropertyValue(key)).toBe("7px")
    expect(dark()).toBe(false)
  })

  it.each(["Collapse sidebar", "收起侧栏"])(
    "isolates covered toggles and mirrors visible ones (%s)",
    async (label) => {
      const button = document.createElement("button")
      button.dataset.testid = "sidebar-toggle"
      button.setAttribute("aria-label", label)
      button.getBoundingClientRect = () => new DOMRect(80, 15, 32, 32)
      const map = document.createElement("section")
      map.className = "dsh-synapse-overlay"
      document.body.append(button, map)
      const { toggle, toggleSidebar, sidebarCollapsed } = await mount()
      const collapsed = () => {
        const name = button.getAttribute("aria-label") ?? ""
        expect(name).toMatch(/侧边栏|sidebar/i)
        if (/展开|expand/i.test(name)) return true
        if (/收起|collapse/i.test(name)) return false
        return map.hasAttribute("data-sidebar-collapsed")
      }
      toggle()
      expect(collapsed()).toBe(true)
      toggle()
      expect(collapsed()).toBe(false)
      expect(toggleSidebar).not.toHaveBeenCalled()
      map.getBoundingClientRect = () => new DOMRect(0, 54, 800, 600)
      toggleSidebar()
      expect(collapsed()).toBe(true)
      toggle()
      expect(sidebarCollapsed.getSnapshot()).toBe(false)
      expect(collapsed()).toBe(false)
      root.dataset.fullscreen = ""
      toggle()
      expect(collapsed()).toBe(true)
      expect(sidebarCollapsed.getSnapshot()).toBe(false)
      map.hidden = true
      await Promise.resolve()
      expect(button.getAttribute("aria-label")).toBe(label)
      toggle()
      expect(sidebarCollapsed.getSnapshot()).toBe(true)
    },
  )

  it("projects one route immediately and groups threads by workspace", async () => {
    const { sessions, rows, route, groups, channel, workspace, thread } =
      await mount()
    expect(rows().b.retainedBy).toEqual({ mainView: 1 })
    const ref = sessions.retain("b", { source: "synapse" })
    route.set(() => ({ kind: "channel", channelId: "c1", threadId: "a" }))
    expect(rows().a.retainedBy).toEqual({ mainView: 1 })
    expect(rows().b.retainedBy).toEqual({ synapse: 1 })
    route.set(() => null)
    expect(rows().a.retainedBy).toEqual({})
    expect(groups()).toEqual([
      {
        workspaceId: "p",
        title: "Project",
        path: "/project",
        sessionIds: ["b"],
      },
    ])
    channel.set(() => [{ id: "c1", workspaceId: "p" }])
    expect(groups()).toMatchObject([{ sessionIds: ["a"] }])
    thread.set(() => [])
    expect(groups()).toMatchObject([{ sessionIds: [] }])
    workspace.set(() => [])
    expect(groups()).toEqual([])
    ref.release()
  })

  it("replaces the fallback session without route or project stores", async () => {
    const { open, rows, groups } = await mount(true)
    open("a")
    open("b")
    open("b")
    expect(rows().a.retainedBy).toEqual({})
    expect(rows().b.retainedBy).toEqual({ mainView: 1 })
    expect(groups()).toEqual([])
  })
})

describe("./client browser safety", () => {
  it("pulls zero node:* and zero React imports across its import closure", () => {
    const workbenchUiSrc = path.resolve(SRC_DIR, "../../workbench-ui/src")
    const visited = new Set<string>()
    const queue = [
      path.join(SRC_DIR, "client.ts"),
      path.join(SRC_DIR, "client-shims.ts"),
      path.join(SRC_DIR, "dsh-types.ts"),
      path.join(workbenchUiSrc, "index.ts"),
    ]
    const importPattern =
      /(?:from\s+|import\s*\(\s*|import\s+)["']([^"']+)["']/g
    while (queue.length > 0) {
      const file = queue.pop() as string
      if (visited.has(file)) continue
      visited.add(file)
      const source = readFileSync(file, "utf8")
      for (const match of source.matchAll(importPattern)) {
        const spec = match[1]
        expect(
          spec.startsWith("node:") ||
            spec === "react" ||
            spec.startsWith("react-") ||
            spec.startsWith("react/"),
          `${file} must not import "${spec}"`,
        ).toBe(false)
        if (spec.startsWith(".")) {
          const resolved = path.resolve(path.dirname(file), spec)
          queue.push(existsVariant(resolved) ?? resolved)
        }
      }
    }
  })
})

function existsVariant(resolved: string): string | undefined {
  // Bundler-style mapping: an explicit `.js` specifier resolves to the
  // `.ts`/`.tsx` source next to it.
  const stem = resolved.replace(/\.js$/, "")
  for (const candidate of [`${stem}.ts`, `${stem}.tsx`, resolved]) {
    try {
      readFileSync(candidate)
      return candidate
    } catch {}
  }
  return undefined
}
