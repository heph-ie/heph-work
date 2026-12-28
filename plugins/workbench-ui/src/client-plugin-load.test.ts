/** @vitest-environment jsdom */

import { decodeWorkspaceFileUri } from "@heph/plugin-sdk/client"
import { act, renderHook } from "@testing-library/react"
import * as React from "react"
import { expect, it, vi } from "vitest"
import { AppProvider, useApp } from "./app-context.js"
import { createClientKernel } from "./client-kernel.js"

import { loadClientPlugins } from "./main.js"
import { DaemonRpcClient } from "./rpc-client.js"

import { createWorkbenchStores } from "./stores.js"

it("isolates import, validation and mount failures and clears stale errors", async () => {
  const stores = createWorkbenchStores()
  stores.daemon.set((state) => ({
    ...state,
    endpoint: { url: "http://localhost" },
  }))
  const kernel = createClientKernel(stores)
  const modules = {
    broken: 'throw new Error("import failed")',
    invalid: "export default {}",
    adapter:
      'export function apply(ctx, config) { throw new Error("failed /entry?token=secret") }',
    valid: "export function apply() {}",
    sync: 'export function apply() { throw new Error("sync failed") }',
    async: 'export async function apply() { throw new Error("async failed") }',
  }
  const entries = Object.entries(modules).map(([id, source]) => ({
    id,
    styles: id === "valid" ? [] : ["/bad.css"],
    url: `data:text/javascript,${encodeURIComponent(source)}`,
  }))
  const client = {
    call: vi.fn().mockResolvedValueOnce(entries).mockResolvedValue([]),
    resourceUrl: (url: string) => url,
  } as unknown as DaemonRpcClient
  const log = vi.spyOn(console, "error").mockImplementation(() => {})
  const load = () => loadClientPlugins(kernel, client, stores, () => true)
  try {
    await load()
    await vi.waitFor(() => {
      expect(stores.clientPluginErrors.getSnapshot()).toEqual({
        broken: "import failed",
        adapter: "failed /entry?token=[redacted]",
        invalid: expect.stringContaining("no apply"),
        sync: "sync failed",
        async: "async failed",
      })
    })
    await vi.waitFor(() =>
      expect(kernel.ui.getMountedClientPlugins()).toEqual(["valid"]),
    )
    await vi.waitFor(() =>
      expect(
        document.head.querySelector("[data-heph-plugin-style]"),
      ).toBeNull(),
    )
    await load()
    expect(kernel.ui.getMountedClientPlugins()).toEqual([])
    expect(stores.clientPluginErrors.getSnapshot()).toEqual({})
  } finally {
    log.mockRestore()
    await kernel.dispose()
  }
})

it("shares the host runtime, resource resolver and live display preferences", async () => {
  const stores = createWorkbenchStores()
  stores.daemon.set((state) => ({
    ...state,
    endpoint: { url: "http://localhost" },
  }))
  const kernel = createClientKernel(stores)
  const capture = vi.fn()
  const source =
    "export function apply(ctx, config) { return ctx.rpc.call('capture', { config, ctx }) }"
  const url = `data:text/javascript,${encodeURIComponent(source)}`
  const client = {
    call: vi
      .fn()
      .mockResolvedValueOnce([{ id: "probe", url, config: { mode: "probe" } }])
      .mockImplementation(capture),
    resourceUrl: (path: string) => (path === url ? path : `resolved${path}`),
  } as unknown as DaemonRpcClient
  const media = Object.assign(new EventTarget(), { matches: true })
  vi.stubGlobal("matchMedia", () => media)
  const hook = renderHook(() => useApp(), {
    wrapper: ({ children }) =>
      React.createElement(AppProvider, {
        client,
        stores,
        ui: kernel.ui,
        initialLocale: "en",
        children,
      }),
  })
  try {
    await loadClientPlugins(kernel, client, stores, () => true)
    await vi.waitFor(() => expect(capture).toHaveBeenCalledOnce())
    const { config, ctx } = capture.mock.calls[0][1]
    expect(config).toEqual({ mode: "probe" })
    const { workbench: reader, runtime, rpc } = ctx
    expect(ctx.hasAction("missing")).toBe(false)
    expect(await ctx.actions.invokeActionResult("missing")).toEqual({
      status: "unsupported",
    })
    const open = vi.spyOn(kernel.ui.inspector, "openResource")
    const path = "src/a #?%.ts"
    const target = { workspaceId: "a#b", threadId: "t?" }
    hook.result.current.openFiles({ ...target, filePath: path, line: 2 })
    expect(decodeWorkspaceFileUri(open.mock.calls[0][0])).toEqual({
      ...target,
      path,
      line: 2,
    })
    hook.result.current.openDiff({ ...target, worktreePath: path })
    const diff = open.mock.calls[1][0]
    expect(diff.startsWith("heph://diff/")).toBe(true)
    expect(
      decodeWorkspaceFileUri(diff.replace("heph://diff/", "heph://file/")),
    ).toEqual({ ...target, path })
    expect(runtime.react).toBe(React)
    expect(reader.getSnapshot()).toMatchObject({
      locale: "en",
      appearance: "dark",
    })

    expect(Reflect.get(globalThis, "__HEPH_RUNTIME__")).toBe(runtime)
    expect(runtime.icons.Moon).toBeDefined()
    expect(runtime.sdk.defineClientPlugin).toBeTypeOf("function")
    await rpc.call("test.probe")
    expect(client.call).toHaveBeenCalledWith("test.probe")
    expect(window).not.toHaveProperty("frontendRuntime")

    expect(ctx.resourceUrl("/asset")).toBe("resolved/asset")
    expect(reader.getSnapshot().locale).toBe("en")
    expect(reader.getSnapshot().appearance).toBe("dark")
    media.matches = false
    media.dispatchEvent(new Event("change"))
    expect(reader.getSnapshot().appearance).toBe("light")
    act(() => {
      hook.result.current.setLocale("zh-CN")
      hook.result.current.theme.setMode("dark")
    })
    expect(reader.getSnapshot().locale).toBe("zh-CN")
    media.dispatchEvent(new Event("change"))
    expect(reader.getSnapshot().appearance).toBe("dark")
    act(() => hook.result.current.theme.setMode("system"))
    expect(reader.getSnapshot().appearance).toBe("light")
  } finally {
    hook.unmount()
    vi.unstubAllGlobals()
    localStorage.clear()
    await kernel.dispose()
  }
})

