/** @vitest-environment jsdom */

import { createToastController } from "@heph/ui"
import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from "@testing-library/react"
import { afterEach, expect, it, vi } from "vitest"
import { AppProvider } from "../app-context.js"
import { consumePluginRestart, savePluginRestart } from "../plugin-restart.js"
import type { DaemonRpcClient } from "../rpc-client.js"
import { createWorkbenchStores } from "../stores.js"
import { SettingsPluginsView } from "./SettingsPluginsView.js"

afterEach(() => {
  cleanup()
  vi.unstubAllGlobals()
  localStorage.clear()
  sessionStorage.clear()
})

const core = { id: "core", enabled: true, bundled: true }
const user = { id: "sample", enabled: true }
async function mount(
  entries: (typeof user & Record<string, unknown>)[] = [core],
  stores = createWorkbenchStores(),
  endpoint = { endpointGeneration: 0 },
) {
  let plugins = entries
  const call = vi.fn(async (method: string, params?: { enabled: boolean }) => {
    switch (method) {
      case "plugin.list":
        return plugins
      case "plugin.install":
        plugins = [...plugins, user]
        return { ...user, requiresRestart: true }
      case "plugin.setEnabled":
        plugins = [core, { ...user, enabled: Boolean(params?.enabled) }]
        return { ...plugins[1], requiresRestart: true }
      case "plugin.remove":
        plugins = [core]
        return { id: user.id, removed: true, requiresRestart: true }
      case "daemon.restart":
        return { ok: false, restarting: false }
      case "fs.listDirs":
        return {
          currentPath: "/",
          parentPath: null,
          dirs: [{ name: "sample", path: "/sample", isGit: false }],
        }
      default:
        return []
    }
  })
  render(
    <AppProvider
      client={
        Object.assign(endpoint, {
          call,
          pauseForRestart: () => vi.fn(),
        }) as unknown as DaemonRpcClient
      }
      stores={stores}
      toast={createToastController()}
      initialLocale="en"
    >
      <SettingsPluginsView />
    </AppProvider>,
  )
  await screen.findByTestId("plugin-row-core")
  return call
}

const click = (id: string) => fireEvent.click(screen.getByTestId(id))

it("installs a spec, refreshes the list and selects the new plugin", async () => {
  const call = await mount()
  click("install-plugin-button")
  const input = screen.getByTestId("install-plugin-spec")
  fireEvent.change(input, { target: { value: " npm:sample " } })
  fireEvent.keyDown(input, { key: "Enter", keyCode: 229 })
  expect(call).not.toHaveBeenCalledWith("plugin.install", expect.anything())
  click("install-plugin-submit")
  await screen.findByTestId("plugin-toggle-sample")
  expect(call).toHaveBeenCalledWith("plugin.install", { spec: "npm:sample" })
  expect(
    call.mock.calls.filter(([method]) => method === "plugin.list"),
  ).toHaveLength(2)
  expect(screen.queryByRole("dialog")).toBeNull()
  expect(screen.getByTestId("restart-daemon-button")).toBeTruthy()
})

it("browses daemon folders and keeps the chosen path on install failure", async () => {
  const call = await mount()
  click("install-plugin-button")
  click("install-plugin-browse")
  fireEvent.click(await screen.findByTestId("dir-entry-sample"))
  call.mockRejectedValueOnce(new Error("Missing manifest"))
  click("install-plugin-submit")
  expect(await screen.findByText(/Missing manifest/)).toBeTruthy()
  expect(call).toHaveBeenCalledWith("plugin.install", { spec: "/sample" })
  expect(screen.getByTestId("install-plugin-spec").getAttribute("value")).toBe(
    "/sample",
  )
})

it("protects core plugins and refreshes after toggling and removing user plugins", async () => {
  const call = await mount([core, user])
  const panel = within(screen.getByTestId("plugins-detail-panel"))
  expect(panel.getByText("Built-in")).toBeTruthy()
  expect(screen.queryByTestId("plugin-toggle-core")).toBeNull()
  expect(screen.queryByTestId("plugin-remove-core")).toBeNull()
  click("plugin-row-sample")
  click("plugin-toggle-sample")
  expect(call).toHaveBeenCalledWith("plugin.setEnabled", {
    id: "sample",
    enabled: false,
  })
  await waitFor(() =>
    expect(screen.getByRole("switch").getAttribute("aria-checked")).toBe(
      "false",
    ),
  )
  click("plugin-remove-sample")
  expect(call).toHaveBeenCalledWith("plugin.remove", { id: "sample" })
  await waitFor(() =>
    expect(screen.queryByTestId("plugin-row-sample")).toBeNull(),
  )
})

