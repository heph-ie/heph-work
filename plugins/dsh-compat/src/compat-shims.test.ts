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
import { constants, runInThisContext } from "node:vm"
import { zstdCompressSync, zstdDecompressSync } from "node:zlib"
import { AcpRuntimeService } from "@core/acp-runtime"
import { createStore, type MainRoute } from "@core/workbench-ui"
import { type DaemonHandle, startDaemon } from "@heph/daemon"
import { createHostContext, defaultProfilesDir } from "@heph/kernel"
import { type HephStore, openStore } from "@heph/store"
import { Context } from "cordis"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import {
  inspectDshCatalogEntry,
  inspectDshManifest,
} from "./capabilities/inspect.js"
import { installModuleLoader } from "./client/module-loader.js"
import type {
  DshSessionController,
  DshUiConversation,
  DshUiLayout,
  DshUiWorkspace,
  DshWorkspaceController,
} from "./client.js"
import { clientRuntimeComponent } from "./client-runtime.js"
import { registerDshEsmPeerHook } from "./host/esm-peer-hook.js"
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

async function startCompatDaemon(
  dbPath: string,
  homeDir = tmpDir("heph-home-"),
): Promise<DaemonHandle> {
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
    homeDir,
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
    expect(
      (await fetchState(daemon)).received.some(
        (entry) => entry[0] === "event" && entry[2] === 7,
      ),
    ).toBe(false)
    daemon.store.turns.complete({ turnId: turn3.id })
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
    vi.restoreAllMocks()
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
    const nav = {
      openThread: vi.fn(),
      closeMainView: vi.fn(),
      route: minimal ? undefined : route,
    }
    const turnEvent = createStore([
      {
        turnId: "t",
        id: "e",
        sequence: 1,
        kind: "text_delta",
        payload: "first",
      },
    ])
    const call = vi.fn(async (method: string, _params?: unknown) => {
      if (method === "dsh.sessions.list")
        return thread.getSnapshot().map((row) => ({ ...row, header: {} }))
      if (method === "dsh.sessions.prompt")
        return { ok: true, value: { accepted: true } }
      if (method === "dsh.sessions.create") return { id: "created" }
      if (method === "dsh.sessions.fork") return { id: "forked" }
      throw new Error(method)
    })
    let services!: {
      sessions: DshSessionController
      uiConversation: DshUiConversation
      uiWorkspace: DshUiWorkspace
      workspaces: DshWorkspaceController
      layout: DshUiLayout
    }
    const loader = installModuleLoader()
    const append = document.head.append.bind(document.head)
    vi.spyOn(document.head, "append").mockImplementation((...nodes) => {
      append(...nodes)
      for (const node of nodes) {
        if (!(node instanceof window.HTMLScriptElement)) continue
        loader.load({
          id: "fixture",
          factory: () => ({
            apply(ctx: typeof services) {
              services = ctx
            },
          }),
        })
        node.dispatchEvent(new window.Event("load"))
      }
    })
    await clientRuntimeComponent.apply(
      {
        provide: vi.fn(),
        plugin: vi.fn(),
        effect(setup) {
          cleanups.push(setup())
        },
      },
      {
        plugins: [{ id: "fixture", scriptUrl: "/fixture.js" }],
        stores: {
          thread,
          message: createStore([
            { id: "m", threadId: "a", authorType: "human", body: "hi" },
          ]),
          turn: createStore([{ id: "t", threadId: "a", status: "running" }]),
          turnEvent,
          ...(!minimal && { channel, workspace }),
        },
        nav,
        shellLayout: { sidebarCollapsed, toggleSidebar },
        client: { call },
      },
    )
    return {
      ...services,
      route,
      channel,
      workspace,
      thread,
      toggleSidebar,
      sidebarCollapsed,
      nav,
      call,
      turnEvent,
      rows: () => services.sessions.list.getSnapshot().byId,
      groups: () => services.workspaces.list.getSnapshot().items,
    }
  }

  it("runs a plugin's retained session, chat and mutation contracts", async () => {
    const { sessions, uiConversation, uiWorkspace, call, nav, turnEvent } =
      await mount()
    const ref = sessions.retain("a")
    await ref.ready
    expect(sessions.binding("a")).toBe(ref.binding)
    const blocks = [{ type: "text", text: "hi" }] as const
    expect(await ref.binding.session.prompt(blocks, "queue")).toEqual({
      ok: true,
      value: { accepted: true },
    })
    expect(call).toHaveBeenCalledWith("dsh.sessions.prompt", {
      sessionId: "a",
      blocks,
      mode: "queue",
    })
    const chat = uiConversation.binding("a").target("chat")
    const changed = vi.fn()
    const unsubscribe = chat.subscribe(changed)
    expect(chat.getSnapshot()?.nodes.get("message:m")?.text).toBe("hi")
    changed.mockClear()
    turnEvent.set((rows) => rows.map((row) => ({ ...row, payload: "updated" })))
    expect(changed).toHaveBeenCalledOnce()
    expect(chat.getSnapshot()?.legacy.partial?.blocks).toEqual([
      { kind: "text", text: "updated" },
    ])
    expect(nav.closeMainView).not.toHaveBeenCalled()
    expect(nav.openThread).not.toHaveBeenCalled()
    unsubscribe()
    ref[Symbol.dispose]()
    expect(sessions.binding("a")).toBeUndefined()
    const input = { sessionId: "a", atSeq: 4, increaseTitle: true }
    expect(await sessions.fork(input)).toBe("forked")
    expect(call).toHaveBeenCalledWith("dsh.sessions.fork", input)
    expect(await sessions.create()).toBe("created")
    expect(call).toHaveBeenCalledWith("dsh.sessions.create", {})
    uiWorkspace.openSession("a")
    expect(nav.openThread).toHaveBeenCalledWith({
      channelId: "c1",
      threadId: "a",
    })
  })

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

  it("mirrors host sidebar changes and releases the frame on disposal", async () => {
    const { layout, toggleSidebar, sidebarCollapsed } = await mount()
    const changed = vi.fn()
    layout.subscribe(changed)
    layout.toggleSidebar()
    expect(toggleSidebar).toHaveBeenCalledOnce()
    expect(sidebarCollapsed.getSnapshot()).toBe(true)
    expect(layout.panelInfo.getSnapshot().sidebarCollapsed).toBe(true)
    expect(root.hasAttribute("data-sidebar-collapsed")).toBe(true)
    expect(document.body.hasAttribute("data-sidebar-collapsed")).toBe(true)
    for (const dispose of cleanups.splice(0).reverse()) dispose()
    expect(root.hasAttribute("data-sidebar-collapsed")).toBe(false)
    expect(document.body.hasAttribute("data-sidebar-collapsed")).toBe(false)
    toggleSidebar()
    expect(changed).toHaveBeenCalledOnce()
    expect(document.querySelector("[data-compat-portal]")).toBeNull()
  })

  it("projects one route immediately and groups threads by workspace", async () => {
    const { sessions, rows, route, groups, channel, workspace, thread } =
      await mount()
    expect(rows().b.retainedBy).toEqual({ mainView: 1 })
    const ref = sessions.retain("b", { source: "synapse" })
    const panel = sessions.retain("b", { source: "synapse" })
    route.set(() => ({ kind: "channel", channelId: "c1", threadId: "a" }))
    expect(rows().b.retainedBy).toEqual({ synapse: 2 })
    expect(rows().a.retainedBy).toEqual({ mainView: 1 })
    panel.release()
    route.set(() => null)
    expect(rows().b.retainedBy).toEqual({ synapse: 1 })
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

  it("opens a thread without inventing a route or project", async () => {
    const { uiWorkspace, nav, rows, groups } = await mount(true)
    uiWorkspace.openSession("b")
    expect(nav.openThread).toHaveBeenCalledWith({
      channelId: "c2",
      threadId: "b",
    })
    expect(rows().a.retainedBy).toEqual({})
    expect(rows().b.retainedBy).toEqual({})
    expect(groups()).toEqual([])
  })
})

