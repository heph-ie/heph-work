import { afterEach, expect, it, vi } from "vitest"
import { assessCapabilities } from "../../capabilities/compatibility.js"
import { createScope } from "../../client/module-loader.js"
import { createRequire } from "../../client/module-registry.js"
import {
  CommandDirectory,
  createCommands,
} from "../../suites/foundation/commands.js"
import { createConnection } from "../../suites/foundation/connection.js"

afterEach(() => {
  vi.unstubAllGlobals()
})

it("admits module injection without granting DockKit or remote services", () => {
  const ids = ["ui-slots", "ui-primitives", "store"].map(
    (id) => `@deepseek-ai/dsh-client-${id}`,
  )
  expect(assessCapabilities([], ids, []).level).toBe("partial")
  for (const id of [
    "client-ui-dockkit",
    "api-remotes",
    "api-gateway",
    "client-runtime",
  ]) {
    const blocked = `@deepseek-ai/dsh-${id}`
    expect(
      assessCapabilities([], [...ids, blocked], []).missingCapabilities,
    ).toEqual([blocked])
  }
})

it("exposes directory and protocol values without transport installation", async () => {
  const require = createRequire(undefined, null as unknown as HTMLElement)
  const commands = require("@deepseek-ai/dsh-client-ui-commands/client") as {
    CommandDirectory: typeof CommandDirectory
    apply(): void
  }
  expect(() => commands.apply()).toThrow(
    expect.objectContaining({ code: "UNSUPPORTED_OPERATION" }),
  )
  const fetch = vi
    .fn()
    .mockRejectedValueOnce(new Error("offline"))
    .mockResolvedValue([{ name: "echo", aliases: ["say"] }])
  const dir = new commands.CommandDirectory(fetch)
  await expect(dir.ensureReady("s")).rejects.toThrow("offline")
  expect(dir.status("s")).toBe("failed")
  await dir.ensureReady("s")
  expect(dir.resolve("s", "say")?.name).toBe("echo")
  const api = require("@deepseek-ai/dsh-client-connection/client") as {
    transportError(error: Error): unknown
    installConnection(): void
  }
  expect(api.transportError(new Error("broken"))).toMatchObject({
    ok: false,
    error: { code: "gateway/internal", message: "broken" },
  })
  expect(() => api.installConnection()).toThrow(
    expect.objectContaining({ code: "UNSUPPORTED_OPERATION" }),
  )
})

function store<T>(value: T) {
  const listeners = new Set<() => void>()
  return {
    getSnapshot: () => value,
    subscribe(fn: () => void) {
      listeners.add(fn)
      return () => listeners.delete(fn)
    },
    set(next: T) {
      value = next
      for (const fn of listeners) fn()
    },
    listeners,
  }
}
it("tracks generation loss and authenticates only daemon-origin requests", async () => {
  const scope = createScope()
  let origin = "https://daemon.test"
  const daemon = store({ state: "online", endpoint: { url: origin } })
  const c = createConnection(
    scope,
    daemon,
    () => `${origin}/?token=some%2Btoken`,
  )
  const changed = vi.fn()
  c.generation.subscribe(changed)
  expect(c.baseUrl).toBe(origin)
  expect(c.generation.getSnapshot()?.id).toBe(1)
  daemon.set({ state: "offline", endpoint: { url: origin } })
  expect(c.state.getSnapshot()).toBe("disconnected")
  expect(c.generation.getSnapshot()).toBeUndefined()
  daemon.set({ state: "online", endpoint: { url: origin } })
  expect(c.state.getSnapshot()).toBe("connected")
  expect(c.generation.getSnapshot()?.id).toBe(2)
  expect(changed).toHaveBeenCalledTimes(2)
  const fetch = vi.fn(
    async (_url: string, _init: RequestInit) => new Response("ok"),
  )
  vi.stubGlobal("fetch", fetch)
  await c.fetch("/plugin/status", {
    headers: { authorization: "fake" },
    redirect: "follow",
  })
  const [url, options] = fetch.mock.calls[0]
  expect(url).toBe("https://daemon.test/plugin/status")
  expect(new Headers(options.headers).get("authorization")).toBe(
    "Bearer some+token",
  )
  expect(options.redirect).toBe("error")
  for (const path of [
    "//outside.test",
    "https://daemon.test@outside.test",
    "http://daemon.test",
    "blob:https://daemon.test/test",
    "/api/%72pc",
    "/api/gateway",
  ]) {
    await expect(c.fetch(path)).rejects.toMatchObject({
      code: "UNSUPPORTED_OPERATION",
    })
  }
  for (const method of [
    c.rpc.call,
    c.rpc.open,
    c.openStream,
    c.openWebSocket,
    c.start,
    c.reconnect,
    c.registerGenerationSource,
  ])
    expect(method).toThrow(
      expect.objectContaining({ code: "UNSUPPORTED_OPERATION" }),
    )
  origin = "https://other.test"
  await expect(c.fetch("/")).rejects.toMatchObject({
    code: "UNSUPPORTED_OPERATION",
  })
  scope.dispose()
  expect(options.signal?.aborted).toBe(true)
  expect(daemon.listeners.size).toBe(0)
  expect(c.state.getSnapshot()).toBe("disconnected")
  expect(fetch).toHaveBeenCalledOnce()
})