it("refreshes themes when disabling, enabling and removing a theme", async () => {
  let enabled = true
  let removed = false
  const call = vi.fn(async (method: string, params?: { enabled: boolean }) => {
    if (method === "plugin.list")
      return removed
        ? []
        : [{ ...user, enabled, kind: "theme", previewColors: ["#fff"] }]
    if (method === "plugin.setEnabled") enabled = Boolean(params?.enabled)
    else if (method === "plugin.remove") removed = true
    else return []
    return { id: user.id, requiresRestart: false }
  })
  const listThemes = vi.fn().mockResolvedValue({ themes: [] })
  render(
    <AppProvider
      client={{ call, listThemes } as unknown as DaemonRpcClient}
      stores={createWorkbenchStores()}
      toast={createToastController()}
      initialLocale="en"
    >
      <SettingsPluginsView />
    </AppProvider>,
  )
  const row = await screen.findByTestId("plugin-row-sample")
  expect(within(row).getByText("Theme")).toBeTruthy()
  expect(row.querySelector("span[style*='background-color']")).toBeTruthy()
  listThemes.mockClear()
  for (const checked of ["false", "true"]) {
    click("plugin-toggle-sample")
    await waitFor(() =>
      expect(screen.getByRole("switch").getAttribute("aria-checked")).toBe(
        checked,
      ),
    )
    expect(screen.queryByTestId("restart-daemon-button")).toBeNull()
  }
  click("plugin-remove-sample")
  await waitFor(() =>
    expect(screen.queryByTestId("plugin-row-sample")).toBeNull(),
  )
  expect(listThemes).toHaveBeenCalledTimes(3)
  expect(screen.queryByTestId("restart-daemon-button")).toBeNull()
})

it("shows the load failure and plugin metadata in the detail panel", async () => {
  await mount([
    core,
    {
      ...user,
      status: "error",
      error: "Invalid entry in /local",
      version: "1.2",
      dir: "/local",
      source: "npm:sample",
      adoptedBy: "adapter",
    },
  ])
  click("plugin-row-sample")
  const panel = within(screen.getByTestId("plugins-detail-panel"))
  expect(panel.getByTestId("plugin-error-detail").textContent).toBe(
    "Invalid entry in …",
  )
  expect(panel.queryByText(/\/local|adapter/)).toBeNull()
  for (const value of ["1.2", "npm:sample"])
    expect(panel.getByText(value)).toBeTruthy()
})

it.each([
  "dir:/private/plugins/sample",
  "file:///private/plugins/sample",
  "/private/plugins/sample",
  "C:\\plugins\\sample",
])("hides local installation paths for %s", async (source) => {
  await mount([core, { ...user, source, dir: "/private/install" }])
  click("plugin-row-sample")
  const panel = screen.getByTestId("plugins-detail-panel")
  expect(within(panel).getByText("Local")).toBeTruthy()
  expect(panel.textContent).not.toContain(source)
  expect(panel.textContent).not.toContain("/private/install")
})

it("uses the desktop restart bridge", async () => {
  const restartDaemon = vi.fn(async () => {})
  vi.stubGlobal("__HEPH_DESKTOP__", { restartDaemon })
  const call = await mount([{ ...core, pendingRestart: true }])
  click("restart-daemon-button")
  await waitFor(() => expect(restartDaemon).toHaveBeenCalledOnce())
  expect(call).not.toHaveBeenCalledWith("daemon.restart", {})
})

it("requests web restart and explains manual recovery when unavailable", async () => {
  const call = await mount([{ ...core, pendingRestart: true }])
  click("restart-daemon-button")
  expect(call).toHaveBeenCalledWith("daemon.restart", {})
  expect(await screen.findByText(/restart heph-workd manually/)).toBeTruthy()
  expect(sessionStorage.getItem("heph.pendingPluginRestartContext")).toBeNull()
})

it("reacts to browser failures and clears them on daemon switch", async () => {
  const stores = createWorkbenchStores()
  await mount([core, { ...user, status: "active" }], stores)
  click("plugin-row-sample")
  const row = within(screen.getByTestId("plugin-row-sample"))
  expect(row.getByText("Enabled")).toBeTruthy()
  act(() =>
    stores.clientPluginErrors.set(() => ({
      sample: "Mount rejected",
      extra: "Import failed",
    })),
  )
  expect(row.getByText("Error")).toBeTruthy()
  expect(row.queryByText("Enabled")).toBeNull()
  expect(screen.getByTestId("plugin-error-detail").textContent).toContain(
    "Mount rejected",
  )
  expect(screen.getByText(/extra.*Import failed/)).toBeTruthy()
  act(() => stores.resetEphemeral())
  expect(row.getByText("Enabled")).toBeTruthy()
  expect(screen.queryByTestId("plugin-error-detail")).toBeNull()
  expect(screen.queryByText(/Import failed/)).toBeNull()
})

it("keeps daemon failures and disabled badges when clients fail", async () => {
  const stores = createWorkbenchStores()
  stores.clientPluginErrors.set(() => ({
    core: "Client failed",
    sample: "Stale failure",
  }))
  await mount(
    [
      { ...core, status: "error", error: "Host failed" },
      { ...user, enabled: false },
    ],
    stores,
  )
  const detail = screen.getByTestId("plugin-error-detail").textContent
  expect(detail).toContain("Host failed")
  expect(detail?.match(/Client failed/g)).toHaveLength(1)
  expect(
    within(screen.getByTestId("plugins-detail-panel")).queryByText("Client"),
  ).toBeNull()
  expect(
    within(screen.getByTestId("plugin-row-sample")).getByText("Disabled"),
  ).toBeTruthy()
})

