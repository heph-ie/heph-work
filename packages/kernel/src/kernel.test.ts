import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs"
import os from "node:os"
import path from "node:path"
import { DecisionGateSchema } from "@heph/protocol"
import { type HephStore, openStore } from "@heph/store"
import { afterEach, describe, expect, it } from "vitest"
import {
  createHostContext,
  dumpConfig,
  type HostContext,
  loadPatchTree,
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
        `    dataDir: !helper [homePath, synapse]`,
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
      dataDir: "/data/synapse",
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

  it("lets an adapter report a mount failure for an adopted plugin", async () => {
    const ctx = createHostContext({
      store: openStore(":memory:"),
      profile: "test",
      homeDir: tmpDir("heph-home-"),
      profilesDir: writeProfilesDir("test", "plugins: { adopted: {} }"),
      autoPlugins: { adapter: { enabled: true } },
      logger: () => {},
      resolvePluginMeta(id) {
        if (id === "adopted") return { adoptedBy: "adapter" }
        return {
          component(context) {
            const host = context as HostContext
            host.reportPluginError?.("adopted", new Error("mount failed"))
          },
        }
      },
    })
    await ctx.start()
    expect(ctx.plugins).toMatchObject([
      { id: "adopted", status: "error", error: "mount failed" },
      { id: "adapter", status: "active" },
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

  it("auto-unregisters http/ws routes, rpc methods and mcp servers on fiber disposal", async () => {
    const store = openStore(":memory:")
    const profilesDir = writeProfilesDir("headless", "plugins: {}\n")
    const ctx = createHostContext({
      store,
      profile: "headless",
      homeDir: tmpDir("heph-home-"),
      profilesDir,
    })
    const fork = ctx.plugin((sub) => {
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

  it("preserves metadata and configuration on toggles and only cleans managed paths", async () => {
    const homeDir = tmpDir("heph-home-")
    const manager = new PluginManager({
      homeDir,
      profilesDir: writeProfilesDir("test", "plugins: {}"),
    })
    const dir = tmpDir("heph-local-")
    const manifest = JSON.stringify({ name: "demo", version: "1.2.3" })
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
    manager.remove("demo", "test")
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
test "$1 $2 $3 $5 $6 $7" = "install --ignore-scripts --prefix --no-audit --no-fund @scope/demo@1"
mkdir -p "$4/node_modules/@scope/demo"
echo '{"name":"@scope/demo","version":"1.0.0"}' > "$4/node_modules/@scope/demo/package.json"
`,
      { mode: 0o755 },
    )
    const previous = process.env.PATH
    try {
      process.env.PATH = `${bin}${path.delimiter}${previous}`
      const result = await manager.install("npm:@scope/demo@1", "test")
      expect(result).toMatchObject({
        id: "@scope/demo",
        version: "1.0.0",
        source: "npm:@scope/demo@1",
      })
      const dir = String(manager.listOverlay("test")[result.id].dir)
      expect(dir).toBe(result.dir)
      expect(dir.endsWith("/node_modules/@scope/demo")).toBe(true)
      const prefix = path.resolve(dir, "../../..")
      expect(path.dirname(prefix)).toBe(path.join(homeDir, "plugins"))
      expect(existsSync(dir)).toBe(true)
      manager.remove(result.id, "test")
      expect(existsSync(prefix)).toBe(false)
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