it("merges scoped slash actions with cached daemon descriptors and dispatches typed calls", async () => {
  const lifetime = createScope(),
    scope = createScope()
  const call = vi.fn(async (method: string) =>
    method === "commands.list" ? [{ name: "echo" }] : { ok: true },
  )
  const commands = createCommands(
    {
      client: { call },
      stores: {
        thread: store([{ id: "s", channelId: "c" }]),
        turn: store([]),
        channel: store([{ id: "c", workspaceId: "w" }]),
      },
    },
    lifetime,
  )
  const ui = commands(scope)
  const run = vi.fn()
  const action = {
    name: "test",
    available: ({ sessionId }: { sessionId: string }) => sessionId === "s",
    ui: { kind: "action" as const, run },
  }
  ui.register(action)
  expect(() => ui.register(action)).toThrow(/duplicate/)
  expect(ui.popupFor).toThrow(
    expect.objectContaining({ code: "UNSUPPORTED_OPERATION" }),
  )
  const [rows] = await Promise.all([ui.list("s"), ui.list("s")])
  expect(rows.map((row) => row.name)).toEqual(["echo", "test"])
  await ui.execute("s", "/test")
  expect(run).toHaveBeenCalledWith({ sessionId: "s" })
  ui.decorate({ ...action, name: "echo" })
  await ui.execute("s", "/echo")
  expect(run).toHaveBeenCalledTimes(2)
  expect(call).toHaveBeenCalledOnce()
  await ui.execute("s", "/echo hi")
  expect(call).toHaveBeenLastCalledWith("commands.execute", {
    name: "echo",
    args: "hi",
    threadId: "s",
    channelId: "c",
    workspaceId: "w",
  })
  await expect(ui.execute("other", "/test")).rejects.toMatchObject({
    code: "UNSUPPORTED_OPERATION",
  })
  const off = ui.register({ ...action, name: "echo" })
  await expect(ui.list("s")).rejects.toThrow(/collision/)
  off()
  scope.dispose()
  expect(await commands(lifetime).list("s")).toEqual([{ name: "echo" }])
  await expect(ui.execute("s", "echo")).rejects.toMatchObject({
    code: "UNSUPPORTED_OPERATION",
  })
  lifetime.dispose()
  expect(ui.directory.status("s")).toBe("cold")
})

it("keeps the latest session directory when an older refresh finishes last", async () => {
  const previous = Promise.withResolvers<{ name: string }[]>()
  const fetch = vi
    .fn()
    .mockReturnValueOnce(previous.promise)
    .mockResolvedValue([{ name: "new" }])
  const directory = new CommandDirectory(fetch)
  const cancelled = new AbortController()
  const waiting = directory.ensureReady("s", cancelled.signal)
  cancelled.abort()
  await expect(waiting).rejects.toMatchObject({ name: "AbortError" })
  await directory.refresh("s")
  previous.resolve([{ name: "old" }])
  await previous.promise
  expect(await directory.ensureReady("s")).toEqual([{ name: "new" }])
  expect(fetch).toHaveBeenCalledTimes(2)
})