it("only authenticates resources on the configured daemon origin", () => {
  const client = new DaemonRpcClient({
    endpoint: { url: "https://remote.example", token: "test token" },
  })
  expect(client.resourceUrl("/entry.js")).toBe(
    "https://remote.example/entry.js?token=test+token",
  )
  expect(() => client.resourceUrl("//other.example/entry.js")).toThrow()
  expect(() => client.resourceUrl("data:text/javascript,")).toThrow()
})

it("confirms async mounts only after success and releases them on disposal", async () => {
  const stores = createWorkbenchStores()
  stores.daemon.set((state) => ({
    ...state,
    endpoint: { url: "http://localhost" },
  }))
  const kernel = createClientKernel(stores)
  const gate = Promise.withResolvers<void>()
  const source = `
    export async function apply(ctx, config) {
      await ctx.rpc.call("ready")
    }
  `
  const url = `data:text/javascript,${encodeURIComponent(source)}`
  const client = {
    call: vi
      .fn()
      .mockResolvedValueOnce([{ id: "parent", url }])
      .mockReturnValue(gate.promise),
    resourceUrl: (path: string) => path,
  } as unknown as DaemonRpcClient
  const snapshots: (readonly string[])[] = []
  const off = kernel.ui.subscribe(() => {
    snapshots.push(kernel.ui.getMountedClientPlugins())
  })
  try {
    const finished = vi.fn()
    const loading = loadClientPlugins(kernel, client, stores, () => true).then(
      finished,
    )
    await vi.waitFor(() => expect(client.call).toHaveBeenCalledWith("ready"))
    expect(kernel.ui.getMountedClientPlugins()).toEqual([])
    expect(finished).not.toHaveBeenCalled()
    gate.resolve()
    await loading
    expect(kernel.ui.getMountedClientPlugins()).toEqual(["parent"])
    await kernel.start()
    await vi.waitFor(() =>
      expect(kernel.ui.getMountedClientPlugins()).toEqual(["parent"]),
    )
  } finally {
    gate.resolve()
    await kernel.dispose()
    off()
  }
  expect(snapshots.at(-1)).toEqual([])
})

it("opens authenticated sockets only on the daemon origin", () => {
  const connect = vi.fn()
  vi.stubGlobal(
    "WebSocket",
    class {
      constructor(...args: unknown[]) {
        connect(...args)
      }
    },
  )
  try {
    const client = new DaemonRpcClient({
      endpoint: { url: "https://remote.example", token: "secret" },
    })
    client.openWebSocket("/api/demo", { id: "a/b" })
    expect(connect).toHaveBeenCalledWith(
      "wss://remote.example/api/demo?id=a%2Fb",
      ["bearer", "secret"],
    )
    expect(() => client.openWebSocket("//other.example/demo")).toThrow()
    expect(connect).toHaveBeenCalledOnce()
  } finally {
    vi.unstubAllGlobals()
  }
})

it("bounds stalled imports and activations while healthy plugins mount", async () => {
  const stores = createWorkbenchStores()
  stores.daemon.set((state) => ({
    ...state,
    endpoint: { url: "http://localhost" },
  }))
  const kernel = createClientKernel(stores)
  const entries = Object.entries({
    stalled: "await new Promise(() => {})",
    pending: "export function apply() { return new Promise(() => {}) }",
    healthy: "export function apply() {}",
  }).map(([id, source]) => ({
    id,
    styles: ["/style.css"],
    url: `data:text/javascript,${encodeURIComponent(source)}`,
  }))
  const client = {
    call: vi.fn().mockResolvedValue(entries),
    resourceUrl: (path: string) => path,
  } as unknown as DaemonRpcClient
  try {
    const loading = loadClientPlugins(kernel, client, stores, () => true, 500)
    const styles = () =>
      Array.from(
        document.head.querySelectorAll<HTMLLinkElement>(
          "[data-heph-plugin-style]",
        ),
        (link) => link.dataset.hephPluginStyle,
      )
    await vi.waitFor(() => {
      expect(kernel.ui.getMountedClientPlugins()).toEqual(["healthy"])
      expect(styles()).toContain("pending")
    })
    await loading
    expect(stores.clientPluginErrors.getSnapshot()).toEqual({
      stalled: expect.stringContaining("timed out"),
      pending: expect.stringContaining("timed out"),
    })
    expect(styles()).toEqual(["healthy"])
  } finally {
    await kernel.dispose()
  }
})