it("restores Discover filters once and only for the restarting daemon", () => {
  const context = {
    endpoint: "http://localhost:8080",
    pluginsTab: "discover",
    selectedPluginId: null,
    discover: {
      query: "chat",
      category: "tools",
      filter: "compatible",
      sort: "stars",
    },
  } as const
  savePluginRestart(context)
  expect(consumePluginRestart(context.endpoint)).toEqual(context)
  expect(consumePluginRestart(context.endpoint)).toBeUndefined()
  savePluginRestart(context)
  expect(consumePluginRestart("http://other")).toBeUndefined()
  expect(consumePluginRestart(context.endpoint)).toBeUndefined()
})

it("keeps the post-save MCP list when the initial request resolves last", async () => {
  const initial = Promise.withResolvers<unknown>()
  const save = Promise.withResolvers<void>()
  const list = vi
    .fn()
    .mockReturnValueOnce(initial.promise)
    .mockResolvedValue([{ id: "new", command: "node" }])
  const call = vi.fn(async (method: string) => {
    if (method === "mcp.list") return list()
    if (method === "mcp.upsert") return save.promise
    return []
  })
  const { container } = render(
    <AppProvider
      client={{ call } as unknown as DaemonRpcClient}
      stores={createWorkbenchStores()}
      initialLocale="en"
    >
      <SettingsPluginsView initialTab="mcp" />
    </AppProvider>,
  )
  click("add-mcp-server-button")
  const form = container.querySelector("form") as HTMLFormElement
  for (const [name, value] of Object.entries({ id: "new", command: "node" })) {
    fireEvent.change(form.elements.namedItem(name) as HTMLInputElement, {
      target: { value },
    })
  }
  fireEvent.click(screen.getByRole("button", { name: "Add argument" }))
  const input = screen.getByRole("textbox", { name: "Args 1" })
  fireEvent.change(input, { target: { value: "/my scripts/server.js" } })
  expect(fireEvent.keyDown(input, { key: "Enter", keyCode: 229 })).toBe(false)
  act(() => {
    fireEvent.submit(form)
    fireEvent.submit(form)
  })
  expect(
    call.mock.calls.filter(([method]) => method === "mcp.upsert"),
  ).toHaveLength(1)
  expect(call).toHaveBeenCalledWith(
    "mcp.upsert",
    expect.objectContaining({ args: ["/my scripts/server.js"] }),
  )
  await act(async () => save.resolve())
  await screen.findByTestId("mcp-row-new")
  await act(async () => initial.resolve([{ id: "old", command: "node" }]))
  expect(screen.queryByTestId("mcp-row-old")).toBeNull()
  expect(screen.getByTestId("mcp-row-new")).toBeTruthy()
})

it("drops pending plugin results and MCP credentials on endpoint switch", async () => {
  const initial = Promise.withResolvers<unknown>()
  const stores = createWorkbenchStores()
  const endpoint = {
    endpointGeneration: 0,
    call: vi.fn(async (method: string) =>
      method === "plugin.list"
        ? endpoint.endpointGeneration === 0
          ? initial.promise
          : [user]
        : [],
    ),
  }
  render(
    <AppProvider
      client={endpoint as unknown as DaemonRpcClient}
      stores={stores}
      initialLocale="en"
    >
      <SettingsPluginsView initialTab="mcp" />
    </AppProvider>,
  )
  click("add-mcp-server-button")
  fireEvent.change(screen.getByRole("textbox", { name: /environment/i }), {
    target: { value: "TOKEN=private" },
  })
  act(() => {
    endpoint.endpointGeneration++
    stores.daemon.set((current) => ({ ...current }))
  })
  expect(screen.queryByDisplayValue("TOKEN=private")).toBeNull()
  fireEvent.click(screen.getByRole("tab", { name: "Installed" }))
  await screen.findByTestId("plugin-row-sample")
  await act(async () => initial.resolve([core]))
  expect(screen.queryByTestId("plugin-row-core")).toBeNull()
  expect(screen.getByTestId("plugin-row-sample")).toBeTruthy()
})

it("offers localized recovery when a desktop restart fails", async () => {
  vi.stubGlobal("__HEPH_DESKTOP__", {
    restartDaemon: vi
      .fn()
      .mockRejectedValue(
        new Error(
          "Error invoking remote method 'heph:restart-daemon': TimeoutError",
        ),
      ),
  })
  const stores = createWorkbenchStores()
  const endpoint = { endpointGeneration: 0 }
  const call = await mount(
    [{ ...core, pendingRestart: true }],
    stores,
    endpoint,
  )
  click("restart-daemon-button")
  expect(await screen.findByText(/restart heph-workd manually/)).toBeTruthy()
  expect(screen.queryByText(/TimeoutError/)).toBeNull()
  act(() => {
    endpoint.endpointGeneration++
    stores.daemon.set((current) => ({ ...current }))
  })
  await screen.findByTestId("plugin-row-core")
  expect(screen.queryByText(/restart heph-workd manually/)).toBeNull()
  expect(call).not.toHaveBeenCalledWith("daemon.restart", {})
})