describe("./client browser safety", () => {
  it("pulls zero node:* and zero React imports across its import closure", () => {
    const workbenchUiSrc = path.resolve(SRC_DIR, "../../workbench-ui/src")
    const visited = new Set<string>()
    const queue = [
      path.join(SRC_DIR, "client.ts"),
      path.join(SRC_DIR, "dsh-types.ts"),
      path.join(workbenchUiSrc, "index.ts"),
    ]
    const importPattern =
      /(?:from\s+|import\s*\(\s*|import\s+)["']([^"']+)["']/g
    while (queue.length > 0) {
      const file = queue.pop() as string
      if (visited.has(file)) continue
      visited.add(file)
      const source = readFileSync(file, "utf8").replace(
        /export\s+type\s*\{[^}]*\}\s*from\s*["'][^"']+["']/g,
        "",
      )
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

it("keeps streaming, fork offsets and legacy log rebuilds aligned", async () => {
  const home = tmpDir("heph-stream-")
  const db = path.join(home, "data.db")
  const daemon = await startCompatDaemon(db, home)
  const { store } = daemon
  const { threadId, agentId } = seedGraph(store)
  const file = path.join(
    home,
    "sessions",
    "heph",
    threadId,
    "session.jsonl.zstd",
  )
  const lines = () =>
    zstdDecompressSync(readFileSync(file))
      .toString()
      .trim()
      .split("\n")
      .map((x) => JSON.parse(x))
  let expected: unknown
  try {
    const start = (triggerSequence: number) =>
      store.turns.start({
        threadId,
        agentProfileId: agentId,
        memberSessionId: store.memberSessions.listByThread(threadId)[0].id,
        triggerSequence,
      })
    const turn = start(3)
    const append = (kind: TurnEventKind, ...chunks: string[]) => {
      for (const text of chunks)
        store.turnEvents.append({ turnId: turn.id, kind, payload: { text } })
    }
    append("text_delta", "[", "spec]", "(/path", "/to/file", ".md)")
    append("tool_call", "")
    append("tool_result", "")
    append("thinking", "why", "?")
    append("text_delta", "all", " ", "done")
    expect(lines().at(-1)).toMatchObject({ seq: 10, data: { text: "why?" } })
    store.turns.complete({ turnId: turn.id })
    const events = daemon.ctx.sessions.snapshotEvents(threadId)
    expect(events.slice(7)).toMatchObject([
      {
        seq: 7,
        type: "assistant/message",
        data: { message: { content: [{ text: "[spec](/path/to/file.md)" }] } },
      },
      { seq: 8, type: "tool/call" },
      { seq: 9, type: "tool/result" },
      { seq: 10, data: { text: "why?" } },
      { seq: 11, data: { message: { content: [{ text: "all done" }] } } },
    ])
    expect(lines().slice(1)).toEqual(events)
    const next = start(4)
    store.turnEvents.append({
      turnId: next.id,
      kind: "text_delta",
      payload: { text: "next" },
    })
    store.turns.complete({ turnId: next.id })
    const fork = await daemon.ctx.sessions.fork({
      sessionId: threadId,
      atSeq: 13,
    })
    expect(store.threads.get(fork.id)?.forkFromTurnId).toBe(next.id)
    expect(fork.inheritedEventCount).toBe(13)
    expect(daemon.ctx.sessions.session(fork.id)?.inheritedEventCount).toBe(13)
    const nested = await daemon.ctx.sessions.fork({
      sessionId: fork.id,
      atSeq: 2,
    })
    expect(nested.inheritedEventCount).toBe(2)
    expect(daemon.ctx.sessions.snapshotEvents(nested.id)).toEqual(
      events.slice(0, 2),
    )
    for (const [index, finish] of (["cancel", "fail"] as const).entries()) {
      const { id } = start(index + 5)
      for (const text of ["a", "b"])
        store.turnEvents.append({
          turnId: id,
          kind: "text_delta",
          payload: { text },
        })
      store.turns[finish](id)
      expect(lines().at(-1)).toMatchObject({
        seq: index + 13,
        data: { message: { content: [{ text: "ab" }] } },
      })
    }
    expected = daemon.ctx.sessions.snapshotEvents(threadId)
    expect(lines().slice(1)).toEqual(expected)
    expect(daemon.ctx.sessions.snapshotEvents(fork.id)).toHaveLength(13)
  } finally {
    await daemon.stop()
  }
  writeFileSync(
    file,
    zstdCompressSync(Buffer.from('{"seq":0,"type":"assistant/message"}\n')),
  )
  const restarted = await startCompatDaemon(db, home)
  try {
    const [header, ...events] = lines()
    expect(header).toMatchObject({ hephLogVersion: 2 })
    expect(events).toEqual(expected)
  } finally {
    await restarted.stop()
  }
})

it("assesses published, client-only, unbuilt and incompatible DSH packages", () => {
  const name = "dsh-synapse"
  for (const result of [
    inspectDshCatalogEntry({ npm: name }),
    inspectDshManifest({ name, dsh: {} }),
  ]) {
    expect(result).toMatchObject({
      level: "unverified",
      recommendedSpec: "npm:dsh-synapse",
    })
    expect(result.verified).toBeFalsy()
  }
  const dir = tmpDir("heph-unbuilt-")
  for (const entry of [
    { main: "dist/index.js" },
    { exports: { ".": { import: "./dist/index.js" } } },
  ]) {
    expect(inspectDshManifest({ name, dsh: {}, ...entry }, { dir }).level).toBe(
      "unsupported",
    )
  }
  const market = {
    name: "dshmarket",
    dsh: {
      client: {
        entry: "./client.js",
        inject: ["slots", "settings", "@deepseek-ai/dsh-client-locale"],
      },
    },
  }
  expect(inspectDshManifest(market).level).toBe("partial")
  expect(inspectDshManifest({ ...market, main: "host.js" })).toMatchObject({
    level: "partial",
  })
  for (const dsh of [
    { client: { external: ["@deepseek-ai/dsh-client-ui-dockkit"] } },
    { client: { inject: ["missing"] } },
    { client: { inject: ["gateway"] } },
    { host: { inject: ["pluginManager"] } },
  ]) {
    expect(inspectDshManifest({ name, dsh }).level).toBe("unsupported")
  }
})

it("loads offline DSH peers from an external ESM file using host Cordis", async () => {
  const dir = tmpDir("heph-peer-")
  const file = path.join(dir, "external.mjs")
  writeFileSync(
    file,
    `
 import z from "@deepseek-ai/schemastery"
 import {settingsNamespace} from "@deepseek-ai/dsh-settings"
 export { Context } from "@deepseek-ai/cordis"
 export const config=z.object({enabled:z.boolean().default(true).description("Enable")})({})
 export const namespace=settingsNamespace("dsh-market")
 `,
  )
  const release = registerDshEsmPeerHook([dir])
  const releaseAgain = registerDshEsmPeerHook([dir])
  releaseAgain()
  // Bypass Vite’s module runner so Node invokes the registered loader.
  const nativeImport = runInThisContext("(url) => import(url)", {
    importModuleDynamically: constants.USE_MAIN_CONTEXT_DEFAULT_LOADER,
  })
  const outside = path.join(tmpDir("heph-non-adopted-"), "outside.mjs")
  writeFileSync(outside, 'export { Context } from "@deepseek-ai/cordis"')
  await expect(nativeImport(pathToFileURL(outside).href)).rejects.toMatchObject(
    { code: "ERR_MODULE_NOT_FOUND" },
  )
  const mod = await nativeImport(pathToFileURL(file).href)
  expect(mod.Context).toBe(Context)
  expect(mod.config).toEqual({ enabled: true })
  expect(mod.namespace).toBe("dsh-market")
  release()
  await expect(
    nativeImport(`${pathToFileURL(file).href}?disposed`),
  ).rejects.toMatchObject({ code: "ERR_MODULE_NOT_FOUND" })
})
