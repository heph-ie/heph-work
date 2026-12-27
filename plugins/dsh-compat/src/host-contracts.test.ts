import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { createHostContext } from "@heph/kernel"
import { openStore } from "@heph/store"
import { expect, it, onTestFinished, vi } from "vitest"
import { DSH_CAPABILITY_CATALOG as catalog } from "./capabilities/catalog.js"
import {
  checkDshPluginCompatibility,
  DshCompatPlugin,
  defaultCatalogSources,
  inspectCatalogEntry,
  inspectManifest,
  loadDshPluginManifest,
  registerRuntimeHooks,
} from "./index.js"

function fixture() {
  const dir = mkdtempSync(join(tmpdir(), "dsh-contract-"))
  onTestFinished(() => rmSync(dir, { recursive: true, force: true }))
  function manifest(fields: object) {
    writeFileSync(
      join(dir, "package.json"),
      JSON.stringify({
        name: "@demo/sample",
        type: "module",
        dsh: {},
        ...fields,
      }),
    )
  }
  return { dir, manifest, load: () => loadDshPluginManifest(dir, dir) }
}

it("loads patchless entries and validates both explicit host targets", () => {
  const { dir, manifest, load } = fixture()
  writeFileSync(join(dir, "host.js"), "export function apply(){}")
  manifest({ main: "host.js" })
  expect(load().hostEntry).toBe(join(dir, "host.js"))
  expect(load().clientEntry).toBeUndefined()
  for (const fields of [
    { main: "missing.js", exports: { ".": "host.js" } },
    { exports: { ".": "missing.js" } },
  ]) {
    manifest(fields)
    expect(load).toThrow(/host entry.*missing.js/)
  }
  writeFileSync(join(dir, "client.js"), "")
  manifest({})
  expect(load().clientEntry).toBe("client.js")
  manifest({ dsh: { client: { entry: "./host.js" } } })
  expect(load().clientEntry).toBe("host.js")
  manifest({ exports: { "./client": "./missing.js" } })
  expect(load).toThrow(/client entry.*missing.js/)
  manifest({ exports: { import: "./host.js" } })
  expect(load().hostEntry).toBe(join(dir, "host.js"))
  manifest({ exports: { "./client": "../outside.js" } })
  expect(load).toThrow()
})

it("shares the capability inventory and exports the daemon adapter", () => {
  registerRuntimeHooks()
  expect(defaultCatalogSources()[0].id).toBe("awesome-dsh-plugin")
  expect(
    inspectCatalogEntry({ npm: "dsh-synapse", version: "0.5.13" }).verified,
  ).toBe(true)
  const manifest = {
    name: "sample",
    dsh: {
      inject: [...catalog.hostServices],
      client: { inject: [...catalog.clientServices] },
    },
  }
  expect(inspectManifest(manifest).level).toBe("partial")
  expect(checkDshPluginCompatibility(manifest).compatible).toBe(true)
  const inject = ["llm", "hotTree", "desktopPnpm", "agentLoop"]
  const dock = "@deepseek-ai/dsh-client-ui-dockkit"
  expect(
    checkDshPluginCompatibility({
      name: "bad",
      dsh: { inject, client: { inject: [dock] } },
    }),
  ).toMatchObject({
    compatible: false,
    error: { unsupportedServices: [...inject, dock] },
  })
})

function host(dir: string) {
  const store = openStore(":memory:")
  writeFileSync(join(dir, "test.cordis.patch.yml"), "plugins: {}")
  const ctx = createHostContext({
    homeDir: dir,
    profilesDir: dir,
    profile: "test",
    store,
    baselinePlugins: { demo: { enabled: false, version: "1" } },
  })
  onTestFinished(async () => {
    await ctx.dispose()
    store.db.close()
  })
  return ctx
}

it("serves a nested browser export for a scoped client-only package", async () => {
  const { dir, manifest, load } = fixture()
  mkdirSync(join(dir, "client"))
  writeFileSync(join(dir, "client/client.js"), "export {}")
  manifest({
    exports: {
      "./client": { browser: "./client/client.js", default: "./other.js" },
    },
  })
  expect(load()).toMatchObject({
    clientEntry: "client/client.js",
    hostEntry: undefined,
  })
  const ctx = host(dir)
  const fiber = ctx.plugin(DshCompatPlugin, {
    adoptedPlugins: [{ id: "@demo/sample", dir }],
  })
  await fiber
  const scriptUrl = "/api/client-plugins/%40demo%2Fsample/client/client.js"
  const url = "/api/client-plugins/bootstrap.js"
  expect(ctx.clientPlugins.list()).toMatchObject([
    {
      id: "@core/dsh-compat/client",
      url,
      config: { plugins: [{ id: "@demo/sample", scriptUrl }] },
    },
  ])
  expect(ctx.http.has("GET", url)).toBe(true)
  expect(ctx.http.has("GET", scriptUrl)).toBe(true)
  await fiber.dispose()
  expect(ctx.http.has("GET", url)).toBe(false)
  expect(ctx.http.has("GET", scriptUrl)).toBe(false)
})

