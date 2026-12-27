/** @vitest-environment jsdom */

import { act, renderHook } from "@testing-library/react"
import * as React from "react"
import { expect, it, vi } from "vitest"
import { AppProvider, useApp } from "./app-context.js"
import { createClientKernel } from "./client-kernel.js"
import type { ClientFrontendRuntime } from "./main.js"
import { loadClientPlugins } from "./main.js"
import { DaemonRpcClient } from "./rpc-client.js"
import type { Store } from "./stores.js"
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
      'export function apply(ctx, config) { config.reportPluginError("child", new Error("failed /entry?token=secret")) }',
    sync: 'export function apply() { throw new Error("sync failed") }',
    async: 'export async function apply() { throw new Error("async failed") }',
  }
  const entries = Object.entries(modules).map(([id, source]) => ({
    id,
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
        child: "failed /entry?token=[redacted]",
        invalid: expect.stringContaining("no apply"),
        sync: "sync failed",
        async: "async failed",
      })
    })
    await vi.waitFor(() =>
      expect(kernel.ui.getMountedClientPlugins()).toEqual(["adapter"]),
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
    "export function apply(ctx, config) { config.client.capture(config, ctx.workbench, ctx.runtime, ctx.rpc) }"
  const url = `data:text/javascript,${encodeURIComponent(source)}`
  const client = {
    call: vi.fn().mockResolvedValue([{ id: "probe", url }]),
    capture,
    resourceUrl: (path: string) => (path === url ? path : `resolved${path}`),
  } as unknown as DaemonRpcClient
  const media = Object.assign(new EventTarget(), { matches: true })
  vi.stubGlobal("matchMedia", () => media)
  const hook = renderHook(() => useApp(), {
    wrapper: ({ children }) =>
      React.createElement(AppProvider, {
        client,
        stores,
        initialLocale: "en",
        children,
      }),
  })
  try {
    await loadClientPlugins(kernel, client, stores, () => true)
    await vi.waitFor(() => expect(capture).toHaveBeenCalledOnce())
    const config: {
      frontendRuntime: ClientFrontendRuntime
      localeStore: Store<string>
      themeStore: Store<string>
      resourceUrl: (path: string) => string
    } = capture.mock.calls[0]?.[0]
    expect(config.frontendRuntime.react).toBe(React)
    const [, reader, runtime, rpc] = capture.mock.calls[0] ?? []
    expect(reader.getSnapshot()).toMatchObject({
      locale: "en",
      appearance: "dark",
    })
    expect(runtime).toBe(config.frontendRuntime)
    expect(Reflect.get(globalThis, "__HEPH_RUNTIME__")).toBe(runtime)
    expect(runtime.icons.Moon).toBeDefined()
    expect(runtime.sdk.defineClientPlugin).toBeTypeOf("function")
    await rpc.call("test.probe")
    expect(client.call).toHaveBeenCalledWith("test.probe")
    expect(window).not.toHaveProperty("frontendRuntime")
    expect(config.localeStore).not.toHaveProperty("set")
    expect(config.themeStore).not.toHaveProperty("set")
    expect(config.resourceUrl("/asset")).toBe("resolved/asset")
    expect(config.localeStore.getSnapshot()).toBe("en")
    expect(config.themeStore.getSnapshot()).toBe("dark")
    media.matches = false
    media.dispatchEvent(new Event("change"))
    expect(config.themeStore.getSnapshot()).toBe("light")
    act(() => {
      hook.result.current.setLocale("zh-CN")
      hook.result.current.theme.setMode("dark")
    })
    expect(config.localeStore.getSnapshot()).toBe("zh-CN")
    media.dispatchEvent(new Event("change"))
    expect(config.themeStore.getSnapshot()).toBe("dark")
    act(() => hook.result.current.theme.setMode("system"))
    expect(config.themeStore.getSnapshot()).toBe("light")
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
      ctx.effect(() => config.markClientPluginMounted("nested"))
      await config.client.ready
    }
  `
  const url = `data:text/javascript,${encodeURIComponent(source)}`
  const client = {
    call: vi.fn().mockResolvedValue([{ id: "parent", url }]),
    ready: gate.promise,
    resourceUrl: (path: string) => path,
  } as unknown as DaemonRpcClient
  const snapshots: (readonly string[])[] = []
  const off = kernel.ui.subscribe(() => {
    snapshots.push(kernel.ui.getMountedClientPlugins())
  })
  try {
    await loadClientPlugins(kernel, client, stores, () => true)
    await vi.waitFor(() => expect(snapshots).toEqual([["nested"]]))
    gate.resolve()
    await kernel.start()
    await vi.waitFor(() =>
      expect(kernel.ui.getMountedClientPlugins()).toEqual(["nested", "parent"]),
    )
  } finally {
    gate.resolve()
    await kernel.dispose()
    off()
  }
  expect(snapshots.at(-1)).toEqual([])
})
