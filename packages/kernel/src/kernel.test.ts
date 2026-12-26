import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import os from "node:os"
import path from "node:path"
import { DecisionGateSchema } from "@heph/protocol"
import { type HephStore, openStore } from "@heph/store"
import { afterEach, describe, expect, it } from "vitest"
import {
  createHostContext,
  dumpConfig,
  loadPatchTree,
  type PluginEntry,
  PluginManager,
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
  it("installs and removes plugins in the user-home overlay", async () => {
    const profilesDir = writeProfilesDir(
      "desktop",
      ["plugins:", '  "bundled/plugin":', "    enabled: true"].join("\n"),
    )
    const homeDir = tmpDir("heph-home-")
    const manager = new PluginManager({ profilesDir, homeDir })

    expect(await manager.install("local/some-plugin", "desktop")).toEqual({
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
