import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs"
import os from "node:os"
import path from "node:path"
import type {
  GitCredentialProvider,
  GitCredentialRequest,
} from "@heph/plugin-sdk/host"
import { DecisionGateSchema } from "@heph/protocol"
import { EffectWorkerPool, type HephStore, openStore } from "@heph/store"
import { afterEach, describe, expect, it } from "vitest"
import {
  createHostContext,
  createSandboxedHostContext,
  dumpConfig,
  type HostContext,
  loadPatchTree,
  PathWriteLock,
  type PluginEntry,
  PluginManager,
  parsePluginSpec,
} from "./index.js"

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

function createGraph(store: HephStore): {
  workspaceId: string
  threadId: string
} {
  const workspace = store.workspaces.create({
    name: "demo",
    rootPath: "/tmp/demo",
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

function writeProfilesDir(profile: string, patch: string): string {
  const dir = tmpDir("heph-profiles-")
  writeFileSync(path.join(dir, `${profile}.cordis.patch.yml`), patch, "utf8")
  return dir
}

describe("Git credentials", () => {
  const request: GitCredentialRequest = {
    operation: "pull",
    protocol: "https",
    host: "example.test",
    path: "team/repo.git",
    signal: new AbortController().signal,
  }
  const provider: GitCredentialProvider = {
    id: "forge",
    async resolve(input) {
      return input.host === request.host
        ? {
            kind: "matched",
            lease: {
              accountId: "alpha",
              username: "git",
              async readSecret() {
                throw new Error("unexpected secret read")
              },
            },
          }
        : { kind: "none" }
    },
  }

  async function setup(...providers: GitCredentialProvider[]) {
    const ctx = createHostContext({
      homeDir: tmpDir("heph-home-"),
      profile: "test",
      profilesDir: writeProfilesDir("test", "plugins: { forge: {} }"),
      store: openStore(":memory:"),
      resolvePlugin: () => (fiber) => {
        const sandbox = createSandboxedHostContext(fiber as HostContext, {
          pluginId: "forge",
          permissions: new Set(["gitCredentials"]),
        })
        for (const item of providers) sandbox.gitCredentials.register(item)
      },
    })
    await ctx.start()
    return ctx
  }

  it("gates registration, keeps resolution private and disposes providers with their fiber", async () => {
    const ctx = await setup(provider)
    const sandbox = createSandboxedHostContext(ctx, {
      pluginId: "heph.git-diff",
      permissions: new Set(),
    })
    expect(Object.keys(sandbox.gitCredentials)).toEqual(["register"])
    expect(sandbox.gitTransport).toBeUndefined()
    expect(() => sandbox.gitCredentials.register(provider)).toThrow(
      /Permission/,
    )
    expect(() => ctx.gitCredentials.register(provider)).toThrow(/duplicate/)
    expect(await ctx.gitCredentials.resolve(request)).toMatchObject({
      kind: "matched",
    })
    expect(
      await ctx.gitCredentials.resolve({ ...request, host: "other.test" }),
    ).toEqual({ kind: "none" })
    expect(
      await ctx.gitCredentials.resolve({ ...request, accountId: "deleted" }),
    ).toEqual({ kind: "error", code: "ACCOUNT_MISSING" })
    await ctx.dispose()
    expect(await ctx.gitCredentials.resolve(request)).toEqual({ kind: "none" })
    ctx.store.db.close()
  })

  it("rejects competing matches and masks provider exceptions", async () => {
    const ctx = await setup(provider, { ...provider, id: "other" })
    expect(await ctx.gitCredentials.resolve(request)).toEqual({
      kind: "error",
      code: "ACCOUNT_AMBIGUOUS",
    })
    await ctx.dispose()
    ctx.store.db.close()
    const failing = await setup({
      id: "bad",
      async resolve() {
        throw new Error("secret-canary")
      },
    })
    expect(await failing.gitCredentials.resolve(request)).toEqual({
      kind: "error",
      code: "SECRET_UNAVAILABLE",
    })
    await failing.dispose()
    failing.store.db.close()
  })
})

describe("agent tool registry", () => {
  const spec = {
    name: "my_tool",
    routing: { intent: "my-tool", guidance: "Use my_tool to read data." },
    risk: "read" as const,
    description: "Read data",
    inputJsonSchema: { type: "object" },
    handler: () => "result",
  }

  it("validates names, stamps native scopes and releases registrations on disposal", async () => {
    const ctx = createHostContext({
      homeDir: tmpDir("heph-home-"),
      profile: "test",
      profilesDir: writeProfilesDir("test", "plugins: { first: {} }"),
      store: openStore(":memory:"),
      resolvePlugin: () => (fiber) => {
        fiber.agentTools.register(spec)
      },
    })
    await ctx.start()
    expect(ctx.agentTools.list()).toEqual([{ ...spec, pluginId: "first" }])
    expect(ctx.agentTools.get(spec.name)).toBe(ctx.agentTools.list()[0])
    const sandbox = createSandboxedHostContext(ctx, {
      pluginId: "second",
      permissions: new Set(["agentTools"]),
    })
    const routing = ctx.agentTools.get(spec.name)?.routing
    expect(routing).not.toBe(spec.routing)
    expect(Object.isFrozen(routing)).toBe(true)
    for (const invalid of [
      { intent: "a".repeat(65) },
      { guidance: " " },
      { guidance: "a".repeat(257) },
      { guidance: "first\nsecond" },
    ]) {
      expect(() =>
        sandbox.agentTools.register({
          ...spec,
          name: "bad_routing",
          routing: { ...spec.routing, ...invalid },
        }),
      ).toThrow()
    }
    expect(sandbox.agentTools.list()).toEqual([])
    expect(sandbox.agentTools.get(spec.name)).toBeUndefined()
    expect(() => sandbox.agentTools.register(spec)).toThrow(/duplicate/i)
    for (const name of ["", "x", "a".repeat(65), "a-b", "Ab", "1abc", "_tool"])
      expect(() => sandbox.agentTools.register({ ...spec, name })).toThrow(
        /invalid/i,
      )
    for (const name of [
      "list_team_agents",
      "delegate_task",
      "task_status",
      "task_send",
      "task_cancel",
      "thread_read",
      "pending_request",
      "ask_parent",
      "ask_human_gate",
      "thread_post_artifact",
      "check_user_feedback",
      "workspace_list_threads",
      "workspace_search_messages",
    ])
      expect(() => sandbox.agentTools.register({ ...spec, name })).toThrow(
        /reserved/i,
      )
    await ctx.dispose()
    expect(ctx.agentTools.list()).toEqual([])
    expect(ctx.agentTools.get(spec.name)).toBeUndefined()
  })
})

describe("native plugin storage", () => {
  it("isolates fiber storage and persists private JSON after disposal", async () => {
    const homeDir = tmpDir("heph-home-")
    const ctx = createHostContext({
      homeDir,
      profile: "test",
      profilesDir: writeProfilesDir(
        "test",
        "plugins: { first: {}, second: {} }",
      ),
      store: openStore(":memory:"),
      resolvePlugin: (id) => (fiber) => {
        fiber.storage.writeJson("cfg", { id })
        fiber.rpc.register({
          method: id,
          handler: () => fiber.storage.readJson("cfg"),
        })
      },
    })
    await ctx.start()
    for (const id of ["first", "second"]) {
      expect(await ctx.rpc.dispatch(id, {})).toEqual({ id })
      const file = path.join(homeDir, "plugin-data", id, "cfg.json")
      expect(statSync(file).mode & 0o777).toBe(0o600)
    }
    await ctx.dispose()
    const storage = ctx.storageFor("first")
    expect(storage.readJson("cfg")).toEqual({ id: "first" })
    expect(() => storage.writeJson("cfg", 1n)).toThrow()
    expect(storage.readJson("cfg")).toEqual({ id: "first" })
    storage.writeJson("cfg", { updated: true })
    expect(ctx.storageFor("first").readJson("cfg")).toEqual({ updated: true })
    storage.delete("cfg")
    expect(storage.readJson("cfg")).toBeUndefined()
    expect(ctx.storageFor("second").readJson("cfg")).toEqual({ id: "second" })
  })

  it("rejects traversal, unsafe keys and symlink escapes", () => {
    const ctx = createHostContext({
      homeDir: tmpDir("heph-home-"),
      profile: "test",
      profilesDir: writeProfilesDir("test", "plugins: {}"),
      store: openStore(":memory:"),
    })
    const storage = ctx.storageFor("@scope/pkg")
    expect(storage.dataDir).not.toBe(ctx.storageFor("_scope_pkg").dataDir)
    for (const bad of [
      "../escape",
      "sub/../escape",
      "/tmp",
      "C:\\temp",
      "..",
    ]) {
      expect(() => storage.resolvePath("sub", bad)).toThrow()
    }
    for (const bad of ["", ".", "..", "sub/file", "../escape"]) {
      expect(() => storage.writeJson(bad, {})).toThrow()
      expect(() => storage.readJson(bad)).toThrow()
      expect(() => storage.delete(bad)).toThrow()
    }
    symlinkSync(os.tmpdir(), storage.resolvePath("link"))
    expect(() => storage.resolvePath("link", "outside")).toThrow()
  })
})

describe("@heph/kernel patch loader", () => {
  it("merges bundled → overlay → extra layers deterministically with helper injection", () => {
    const profilesDir = writeProfilesDir(
      "test",
      [
        "plugins:",
        '  "@core/channel-bus":',
        "    enabled: true",
        "    backlog: 10",
      ].join("\n"),
    )
    const homeDir = tmpDir("heph-home-")
    const overlayDir = path.join(homeDir, "profiles")
    mkdirSync(overlayDir, { recursive: true })
    writeFileSync(
      path.join(overlayDir, "test.cordis.patch.yml"),
      [
        "plugins:",
        '  "@core/channel-bus":',
        "    backlog: 42",
        '  "extra/plugin":',
        "    enabled: true",
        `    dataDir: !helper [homePath, sample]`,
      ].join("\n"),
      "utf8",
    )
    const extra = path.join(tmpDir("heph-extra-"), "extra.patch.yml")
    writeFileSync(
      extra,
      ["plugins:", '  "extra/plugin":', "    workers: 2"].join("\n"),
      "utf8",
    )

    const tree = loadPatchTree(
      path.join(profilesDir, "test.cordis.patch.yml"),
      [extra],
      { homePath: (arg) => `/data/${String(arg)}` },
      { homeDir },
    )
    expect(tree.plugins["@core/channel-bus"]).toEqual({
      enabled: true,
      backlog: 42,
    })
    expect(tree.plugins["extra/plugin"]).toEqual({
      enabled: true,
      dataDir: "/data/sample",
      workers: 2,
    })

    const dump1 = dumpConfig(tree)
    expect(dump1).toContain('"@core/channel-bus"')
    expect(dump1.indexOf('"@core/channel-bus"')).toBeLessThan(
      dump1.indexOf('"extra/plugin"'),
    )
    expect(dumpConfig(tree)).toBe(dump1)
  })

  it("throws on unknown helper functions and missing patch files", () => {
    const profilesDir = writeProfilesDir("test", "plugins: {}\n")
    expect(() =>
      loadPatchTree(path.join(profilesDir, "missing.cordis.patch.yml")),
    ).toThrow(/not found/)
    const extra = path.join(tmpDir("heph-extra-"), "bad.yml")
    writeFileSync(extra, "x: !helper [nope]\n", "utf8")
    expect(() =>
      loadPatchTree(path.join(profilesDir, "test.cordis.patch.yml"), [extra]),
    ).toThrow(/unknown helper/)
  })
})

describe("@heph/kernel host context", () => {
  it("isolates resolution and fiber errors while stripping metadata from plugin config", async () => {
    const profilesDir = writeProfilesDir(
      "test",
      `plugins:
  missing: {}
  broken: {}
  failed: {}
  healthy:
    enabled: true
    source: demo
    version: '1'
    dir: /test
    workers: 4
`,
    )
    let received: unknown
    const errors: string[] = []
    const ctx = createHostContext({
      store: openStore(":memory:"),
      profile: "test",
      homeDir: tmpDir("heph-home-"),
      profilesDir,
      logger: (message) => errors.push(message),
      resolvePlugin(id) {
        if (id === "missing") return undefined
        if (id === "broken") throw new Error("bad resolver")
        if (id === "failed")
          return async () => {
            throw new Error("bad fiber")
          }
        return (_ctx, config) => {
          received = config
        }
      },
    })
    await ctx.start()
    expect(received).toEqual({ workers: 4 })
    expect(ctx.plugins).toMatchObject([
      { id: "missing", status: "error" },
      {
        id: "broken",
        status: "error",
        error: expect.stringContaining("bad resolver"),
      },
      {
        id: "failed",
        status: "error",
        error: expect.stringContaining("bad fiber"),
      },
      {
        id: "healthy",
        status: "active",
        source: "demo",
        version: "1",
        dir: "/test",
      },
    ])
    expect(errors.length).toBeGreaterThanOrEqual(3)
    await ctx.dispose()
  })

  it("keeps missing services and plugin health reports visible after startup", async () => {
    const ctx = createHostContext({
      store: openStore(":memory:"),
      profile: "test",
      homeDir: tmpDir("heph-home-"),
      profilesDir: writeProfilesDir(
        "test",
        "plugins: { native: {}, reporting: {} }",
      ),
      resolvePluginMeta(id) {
        if (id === "native")
          return { component: { inject: ["indexer"], apply() {} } }
        return {
          component(context) {
            const host = context as HostContext
            host.reportHealth({
              host: "blocked",
              missingServices: ["search"],
            })
            host.reportHealth({ client: "pending" })
          },
        }
      },
    })
    await ctx.start()
    expect(ctx.plugins).toMatchObject([
      {
        id: "native",
        status: "blocked",
        health: {
          host: "blocked",
          missingServices: ["indexer"],
          capabilityGaps: [{ side: "host", capability: "indexer" }],
        },
      },
      {
        id: "reporting",
        status: "blocked",
        health: {
          host: "blocked",
          missingServices: ["search"],
          client: "pending",
        },
      },
    ])
    await ctx.dispose()
  })

  it("fails fast for unresolved baseline components", () => {
    expect(() =>
      createHostContext({
        store: openStore(":memory:"),
        profile: "test",
        homeDir: tmpDir("heph-home-"),
        profilesDir: writeProfilesDir("test", "plugins: {}"),
        baselinePlugins: { required: { enabled: true } },
      }),
    ).toThrow(/required/)
  })

  it("resolves and awaits tree plugins via ctx.start()", async () => {
    const store = openStore(":memory:")
    const profilesDir = writeProfilesDir("headless", "plugins: {}\n")
    const extra = path.join(tmpDir("heph-extra-"), "plugins.yml")
    writeFileSync(
      extra,
      ["plugins:", '  "test/tree-plugin":', "    enabled: true"].join("\n"),
      "utf8",
    )
    const ctx = createHostContext({
      store,
      profile: "headless",
      homeDir: tmpDir("heph-home-"),
      profilesDir,
      extraPatches: [extra],
      resolvePlugin: (id) =>
        id === "test/tree-plugin"
          ? (sub) => {
              sub.http.register({
                method: "GET",
                path: "/tree/route",
                handler: async () => ({ status: 200, body: "ok" }),
              })
            }
          : undefined,
    })
    await ctx.start()
    expect(ctx.http.has("GET", "/tree/route")).toBe(true)
    await ctx.dispose()
  })

  it("scopes normalized commands to their registering fiber", async () => {
    const ctx = createHostContext({
      store: openStore(":memory:"),
      profile: "headless",
      homeDir: tmpDir("heph-home-"),
      profilesDir: writeProfilesDir("headless", "plugins: {}"),
    })
    const metadata = {
      name: "echo",
      description: "Echo input",
      usage: "/echo text",
      pluginId: "demo",
    }
    const fork = ctx.plugin((sub) => {
      sub.commands.register({
        ...metadata,
        name: " /echo ",
        handler: async (input) => ({
          ok: true,
          card: { kind: "command", name: "echo", payload: input },
        }),
      })
    })
    await fork
    expect(ctx.commands.list()).toEqual([metadata])
    const input = {
      args: "hello",
      channelId: "room",
      threadId: "t",
      workspaceId: "w",
    }
    expect(await ctx.commands.execute("/echo", input)).toEqual({
      ok: true,
      card: { kind: "command", name: "echo", payload: input },
    })
    const handler = () => ({ ok: true })
    expect(() => ctx.commands.register({ ...metadata, handler })).toThrow(
      /duplicate/,
    )
    expect(() =>
      ctx.commands.register({ ...metadata, name: " / ", handler }),
    ).toThrow(/name/)
    await fork.dispose()
    expect(ctx.commands.list()).toEqual([])
    expect(await ctx.commands.execute("echo", input)).toMatchObject({
      ok: false,
      error: expect.any(String),
    })
    await ctx.dispose()
  })

  it("restores plugin MCP registrations when user overrides are deleted", async () => {
    const store = openStore(":memory:")
    const ctx = createHostContext({
      store,
      profile: "headless",
      homeDir: tmpDir("heph-home-"),
      profilesDir: writeProfilesDir("headless", "plugins: {}"),
    })
    const plugin = { id: "demo", command: "plugin" }
    const user = { ...plugin, command: "user" }
    const layer = { layer: "user_override" } as const
    const fiber = ctx.plugin((scope) => scope.mcpRegistry.register(plugin))
    await fiber
    ctx.mcpRegistry.upsert(user, layer)
    expect(ctx.mcpRegistry.listAll()).toEqual([user])
    expect(ctx.mcpRegistry.remove(plugin.id, layer)).toBe(true)
    expect(ctx.mcpRegistry.listAll()).toEqual([plugin])
    expect(ctx.mcpRegistry.remove(plugin.id, layer)).toBe(false)
    await fiber.dispose()
    ctx.mcpRegistry.upsert(user, layer)
    const reloaded = ctx.plugin((scope) => scope.mcpRegistry.register(plugin))
    await reloaded
    expect(ctx.mcpRegistry.listAll()).toEqual([user])
    await reloaded.dispose()
    ctx.mcpRegistry.remove(plugin.id, layer)
    expect(ctx.mcpRegistry.listAll()).toEqual([])
    await ctx.dispose()
  })

  it("keeps missing-handler effects pending until replay after registration", async () => {
    const pool = new EffectWorkerPool()
    const store = openStore(":memory:", {
      workerPool: pool,
      effectHandler: (effect): Promise<void> => ctx.effects.dispatch(effect),
    })
    const ctx: HostContext = createHostContext({
      store,
      profile: "headless",
      homeDir: tmpDir("heph-home-"),
      profilesDir: writeProfilesDir("headless", "plugins: {}\n"),
    })
    try {
      store.orchestrator.dispatch({
        type: "workspace.create",
        name: "demo",
        rootPath: "/tmp/demo",
        effects: [{ lane: "worktree", kind: "cleanup", payload: {} }],
      })
      await pool.idle()
      const pending = store.outbox.listPending()
      expect(pending).toMatchObject([{ kind: "cleanup" }])
      expect(
        store
          .sql("SELECT attempts, last_error, claim_id FROM outbox_effects")
          .get(),
      ).toMatchObject({
        attempts: 0,
        last_error: expect.stringContaining("cleanup"),
        claim_id: null,
      })
      const calls: string[] = []
      const fork = ctx.plugin((sub) =>
        sub.effects.register("cleanup", (effect) => {
          calls.push(effect.id)
        }),
      )
      await fork
      store.orchestrator.replayPending(pending)
      await pool.idle()
      expect(calls).toEqual([pending[0].id])
      expect(
        store.sql("SELECT status FROM outbox_effects").get(),
      ).toMatchObject({ status: "done" })
    } finally {
      await pool.shutdown()
      await ctx.dispose()
      if (store.db.isOpen) store.db.close()
    }
  })

  it("auto-unregisters http/ws routes, rpc methods and mcp servers on fiber disposal", async () => {
    const store = openStore(":memory:")
    const profilesDir = writeProfilesDir("headless", "plugins: {}\n")
    const ctx = createHostContext({
      store,
      profile: "headless",
      homeDir: tmpDir("heph-home-"),
      profilesDir,
    })
    let calls = 0
    const effect = {
      id: "1",
      kind: "cleanup",
      lane: "worktree",
      payload: {},
    } as const
    const fork = ctx.plugin((sub) => {
      sub.effects.register(effect.kind, () => {
        calls++
      })
      sub.http.register({
        method: "GET",
        path: "/plugin/ping",
        handler: async () => ({ status: 200, body: "pong" }),
      })
      sub.http.register({
        kind: "ws",
        path: "/plugin/ws",
        handler: () => {},
      })
      sub.rpc.register({
        method: "plugin.echo",
        handler: async (params) => params,
      })
      sub.mcpRegistry.register({ id: "zotero", command: "zotero-mcp" })
    })
    await fork
    expect(ctx.http.has("GET", "/plugin/ping")).toBe(true)
    expect(ctx.http.hasWs("/plugin/ws")).toBe(true)
    await ctx.effects.dispatch(effect)
    expect(calls).toBe(1)
    expect(ctx.rpc.has("plugin.echo")).toBe(true)
    expect(ctx.mcpRegistry.listAll().map((m) => m.id)).toEqual(["zotero"])

    expect(() =>
      ctx.http.register({
        method: "GET",
        path: "/plugin/ping",
        handler: async () => ({ status: 200 }),
      }),
    ).toThrow(/duplicate/)

    await fork.dispose()
    expect(ctx.http.has("GET", "/plugin/ping")).toBe(false)
    expect(ctx.http.hasWs("/plugin/ws")).toBe(false)
    await expect(ctx.effects.dispatch(effect)).rejects.toThrow(/cleanup/)
    expect(calls).toBe(1)
    expect(ctx.rpc.has("plugin.echo")).toBe(false)
    expect(ctx.mcpRegistry.listAll()).toEqual([])
    await ctx.dispose()
  })

  it("matches prefix routes with exact-over-prefix and method-over-wildcard precedence", async () => {
    const store = openStore(":memory:")
    const profilesDir = writeProfilesDir("headless", "plugins: {}\n")
    const ctx = createHostContext({
      store,
      profile: "headless",
      homeDir: tmpDir("heph-home-"),
      profilesDir,
    })
    const responder = (tag: string) => async () => ({ status: 200, body: tag })
    ctx.http.register({
      method: "GET",
      path: "/plug/api/status",
      handler: responder("exact"),
    })
    ctx.http.register({
      method: "*",
      path: "/plug/api/status",
      handler: responder("exact-star"),
    })
    ctx.http.register({
      match: "prefix",
      method: "GET",
      path: "/plug/api",
      handler: responder("prefix-get"),
    })
    ctx.http.register({
      match: "prefix",
      method: "*",
      path: "/plug/api",
      handler: responder("prefix-star"),
    })
    await ctx.start()
    // Exact over `*`-exact.
    expect(ctx.http.lookup("GET", "/plug/api/status") === undefined).toBe(false)
    const exact = await ctx.http.lookup(
      "GET",
      "/plug/api/status",
    )?.({
      url: "/plug/api/status",
    } as never)
    expect(exact?.body).toBe("exact")
    const exactStar = await ctx.http.lookup(
      "POST",
      "/plug/api/status",
    )?.({ url: "/plug/api/status" } as never)
    expect(exactStar?.body).toBe("exact-star")
    // Prefix matches siblings under the prefix, never same-level neighbours.
    expect(ctx.http.has("GET", "/plug/api/items")).toBe(true)
    expect(ctx.http.has("GET", "/plug/api")).toBe(true)
    expect(ctx.http.has("GET", "/plug/api-extra")).toBe(false)
    expect(ctx.http.has("GET", "/other")).toBe(false)
    // Longest matching prefix wins; method prefix beats `*` prefix at equal length.
    ctx.http.register({
      match: "prefix",
      method: "*",
      path: "/plug",
      handler: responder("prefix-short"),
    })
    const nested = await ctx.http.lookup(
      "GET",
      "/plug/api/items",
    )?.({ url: "/plug/api/items" } as never)
    expect(nested?.body).toBe("prefix-get")
    const otherMethod = await ctx.http.lookup(
      "DELETE",
      "/plug/api/items",
    )?.({ url: "/plug/api/items" } as never)
    expect(otherMethod?.body).toBe("prefix-star")
    const fallback = await ctx.http.lookup(
      "PATCH",
      "/plug/other",
    )?.({ url: "/plug/other" } as never)
    expect(fallback?.body).toBe("prefix-short")
    await ctx.dispose()
  })

  it("rejects duplicate prefix registrations and tears prefix routes down on dispose", async () => {
    const store = openStore(":memory:")
    const profilesDir = writeProfilesDir("headless", "plugins: {}\n")
    const ctx = createHostContext({
      store,
      profile: "headless",
      homeDir: tmpDir("heph-home-"),
      profilesDir,
    })
    const handler = async () => ({ status: 200, body: "x" })
    const fork = ctx.plugin((sub) => {
      sub.http.register({
        match: "prefix",
        method: "*",
        path: "/plug",
        handler,
      })
    })
    await fork
    expect(ctx.http.has("GET", "/plug/anything")).toBe(true)
    expect(() =>
      ctx.http.register({
        match: "prefix",
        method: "*",
        path: "/plug",
        handler,
      }),
    ).toThrow(/duplicate/)
    // Same key with a different match kind is a distinct route.
    expect(() =>
      ctx.http.register({ method: "*", path: "/plug", handler }),
    ).not.toThrow()
    await fork.dispose()
    expect(ctx.http.has("GET", "/plug/anything")).toBe(false)
    await ctx.dispose()
  })

  it("fires gate hooks on gate events, unsubscribes on dispose and exposes no resolve surface", async () => {
    const store = openStore(":memory:")
    const { workspaceId, threadId } = createGraph(store)
    const profilesDir = writeProfilesDir("headless", "plugins: {}\n")
    const ctx = createHostContext({
      store,
      profile: "headless",
      homeDir: tmpDir("heph-home-"),
      profilesDir,
    })
    const events: unknown[] = []
    const fork = ctx.plugin((sub) => {
      sub.gates.registerHook((event) => {
        events.push(event)
      })
      sub.gates.registerHook(() => {
        throw new Error("hook failure must not break dispatch")
      })
    })
    await fork

    const gate = store.gates.raise({
      workspaceId,
      threadId,
      kind: "question",
      title: "Approve this plan?",
      payload: {},
    })
    expect(events).toHaveLength(1)
    const raised = events[0] as { type: string; payload: { gate: unknown } }
    expect(raised.type).toBe("gate.raised")
    expect(() => DecisionGateSchema.parse(raised.payload.gate)).not.toThrow()

    await fork.dispose()
    store.gates.cancel(gate.id)
    expect(events).toHaveLength(1)

    expect("resolve" in (ctx.gates as unknown as object)).toBe(false)
    await ctx.dispose()
  })
})

describe("@heph/kernel plugin manager", () => {
  it("parses local paths, remote refs and scoped npm specs", () => {
    expect(parsePluginSpec("~/foo")).toEqual({
      kind: "dir",
      dir: path.join(os.homedir(), "foo"),
    })
    expect(parsePluginSpec("../foo")).toEqual({ kind: "dir", dir: "../foo" })
    expect(parsePluginSpec("github:owner/repo#feature/foo")).toEqual({
      kind: "git",
      url: "https://github.com/owner/repo.git",
      ref: "feature/foo",
    })
    expect(parsePluginSpec("git@github.com:owner/repo.git#v2")).toEqual({
      kind: "git",
      url: "git@github.com:owner/repo.git",
      ref: "v2",
    })
    expect(parsePluginSpec("npm:@scope/pkg@1")).toEqual({
      kind: "npm",
      pkg: "@scope/pkg@1",
    })
  })

  it("installs only a GitHub subdirectory and applies data themes immediately", async () => {
    const homeDir = tmpDir("heph-home-")
    const manager = new PluginManager({
      homeDir,
      profilesDir: writeProfilesDir("test", "plugins: {}"),
    })
    const bin = tmpDir("heph-bin-")
    const manifest = {
      apiVersion: 1,
      id: "ocean",
      name: "Ocean",
      version: "1",
      kind: "theme",
      themes: [
        {
          id: "blue",
          label: "Blue",
          appearance: "dark",
          path: "themes/blue.json",
        },
      ],
    }
    writeFileSync(
      path.join(bin, "git"),
      `#!/bin/sh
set -eu
test "$1 $2 $3 $4 $5 $6" = "clone --depth 1 --branch main https://github.com/org/example.git"
mkdir -p "$7/plugins/demo/themes"
echo '{}' > "$7/plugins/demo/themes/blue.json"
echo '${JSON.stringify(manifest)}' > "$7/plugins/demo/heph-plugin.json"
echo '{"dependencies":{"test":"1"}}' > "$7/plugins/demo/package.json"
touch "$7/unrelated"
ln -s demo "$7/plugins/link"
`,
      { mode: 0o755 },
    )
    writeFileSync(path.join(bin, "npm"), "#!/bin/sh\nexit 1", { mode: 0o755 })
    const previous = process.env.PATH
    process.env.PATH = bin + path.delimiter + previous
    try {
      const source = "github:org/example/plugins/demo@main"
      const installed = await manager.install(source, "test")
      const dir = String(installed.dir)
      expect(path.dirname(dir)).toBe(path.join(homeDir, "plugins"))
      expect(installed).toMatchObject({
        id: "ocean",
        requiresRestart: false,
      })
      expect(existsSync(path.join(dir, "unrelated"))).toBe(false)
      for (const enabled of [false, true])
        expect(
          manager.setEnabled("ocean", enabled, "test").requiresRestart,
        ).toBe(false)
      expect(manager.remove("ocean", "test").requiresRestart).toBe(false)
      expect(existsSync(dir)).toBe(false)
      const repo = "https://github.com/org/example"
      for (const subdir of [
        "../demo",
        "/absolute",
        "plugins/../demo",
        "plugins/link",
        "C:\\demo",
      ])
        await expect(
          manager.install(repo, "test", { repo, ref: "main", path: subdir }),
        ).rejects.toThrow()
      expect(() => parsePluginSpec("github:org/example/../demo@main")).toThrow()
      const next = await manager.install(repo, "test", {
        repo,
        ref: "main",
        path: "plugins/demo",
      })
      expect(next.requiresRestart).toBe(false)
      expect(next.dir).not.toBe(dir)
      writeFileSync(
        path.join(String(next.dir), "heph-plugin.json"),
        JSON.stringify({ ...manifest, client: "index.js" }),
      )
      expect(manager.setEnabled("ocean", false, "test").requiresRestart).toBe(
        true,
      )
    } finally {
      if (previous === undefined) delete process.env.PATH
      else process.env.PATH = previous
    }
  })

  it("installs git host dependencies only when declared and disables scripts", async () => {
    const homeDir = tmpDir("heph-home-")
    const manager = new PluginManager({
      homeDir,
      profilesDir: writeProfilesDir("test", "plugins: {}"),
    })
    const bin = tmpDir("heph-bin-")
    writeFileSync(
      path.join(bin, "git"),
      `#!/bin/sh
set -eu
mkdir -p "$5"
touch "$5/entry.js"
echo '{"heph":{"id":"demo","apiVersion":1,"version":"1.0","kind":"host","name":"Demo","host":"entry.js"}}' > "$5/package.json"
case "$4" in
  */broken.git) rm "$5/entry.js";;
  */deps.git) echo '{"dependencies":{"lib":"1"},"heph":{"id":"demo","apiVersion":1,"version":"2.0","kind":"host","name":"Demo","host":"entry.js"}}' > "$5/package.json";;
esac
`,
      { mode: 0o755 },
    )
    writeFileSync(
      path.join(bin, "npm"),
      `#!/bin/sh
set -eu
test "$1 $2" = "install --ignore-scripts"
touch npm-ran
`,
      { mode: 0o755 },
    )
    const previous = process.env.PATH
    process.env.PATH = bin + path.delimiter + previous
    try {
      const first = await manager.install("github:org/empty", "test")
      expect(first).toMatchObject({
        id: "demo",
        version: "1.0",
        requiresRestart: true,
      })
      expect(existsSync(path.join(String(first.dir), "npm-ran"))).toBe(false)
      const updated = await manager.install("github:org/deps", "test")
      expect(existsSync(String(first.dir))).toBe(false)
      const marker = path.join(String(updated.dir), "npm-ran")
      expect(updated).toMatchObject({
        id: "demo",
        version: "2.0",
        requiresRestart: true,
      })
      expect(existsSync(marker)).toBe(true)
      await expect(
        manager.install("github:org/broken", "test"),
      ).rejects.toThrow()
      // A malformed overlay fails after publishing a new revision.
      writeFileSync(manager.overlayPath("broken"), "plugins: [")
      await expect(
        manager.install("github:org/empty", "broken"),
      ).rejects.toThrow()
      expect(manager.listOverlay("test").demo.version).toBe("2.0")
      expect(existsSync(marker)).toBe(true)
    } finally {
      if (previous === undefined) delete process.env.PATH
      else process.env.PATH = previous
    }
  })

  it("preserves metadata and configuration on toggles and only cleans managed paths", async () => {
    const homeDir = tmpDir("heph-home-")
    const manager = new PluginManager({
      homeDir,
      profilesDir: writeProfilesDir("test", "plugins: {}"),
    })
    const dir = tmpDir("heph-local-")
    const manifest = JSON.stringify({
      name: "demo",
      version: "1.2.3",
      heph: {
        apiVersion: 1,
        id: "demo",
        name: "Demo",
        kind: "host",
        host: "index.js",
        version: "1.2.3",
      },
    })
    writeFileSync(path.join(dir, "package.json"), manifest)
    const source = `dir:${dir}`
    expect(
      await manager.install(source, "test", {
        config: { workers: 2 },
        noEnable: true,
      }),
    ).toEqual({
      id: "demo",
      dir,
      source,
      version: "1.2.3",
      enabled: false,
      requiresRestart: true,
    })
    expect(manager.setEnabled("demo", true, "test")).toEqual({
      id: "demo",
      enabled: true,
      requiresRestart: true,
    })
    expect(manager.listOverlay("test").demo).toEqual({
      workers: 2,
      dir,
      source,
      version: "1.2.3",
      enabled: true,
    })
    manager.remove("demo", "test")
    expect(existsSync(dir)).toBe(true)
    const managed = path.join(homeDir, "plugins", "other")
    mkdirSync(managed, { recursive: true })
    writeFileSync(path.join(managed, "package.json"), manifest)
    await manager.install(managed, "test")
    expect(manager.listOverlay("test").demo.dir).toBe(managed)
    await manager.install(managed, "web", { noEnable: true })
    manager.remove("demo", "test")
    expect(existsSync(managed)).toBe(true)
    manager.remove("demo", "web")
    expect(existsSync(managed)).toBe(false)
    const linked = path.join(homeDir, "plugins", "linked")
    symlinkSync(path.dirname(dir), linked, "dir")
    await manager.install(path.join(linked, path.basename(dir)), "test")
    manager.remove("demo", "test")
    expect(existsSync(dir)).toBe(true)
  })

  it("records scoped npm packages and removes their private prefix", async () => {
    const homeDir = tmpDir("heph-home-")
    const manager = new PluginManager({
      homeDir,
      profilesDir: writeProfilesDir("test", "plugins: {}"),
    })
    const bin = tmpDir("heph-bin-")
    writeFileSync(
      path.join(bin, "npm"),
      `#!/bin/sh
set -eu
test "$1 $2 $3 $5 $6" = "install --ignore-scripts --prefix --no-audit --no-fund"
mkdir -p "$4/node_modules/@scope/demo"
if test "$7" = "@scope/demo@1"; then touch "$4/node_modules/@scope/demo/index.js"; fi
echo '{"name":"@scope/demo","version":"1.0.0","heph":{"apiVersion":1,"name":"demo","id":"scope.demo","kind":"host","host":"index.js","version":"1.0.0"}}' > "$4/node_modules/@scope/demo/package.json"
`,
      { mode: 0o755 },
    )
    const previous = process.env.PATH
    try {
      process.env.PATH = `${bin}${path.delimiter}${previous}`
      const result = await manager.install("npm:@scope/demo@1", "test")
      expect(result).toMatchObject({
        id: "scope.demo",
        version: "1.0.0",
        source: "npm:@scope/demo@1",
      })
      const dir = String(manager.listOverlay("test")[result.id].dir)
      expect(dir).toBe(result.dir)
      expect(dir.endsWith("/node_modules/@scope/demo")).toBe(true)
      const prefix = path.resolve(dir, "../../..")
      expect(path.dirname(prefix)).toBe(path.join(homeDir, "plugins"))
      expect(existsSync(dir)).toBe(true)
      await expect(
        manager.install("npm:@scope/demo@2", "test"),
      ).rejects.toThrow()
      expect(existsSync(path.join(dir, "index.js"))).toBe(true)
      expect(manager.listOverlay("test")[result.id].source).toBe(
        "npm:@scope/demo@1",
      )
      const web = await manager.install("npm:@scope/demo@1", "web")
      expect(web.dir).not.toBe(dir)
      const replacement = await manager.install("npm:@scope/demo@1", "test")
      expect(replacement.dir).not.toBe(dir)
      expect(existsSync(prefix)).toBe(false)
      expect(existsSync(String(web.dir))).toBe(true)
      manager.remove(result.id, "test")
      expect(existsSync(String(replacement.dir))).toBe(false)
      expect(manager.listOverlay("web")[web.id].dir).toBe(web.dir)
      expect(existsSync(path.join(String(web.dir), "index.js"))).toBe(true)
      manager.remove(web.id, "web")
      expect(existsSync(String(web.dir))).toBe(false)
    } finally {
      if (previous === undefined) delete process.env.PATH
      else process.env.PATH = previous
    }
  })

  it("installs and removes plugins in the user-home overlay", async () => {
    const profilesDir = writeProfilesDir(
      "desktop",
      ["plugins:", '  "bundled/plugin":', "    enabled: true"].join("\n"),
    )
    const homeDir = tmpDir("heph-home-")
    const manager = new PluginManager({ profilesDir, homeDir })

    expect(await manager.install("local/some-plugin", "desktop")).toEqual({
      id: "local/some-plugin",
      source: "local/some-plugin",
      enabled: true,
      requiresRestart: true,
    })
    let parsed = loadPatchTree(
      path.join(profilesDir, "desktop.cordis.patch.yml"),
      [],
      {},
      { homeDir },
    )
    expect(parsed.plugins["local/some-plugin"].enabled).toBe(true)
    expect(parsed.plugins["bundled/plugin"].enabled).toBe(true)

    expect(manager.remove("local/some-plugin", "desktop")).toEqual({
      id: "local/some-plugin",
      removed: true,
      requiresRestart: true,
    })
    parsed = loadPatchTree(
      path.join(profilesDir, "desktop.cordis.patch.yml"),
      [],
      {},
      { homeDir },
    )
    expect("local/some-plugin" in parsed.plugins).toBe(false)

    manager.remove("bundled/plugin", "desktop")
    const tree = loadPatchTree(
      path.join(profilesDir, "desktop.cordis.patch.yml"),
      [],
      {},
      { homeDir },
    )
    expect(Object.keys(tree.plugins)).toEqual(["bundled/plugin"])
    const disabled: PluginEntry = tree.plugins["bundled/plugin"]
    expect(disabled.enabled).toBe(false)
    expect(manager.overlayPath("desktop")).toContain("desktop.cordis.patch.yml")
  })
})

describe("sandboxed host context", () => {
  const route = {
    path: "/demo",
    method: "GET",
    handler: () => ({ status: 200 }),
  }
  const socket = { path: "/demo", kind: "ws" as const, handler: () => {} }
  const command = {
    name: "demo",
    description: "demo",
    handler: () => ({ ok: true }),
  }
  const server = { id: "demo", command: "demo" }
  const client = { id: "demo", url: "/demo.js" }

  it("only exposes SDK methods and checks each permission independently", async () => {
    const homeDir = tmpDir("heph-home-")
    const store = openStore(":memory:")
    const scope = createHostContext({
      homeDir,
      store,
      profile: "test",
      profilesDir: writeProfilesDir("test", "plugins: {}"),
    })
    expect(scope.store).toBe(store)
    expect(scope.homeDir).toBe(homeDir)
    const sandbox = (...permissions: string[]) =>
      createSandboxedHostContext(scope, {
        pluginId: "demo",
        permissions: new Set(permissions),
      })
    const ctx = sandbox("rpc")
    for (const key of [
      "store",
      "homeDir",
      "storageFor",
      "daemonEndpoint",
      "effect",
      "extend",
      "provide",
      "plugin",
      "fiber",
    ]) {
      expect(key in ctx).toBe(false)
      expect(Object.keys(ctx)).not.toContain(key)
      expect(Reflect.get(ctx, key)).toBeUndefined()
    }
    for (const service of Object.values(ctx)) {
      expect("ctx" in service).toBe(false)
      expect("store" in service).toBe(false)
    }
    const rpc = { method: "demo", handler: () => 42 }
    ctx.rpc.register(rpc)
    scope.commands.register(command)
    expect(await ctx.rpc.dispatch("demo", {})).toBe(42)
    const other = sandbox("rpc")
    expect(() => other.rpc.register(rpc)).toThrow("duplicate rpc method")
    scope.rpc.register({
      method: "workspace.resolveRoot",
      handler: () => "/repo",
    })
    const method = "thread.importTranscript"
    const params = { title: "Transcript" }
    scope.rpc.register({ method, handler: (input) => input })
    expect(() => other.rpc.dispatch(method, params)).toThrow(
      'Permission "import" required by plugin "demo"',
    )
    const importer = sandbox("import")
    expect(await importer.rpc.dispatch(method, params)).toEqual(params)
    for (const restricted of [sandbox(), other, importer]) {
      expect(await restricted.rpc.dispatch("workspace.resolveRoot", {})).toBe(
        "/repo",
      )
      for (const method of [
        "demo",
        "workspace.delete",
        "mcp.delete",
        "plugin.remove",
        "daemon.restart",
      ]) {
        expect(() => restricted.rpc.dispatch(method, {})).toThrow(
          new Error(
            `RPC method "${method}" is not permitted for plugin "demo"`,
          ),
        )
      }
      expect(() => restricted.commands.execute("demo", { args: "" })).toThrow(
        'Permission "commands" required by plugin "demo"',
      )
    }
    expect(
      await sandbox("commands").commands.execute("demo", { args: "" }),
    ).toEqual({
      ok: true,
    })
    const denied: [string, () => unknown][] = [
      ["rpc", () => sandbox().rpc.register(rpc)],
      ["http", () => ctx.http.register(route)],
      ["http", () => sandbox("ws").http.register({ ...route, kind: "http" })],
      ["ws", () => sandbox("http").http.register(socket)],
      ["commands", () => ctx.commands.register(command)],
      ["mcp", () => ctx.mcpRegistry.register(server)],
      ["mcp", () => ctx.mcpRegistry.upsert(server)],
      ["mcp", () => ctx.mcpRegistry.remove("demo")],
      ["mcp", () => ctx.mcpRegistry.listAll()],
      ["mcp", () => ctx.mcpRegistry.listForWorkspace("demo")],
      [
        "artifacts",
        () =>
          ctx.artifacts.attach({
            workspaceId: "w",
            threadId: "t",
            kind: "file",
            label: "demo",
            uri: "demo",
          }),
      ],
      ["artifacts", () => ctx.artifacts.listByThread("demo")],
      ["gates", () => ctx.gates.registerHook(() => {})],
      ["ui", () => ctx.clientPlugins.register(client)],
      ["locks", () => ctx.locks.withWriteLock(".", "demo", () => 1)],
      ["storage", () => ctx.storage.dataDir],
      ["storage", () => ctx.storage.resolvePath("demo")],
      ["storage", () => ctx.storage.readJson("demo")],
      ["storage", () => ctx.storage.writeJson("demo", 1)],
      ["storage", () => ctx.storage.delete("demo")],
    ]
    for (const [permission, call] of denied) {
      expect(call).toThrow(
        new Error(`Permission "${permission}" required by plugin "demo"`),
      )
    }
    sandbox("ui").clientPlugins.register({
      ...client,
      permissions: ["desktop.browser"],
    })
    expect(scope.clientPlugins.list()).toEqual([
      { ...client, permissions: ["ui"] },
    ])
    await scope.dispose()
  })

  it("serializes symlink and physical workspace writers in FIFO order", async () => {
    const root = tmpDir("heph-lock-")
    const real = realpathSync(tmpDir("heph-workspace-"))
    const alias = path.join(root, "workspace")
    symlinkSync(real, alias, "dir")
    const lock = new PathWriteLock()
    const release = await lock.acquire(alias, "first")
    const order: string[] = []
    const second = lock.withWriteLock(real, "second", async () => {
      order.push("started")
      await Promise.resolve()
      order.push("finished")
    })
    const third = lock.withWriteLock(alias, "third", () => order.push("third"))
    await new Promise<void>((done) => setImmediate(done))
    expect(order).toEqual([])
    expect(lock.describe(real)).toBe("first")
    release()
    await Promise.all([second, third])
    expect(order).toEqual(["started", "finished", "third"])
  })

  it("queues sandbox writes between native holders and releases on rejection", async () => {
    const homeDir = tmpDir("heph-home-")
    const scope = createHostContext({
      homeDir,
      store: openStore(":memory:"),
      profile: "test",
      profilesDir: writeProfilesDir("test", "plugins: {}"),
    })
    const ctx = createSandboxedHostContext(scope, {
      pluginId: "demo",
      permissions: new Set(["locks"]),
    })
    const release = await scope.locks.acquire(homeDir, "first")
    const order: string[] = []
    const write = ctx.locks.withWriteLock(`${homeDir}/.`, "demo", async () => {
      order.push("demo")
      await Promise.resolve()
      expect(scope.locks.describe(homeDir)).toBe("demo")
      throw new Error("write failed")
    })
    const last = scope.locks.acquire(homeDir, "last").then((unlock) => {
      order.push("last")
      unlock()
    })
    await Promise.resolve()
    expect(order).toEqual([])
    release()
    await expect(write).rejects.toThrow("write failed")
    await last
    expect(order).toEqual(["demo", "last"])
    expect(scope.locks.describe(homeDir)).toBeUndefined()
    await scope.dispose()
  })

  it("keeps permitted registrations on their originating fiber", async () => {
    const store = openStore(":memory:")
    const graph = createGraph(store)
    const events: string[] = []
    const host = createHostContext({
      homeDir: tmpDir("heph-home-"),
      store,
      profile: "test",
      profilesDir: writeProfilesDir("test", "plugins: {}"),
    })
    host.mcpRegistry.upsert({ id: "dynamic", command: "original" })
    const fiber = host.plugin((scope) => {
      const ctx = createSandboxedHostContext(scope as HostContext, {
        pluginId: "demo",
        hasClient: true,
        permissions: new Set([
          "rpc",
          "http",
          "ws",
          "commands",
          "mcp",
          "gates",
          "storage",
          "artifacts",
        ]),
      })
      ctx.http.register(route)
      ctx.http.register(socket)
      ctx.commands.register(command)
      ctx.mcpRegistry.register(server)
      ctx.mcpRegistry.upsert({ ...server, id: "dynamic" })
      ctx.gates.registerHook((event) => {
        events.push(event.type)
      })
      ctx.clientPlugins.register(client)
      ctx.storage.writeJson("key", 42)
      ctx.rpc.register({
        method: "demo",
        handler: () => ctx.storage.readJson("key"),
      })
      ctx.reportHealth({ host: "active" })
    })
    await fiber
    expect(host.http.has("GET", "/demo")).toBe(true)
    expect(host.http.hasWs("/demo")).toBe(true)
    expect(host.commands.list()).toHaveLength(1)
    expect(host.mcpRegistry.listAll()).toEqual([
      { ...server, id: "dynamic" },
      server,
    ])
    expect(host.clientPlugins.list()).toMatchObject([client])
    expect(await host.rpc.dispatch("demo", {})).toBe(42)
    const gate = store.gates.raise({
      ...graph,
      kind: "question",
      title: "Demo",
      payload: {},
    })
    expect(events).toEqual(["gate.raised"])
    await fiber.dispose()
    store.gates.cancel(gate.id)
    expect(events).toEqual(["gate.raised"])
    expect(host.http.has("GET", "/demo")).toBe(false)
    expect(host.http.hasWs("/demo")).toBe(false)
    expect(host.commands.list()).toEqual([])
    expect(host.mcpRegistry.listAll()).toEqual([
      { id: "dynamic", command: "original" },
    ])
    expect(host.clientPlugins.list()).toEqual([])
    expect(host.rpc.has("demo")).toBe(false)
    await host.dispose()
  })
})