it("mounts a patchless host with all declared services and attributes its commands", async () => {
  const { dir, manifest } = fixture()
  manifest({ main: "host.js" })
  writeFileSync(
    join(dir, "host.js"),
    `
 export const inject = ${JSON.stringify(catalog.hostServices)}
 export function apply(ctx) {
   for(const service of inject) if(!ctx[service]) throw new Error(service)
   const root = ctx.homePaths.dshHomePath()
   if (root !== ${JSON.stringify(join(dir, "plugin-data", encodeURIComponent("@demo/sample")))}) throw new Error(root)
   if (ctx["@deepseek-ai/dsh-home-paths"].resolveDshHome() !== root) throw new Error("alias mismatch")
   ctx.commands.register({name:"hello",description:"hello",handler:()=>({ok:true})})
 }`,
  )
  const ctx = host(dir)
  const adapter = ctx.plugin(DshCompatPlugin, {
    adoptedPlugins: [{ id: "@demo/sample", dir }],
  })
  await adapter
  await vi.waitFor(() =>
    expect(ctx.commands.list()).toMatchObject([
      { name: "hello", pluginId: "@demo/sample" },
    ]),
  )
  expect(ctx.clientPlugins.list()).toEqual([])
  await adapter.dispose()
  expect(ctx.commands.list()).toEqual([])
})

it("binds settings, inventory, providers, commands and MCP to Cordis fibers", async () => {
  const { dir } = fixture()
  const ctx = host(dir)
  const adapter = ctx.plugin(DshCompatPlugin, {})
  await adapter
  const changed = vi.fn()
  const run = vi.fn(() => 42)
  const child = ctx.plugin({
    inject: [
      "webServer",
      "settings",
      "loader",
      "skills",
      "tools",
      "mcpManager",
      "commands",
    ],
    apply(c) {
      c.webServer.register({
        kind: "exact",
        path: "/child",
        handler: (_, res) => res.end(),
      })
      c.settings.configure("demo", { base: true })
      c.settings.subscribe("demo", changed)
      expect(c.loader.get("demo")).toMatchObject({
        enabled: false,
        status: "disabled",
        version: "1",
      })
      for (const op of [
        "install",
        "remove",
        "enable",
        "disable",
        "restart",
        "writePatch",
      ] as const)
        expect(() => c.loader[op]()).toThrow(/Read-only loader/)
      c.skills.registerProvider({ resolve: () => ["search"] })
      c.commands.register({
        name: "demo",
        description: "Demo",
        handler: () => ({ ok: true }),
      })
      c.mcpManager.registerServer({ id: "demo", command: "node" })
      c.tools.register({ name: "read", readonly: true, handler: run })
      c.tools.register({ name: "delete", destructive: true, handler: run })
    },
  })
  await child
  await ctx.rpc.dispatch("dsh.settings.set", {
    pluginId: "demo",
    values: { n: 1 },
  })
  ctx.store.db.exec("BEGIN")
  try {
    expect(() => ctx.settings.set("demo", { n: 2 })).toThrow(
      /SQLite transaction/,
    )
  } finally {
    ctx.store.db.exec("ROLLBACK")
  }
  expect(changed).toHaveBeenCalledWith({ base: true, n: 1 })
  expect(
    JSON.parse(readFileSync(join(dir, "plugin-settings/demo.json"), "utf8")).n,
  ).toBe(1)
  expect(await ctx.commands.execute("demo", { args: "" })).toEqual({ ok: true })
  expect(ctx.mcpManager.listServers()).toHaveLength(1)
  expect(await ctx.skills.resolve({ capabilities: { skills: false } })).toEqual(
    [],
  )
  expect(
    await ctx.rpc.dispatch("dsh.skills.list", {
      capabilities: { skills: true },
    }),
  ).toEqual(["search"])
  await expect(
    ctx.tools.invoke("read", {}, { readonly: true }),
  ).rejects.toThrow(/capability/)
  expect(ctx.tools.list()).toEqual([])
  expect(
    await ctx.tools.invoke(
      "read",
      {},
      { readonly: true, capabilities: { tools: true } },
    ),
  ).toBe(42)
  await expect(
    ctx.tools.invoke("delete", {}, { readonly: true }),
  ).rejects.toThrow(/readonly/)
  await expect(ctx.tools.invoke("delete", {}, {})).rejects.toThrow(
    /DecisionGate/,
  )
  expect(run).toHaveBeenCalledTimes(1)
  expect(ctx.tools.list({ capabilities: { tools: true } })).toEqual([
    { name: "read", readonly: true },
  ])
  expect(ctx.tools.list({ capabilities: {} })).toEqual([])
  expect(ctx.http.has("GET", "/child")).toBe(true)
  await child.dispose()
  expect(ctx.http.has("GET", "/child")).toBe(false)
  ctx.settings.set("demo", { another: true })
  expect(changed).toHaveBeenCalledTimes(1)
  expect(ctx.commands.list()).toEqual([])
  expect(ctx.mcpRegistry.listAll()).toEqual([])
  expect(ctx.skills.listProviders()).toEqual([])
  expect(ctx.tools.list({ capabilities: { tools: true } })).toEqual([])
  await adapter.dispose()
  expect(ctx.rpc.has("dsh.settings.get")).toBe(false)
  const next = ctx.plugin(DshCompatPlugin, {})
  await next
  expect(
    await ctx.rpc.dispatch("dsh.settings.get", { pluginId: "demo" }),
  ).toMatchObject({ n: 1 })
  await next.dispose()
})

it("raises a pending decision without executing the card", async () => {
  const { dir } = fixture()
  const ctx = host(dir)
  const adapter = ctx.plugin(DshCompatPlugin, {})
  await adapter
  const { store } = ctx
  const { id: workspaceId } = store.workspaces.create({
    name: "demo",
    rootPath: dir,
  })
  const agent = store.agents.create({
    workspaceId,
    name: "demo",
    providerId: "claude-code",
    permissionPolicy: "ask",
  })
  const channel = store.channels.create({
    workspaceId,
    kind: "dm",
    name: "dm",
    leadAgentId: agent.id,
    memberAgentIds: [agent.id],
  })
  const thread = store.threads.create({ workspaceId, channelId: channel.id })
  const execute = vi.fn()
  const card = {
    workspaceId,
    threadId: thread.id,
    title: "Review",
    payload: { action: "edit" },
    execute,
  }
  const gate = ctx.actionCards.requestApproval(card)
  expect(store.gates.listPending(workspaceId)).toMatchObject([
    { id: gate.id, status: "pending", title: "Review" },
  ])
  expect(execute).not.toHaveBeenCalled()
  await adapter.dispose()
})

it("attributes sync and async activation failures to the adopted child and preserves siblings", async () => {
  const { dir } = fixture()
  const ids = ["sync-broken", "async-broken", "working"]
  const adoptedPlugins = ids.map((id) => {
    const root = join(dir, id)
    mkdirSync(root)
    writeFileSync(
      join(root, "package.json"),
      JSON.stringify({ name: id, type: "module", main: "index.js", dsh: {} }),
    )
    writeFileSync(
      join(root, "index.js"),
      `
      export const inject = ["webServer"]
      export ${id === "async-broken" ? "async" : ""} function apply(ctx) {
        ctx.webServer.register({kind:"exact",path:"/${id}",handler:(_,res)=>res.end()})
        ${id === "async-broken" ? "await Promise.resolve()" : ""}
        ${id === "working" ? "" : `throw new Error("${id} failed")`}
      }
    `,
    )
    return { id, dir: root }
  })
  const store = openStore(":memory:")
  writeFileSync(join(dir, "test.cordis.patch.yml"), "plugins: {}")
  const ctx = createHostContext({
    homeDir: dir,
    profilesDir: dir,
    profile: "test",
    store,
    baselinePlugins: { adapter: { enabled: true } },
    autoPlugins: Object.fromEntries(ids.map((id) => [id, { enabled: true }])),
    resolvePluginMeta: (id) =>
      id === "adapter"
        ? { component: DshCompatPlugin, config: { adoptedPlugins } }
        : { adoptedBy: "adapter" },
    logger: () => {},
  })
  try {
    await ctx.start()
    await vi.waitFor(() => {
      for (const id of ids.slice(0, 2)) {
        expect(ctx.plugins?.find((item) => item.id === id)).toMatchObject({
          status: "error",
          error: `${id} failed`,
        })
        expect(ctx.http.has("GET", `/${id}`)).toBe(false)
      }
      expect(ctx.http.has("GET", "/working")).toBe(true)
    })
  } finally {
    await ctx.dispose()
    store.db.close()
  }
})
