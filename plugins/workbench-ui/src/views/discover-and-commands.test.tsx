/** @vitest-environment jsdom */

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
import { createClientKernel } from "../client-kernel.js"
import { ChatComposer } from "../components/ChatComposer.js"
import { TurnStream } from "../components/TurnStream.js"
import { createToastController } from "../primitives/Toaster.js"
import type { DaemonRpcClient } from "../rpc-client.js"
import { createStore, createWorkbenchStores } from "../stores.js"
import { SettingsDiscoverTab } from "./SettingsDiscoverTab.js"
import { SettingsPluginsView } from "./SettingsPluginsView.js"
import { WorkbenchShell } from "./WorkbenchShell.js"

afterEach(() => {
  cleanup()
  vi.unstubAllGlobals()
  localStorage.clear()
})

function selectOption(name: string, option: string) {
  fireEvent.click(screen.getByRole("combobox", { name }))
  fireEvent.click(screen.getByRole("option", { name: option }))
}

it("keeps unverified entries available by default and sorts filtered results", async () => {
  const entries = ["unverified", "unsupported", "supported", "partial"].map(
    (level, index) => ({
      id: level,
      name: level,
      assessment: { level },
      downloads: index,
      stars: index === 2 ? 1 : 0,
    }),
  )
  const call = vi.fn().mockResolvedValue({ entries })
  const onStateChange = vi.fn()
  render(
    <AppProvider
      client={{ call } as unknown as DaemonRpcClient}
      stores={createWorkbenchStores()}
      initialLocale="en"
    >
      <SettingsDiscoverTab
        installed={[]}
        blocked={false}
        onInstall={vi.fn()}
        onStateChange={onStateChange}
      />
    </AppProvider>,
  )
  await screen.findByRole("heading", { name: "unverified" })
  const names = () =>
    screen.getAllByRole("heading").map((node) => node.textContent)
  expect(names()).toEqual(["unverified", "supported", "partial"])
  selectOption("Compatibility", "Compatible & Partial")
  expect(names()).toEqual(["supported", "partial"])
  selectOption("Sort by", "Downloads")
  expect(names()).toEqual(["partial", "supported"])
  selectOption("Sort by", "Stars")
  expect(names()).toEqual(["supported", "partial"])
  expect(onStateChange).toHaveBeenLastCalledWith({
    query: "",
    category: "",
    filter: "compatible",
    sort: "stars",
  })
  selectOption("Compatibility", "Supported only")
  expect(names()).toEqual(["supported"])
  selectOption("Compatibility", "Unverified")
  expect(names()).toEqual(["unverified"])
  selectOption("Compatibility", "Incompatible")
  expect(names()).toEqual(["unsupported"])
  expect(call).toHaveBeenCalledTimes(1)
})

it("installs a catalog theme from its repository subdirectory without a restart", async () => {
  const source = { repo: "org/themes", ref: "v1", path: "plugins/paper" }
  const entry = {
    ...source,
    id: "paper",
    kind: "theme",
    name: "Paper",
    previewColors: ["#abc", "url(unsafe)"],
    assessment: { level: "supported" },
  }
  let installed = false
  const call = vi.fn(async (method: string) => {
    if (method === "plugin.discover") return { entries: [entry] }
    if (method === "plugin.install") {
      installed = true
      return { id: entry.id, requiresRestart: false }
    }
    if (method === "plugin.list" && installed)
      return [{ ...entry, enabled: true }]
    return []
  })
  const listThemes = vi.fn().mockResolvedValue({ themes: [] })
  const { container } = render(
    <AppProvider
      client={{ call, listThemes } as unknown as DaemonRpcClient}
      stores={createWorkbenchStores()}
      toast={createToastController()}
      initialLocale="en"
    >
      <SettingsPluginsView initialTab="discover" />
    </AppProvider>,
  )
  await screen.findByText("Theme")
  expect(
    container.querySelectorAll("span[style*='background-color']"),
  ).toHaveLength(1)
  listThemes.mockClear()
  fireEvent.click(screen.getByRole("button", { name: "Install" }))
  await screen.findByText("Installed")
  expect(call).toHaveBeenCalledWith("plugin.install", source)
  expect(listThemes).toHaveBeenCalled()
  expect(screen.queryByTestId("restart-daemon-button")).toBeNull()
})

it("filters the catalog, inspects manifests on demand and installs the recommended spec", async () => {
  const entries = [
    {
      id: "sample",
      name: "Sample",
      category: "Tools",
      assessment: { level: "unverified" },
    },
    {
      id: "legacy",
      name: "Legacy",
      category: "Other",
      assessment: { level: "unsupported", reason: "Requires newer host" },
    },
  ]
  const installation = Promise.withResolvers<void>()
  let installed = false
  let sources: { id: string; name: string; url: string }[] = []
  const url = "https://example.org/catalog.json"
  const call = vi.fn(async (method: string, params?: { query?: string }) => {
    switch (method) {
      case "plugin.discover":
        return {
          entries: entries.filter((entry) =>
            entry.name.includes(params?.query ?? ""),
          ),
          warnings: [],
        }
      case "plugin.inspectRemote":
        return {
          manifestSummary: { version: "1.0" },
          assessment: {
            level: "partial",
            verified: true,
            availableCapabilities: ["commands"],
            missingCapabilities: ["widgets"],
            recommendedSpec: "npm:sample-package",
          },
        }
      case "plugin.install":
        await installation.promise
        installed = true
        return { id: "sample", requiresRestart: true }
      case "plugin.list":
        return installed
          ? [{ id: "sample", enabled: true, pendingRestart: true }]
          : []
      case "plugin.sources.list":
        return sources
      case "plugin.sources.add":
        sources = [{ id: "custom", name: "Custom", url }]
        return {}
      case "plugin.sources.remove":
        sources = []
        return {}
      default:
        return []
    }
  })
  render(
    <AppProvider
      client={{ call } as unknown as DaemonRpcClient}
      stores={createWorkbenchStores()}
      toast={createToastController()}
      initialLocale="en"
    >
      <SettingsPluginsView />
    </AppProvider>,
  )
  fireEvent.click(screen.getByRole("tab", { name: "Discover" }))
  await screen.findByText("Sample")
  expect(screen.queryByText("Legacy")).toBeNull()
  selectOption("Compatibility", "All")
  expect(screen.getByText("Requires newer host")).toBeTruthy()
  fireEvent.click(screen.getByText("Tools"))
  expect(screen.queryByText("Legacy")).toBeNull()
  const search = screen.getByLabelText("Search plugins")
  expect(fireEvent.keyDown(search, { key: "Enter", keyCode: 229 })).toBe(false)
  fireEvent.change(search, { target: { value: "Sam" } })
  await waitFor(() =>
    expect(call).toHaveBeenCalledWith("plugin.discover", {
      query: "Sam",
      refresh: false,
    }),
  )
  fireEvent.click(screen.getByRole("button", { name: "Refresh" }))
  await waitFor(() =>
    expect(call).toHaveBeenCalledWith("plugin.discover", {
      query: "Sam",
      refresh: true,
    }),
  )
  expect(
    call.mock.calls.some(([method]) => method === "plugin.inspectRemote"),
  ).toBe(false)
  fireEvent.click(await screen.findByText("Details"))
  await screen.findByText("widgets")
  expect(screen.getByText("commands")).toBeTruthy()
  expect(screen.getByText("Available ✓")).toBeTruthy()
  expect(screen.getByText("Missing ×")).toBeTruthy()
  expect(screen.getByText("Verified")).toBeTruthy()
  expect(call).toHaveBeenCalledWith(
    "plugin.inspectRemote",
    expect.objectContaining({ id: "sample" }),
  )
  fireEvent.click(screen.getByText("Install"))
  await screen.findByText("Installing")
  installation.resolve()
  await screen.findByTestId("restart-daemon-button")
  expect(call).toHaveBeenCalledWith("plugin.install", {
    spec: "npm:sample-package",
  })
  await screen.findByText("Restart required")
  fireEvent.click(screen.getByText("Sources"))
  const dialog = within(await screen.findByRole("dialog"))
  const input = dialog.getByLabelText("Catalog URL")
  await waitFor(() => expect(input.hasAttribute("disabled")).toBe(false))
  fireEvent.change(input, { target: { value: url } })
  expect(fireEvent.keyDown(input, { key: "Enter", keyCode: 229 })).toBe(false)
  expect(
    call.mock.calls.some(([method]) => method === "plugin.sources.add"),
  ).toBe(false)
  fireEvent.click(dialog.getByText("Add source"))
  fireEvent.click(await dialog.findByRole("button", { name: "Remove" }))
  await waitFor(() =>
    expect(dialog.queryByRole("button", { name: "Remove" })).toBeNull(),
  )
  expect(call).toHaveBeenCalledWith("plugin.sources.add", {
    name: "example.org",
    url,
  })
  expect(call).toHaveBeenCalledWith("plugin.sources.remove", { id: "custom" })
})

function renderShell() {
  const stores = createWorkbenchStores()
  const createdAt = "2026-12-24T00:00:00.000Z"
  stores.workspace.set(() => [
    { id: "ws", name: "Demo", rootPath: "/tmp/demo", createdAt },
  ])
  stores.channel.set(() => [
    {
      id: "room",
      kind: "channel",
      workspaceId: "ws",
      name: "Room",
      leadAgentId: "agent",
      memberAgentIds: ["agent"],
      maxAutoHops: 5,
    },
  ])
  stores.thread.set(() => [
    { id: "thread", workspaceId: "ws", channelId: "room", createdAt },
  ])
  const kernel = createClientKernel(stores)
  kernel.nav.openThread({ channelId: "room" })
  const client = {
    call: vi.fn(async () => ({})),
    workspaceListExternalApps: vi.fn(async () => []),
    retry: vi.fn(),
  } as unknown as DaemonRpcClient
  render(
    <AppProvider
      client={client}
      stores={stores}
      ui={kernel.ui}
      nav={kernel.nav}
      shellLayout={kernel.shellLayout}
    >
      <WorkbenchShell />
    </AppProvider>,
  )
  return kernel
}

it("shares compact host chrome with an active overlay and restores the toolbar on disposal", async () => {
  vi.stubGlobal("__HEPH_DESKTOP__", { isDesktop: true, platform: "darwin" })
  const { ctx, shellLayout } = renderShell()
  const active = createStore(false)
  const unmount = vi.fn()
  const fork = ctx.plugin((sub) => {
    sub.ui.register("overlay", {
      id: "map",
      chromeMode: "shared-compact",
      active,
      mount(node) {
        node.textContent = "Map overlay"
        return unmount
      },
    })
  })
  await act(async () => {
    await fork
  })
  const controls = [
    "thread-more-menu",
    "inspector-terminal-button",
    "inspector-toggle-button",
  ]
  for (const id of controls) expect(screen.getByTestId(id)).toBeTruthy()
  expect(screen.queryByText("Map overlay")).toBeNull()
  act(() => active.set(() => true))
  expect(screen.getByText("Map overlay")).toBeTruthy()
  for (const id of controls) expect(screen.queryByTestId(id)).toBeNull()
  fireEvent.click(screen.getByTestId("sidebar-toggle"))
  const header = screen.getByTestId("sidebar-toggle").closest("header")
  expect(header?.className).toContain("h-[46px]")
  expect(header?.className).toContain("pl-[76px]")
  expect(screen.getByTestId("right-edge-chrome").className).toContain(
    "top-[8px]",
  )
  expect(screen.getByTestId("sidebar-settings-button")).toBeTruthy()
  await act(async () => {
    await fork.dispose()
  })
  expect(unmount).toHaveBeenCalledOnce()
  for (const id of controls) expect(screen.getByTestId(id)).toBeTruthy()
  act(() => shellLayout.setChromeMode("shared-compact"))
  for (const id of controls) expect(screen.queryByTestId(id)).toBeNull()
  act(() => shellLayout.setChromeMode("default"))
  expect(screen.getByTestId("thread-more-menu")).toBeTruthy()
  expect(screen.queryByTestId("stop-button")).toBeNull()
})

it("routes sidebar shortcuts and mounts an independent settings panel with cleanup", () => {
  const { ui, nav } = renderShell()
  const cleanupPanel = vi.fn()
  const cleanupItem = vi.fn()
  const select = vi.fn()
  act(() => {
    ui.register("settingsPanel", {
      id: "demo",
      namespace: "demo",
      title: "Demo",
      getLabel: () => "Live label",
      iconMount(node) {
        node.textContent = "Icon"
      },
      mount(node) {
        node.textContent = "Panel body"
        return cleanupPanel
      },
    })
    ui.register("sidebarItem", {
      id: "demo",
      title: "Demo",
      mainViewId: "work",
    })
    ui.register("mainView", {
      id: "work",
      title: "Work",
      mount(node) {
        node.textContent = "Main view"
      },
    })
    ui.register("sidebarItem", {
      id: "select",
      title: "Select",
      onSelect: select,
      mainViewId: "work",
    })
    ui.register("sidebarItem", {
      id: "mount",
      title: "Mount",
      mount(node) {
        node.textContent = "Managed item"
        return cleanupItem
      },
    })
  })
  fireEvent.click(screen.getByTestId("sidebar-slot-select"))
  expect(select).toHaveBeenCalledOnce()
  expect(nav.mainView.getSnapshot()).toBeNull()
  fireEvent.click(screen.getByTestId("sidebar-slot-mount"))
  expect(screen.getByText("Managed item").closest("main")).toBeTruthy()
  fireEvent.click(screen.getByTestId("sidebar-slot-demo"))
  expect(cleanupItem).toHaveBeenCalledOnce()
  expect(screen.getByText("Main view")).toBeTruthy()
  fireEvent.click(screen.getByTestId("sidebar-settings-button"))
  expect(screen.getAllByTestId(/^nav-settings-/)).toHaveLength(5)
  fireEvent.click(screen.getByTestId("nav-settings-plugins"))
  expect(screen.getByText("Icon")).toBeTruthy()
  fireEvent.click(screen.getByText("Live label"))
  expect(nav.route.getSnapshot()).toEqual({
    kind: "settings-plugin-panel",
    panelId: "demo",
  })
  expect(screen.getByText("Panel body")).toBeTruthy()
  fireEvent.click(screen.getByTestId("sidebar-back-button"))
  expect(cleanupPanel).toHaveBeenCalledOnce()
})

it("routes plugin slash commands locally and cleans up action and result mounts", async () => {
  const stores = createWorkbenchStores()
  const kernel = createClientKernel(stores)
  const actionCleanup = vi.fn()
  const resultCleanup = vi.fn()
  kernel.ctx.plugin((ctx) => {
    ctx.ui.register("composerAction", {
      id: "annotate",
      title: "Annotate",
      mount(node) {
        node.textContent = "Annotate"
        return actionCleanup
      },
    })
    ctx.ui.register("messageRenderer", {
      id: "lookup-result",
      match: { kind: "command", name: "lookup" },
      render(node, message) {
        node.textContent = `Result ${JSON.stringify(message.card?.payload)}`
        return resultCleanup
      },
    })
  })
  await kernel.start()
  const call = vi.fn(async (method: string, _params?: unknown) => {
    if (method === "commands.list")
      return [{ name: "lookup", description: "Look up a record" }]
    if (method === "commands.execute")
      return {
        ok: true,
        text: "Fallback",
        card: { kind: "command", name: "lookup", payload: { count: 5 } },
      }
    return []
  })
  const view = render(
    <AppProvider
      stores={stores}
      ui={kernel.ui}
      initialLocale="en"
      client={{ call } as unknown as DaemonRpcClient}
    >
      <TurnStream threadId="thread" />
      <TurnStream threadId="other" />
      <ChatComposer
        threadId="thread"
        channelId="channel"
        workspaceId="ws"
        memberAgentIds={[]}
      />
    </AppProvider>,
  )
  expect(screen.getByText("Annotate")).toBeTruthy()
  const input = screen.getByTestId("composer-input")
  fireEvent.change(input, { target: { value: "/" } })
  fireEvent.click(await screen.findByText("/lookup"))
  fireEvent.change(input, { target: { value: "/lookup two words" } })
  fireEvent.click(screen.getByTestId("composer-send"))
  expect(await screen.findByText('Result {"count":5}')).toBeTruthy()
  expect(call).toHaveBeenCalledWith("commands.execute", {
    name: "lookup",
    args: "two words",
    threadId: "thread",
    workspaceId: "ws",
    channelId: "channel",
  })
  expect(
    call.mock.calls.some(([method]) => method === "channels.postHumanMessage"),
  ).toBe(false)
  expect(stores.message.getSnapshot()).toEqual([])
  await kernel.dispose()
  await waitFor(() => expect(resultCleanup).toHaveBeenCalledTimes(1))
  expect(actionCleanup).toHaveBeenCalledTimes(1)
  expect(screen.getByText("Fallback")).toBeTruthy()
  view.unmount()
})

it("preflights direct installs and fails closed on errors and unsupported manifests", async () => {
  const entry = {
    id: "one",
    name: "One",
    npm: "one",
    assessment: { level: "unverified" },
  }
  const call = vi
    .fn()
    .mockResolvedValueOnce({ entries: [entry] })
    .mockRejectedValueOnce(new Error("Manifest unavailable"))
    .mockResolvedValueOnce({
      manifestSummary: {},
      assessment: { level: "unsupported", recommendedSpec: "npm:one@1.0.0" },
    })
  const onInstall = vi.fn()
  render(
    <AppProvider
      client={{ call } as unknown as DaemonRpcClient}
      stores={createWorkbenchStores()}
      initialLocale="en"
    >
      <SettingsDiscoverTab
        installed={[]}
        blocked={false}
        onInstall={onInstall}
      />
    </AppProvider>,
  )
  const install = await screen.findByRole("button", { name: "Install" })
  fireEvent.click(install)
  expect(screen.getByText("Checking")).toBeTruthy()
  await screen.findByText(/Manifest unavailable/)
  expect(onInstall).not.toHaveBeenCalled()
  fireEvent.click(install)
  await screen.findByText("Incompatible")
  expect(onInstall).not.toHaveBeenCalled()
  expect(install.hasAttribute("disabled")).toBe(true)
})

it("limits initial catalog mounts and uses translated descriptions", async () => {
  const entries = Array.from({ length: 100 }, (_, index) => ({
    id: String(index),
    name: `Item ${index}`,
    description: "Sample",
    descriptionZh: "示例",
    assessment: { level: "supported" },
  }))
  const call = vi.fn().mockResolvedValue({ entries })
  render(
    <AppProvider
      client={{ call } as unknown as DaemonRpcClient}
      stores={createWorkbenchStores()}
      initialLocale="zh-CN"
    >
      <SettingsDiscoverTab installed={[]} blocked={false} onInstall={vi.fn()} />
    </AppProvider>,
  )
  const more = await screen.findByText("显示更多插件")
  expect(screen.getAllByText("示例")).toHaveLength(48)
  expect(screen.queryByText("Sample")).toBeNull()
  fireEvent.click(more)
  expect(screen.getAllByText("示例")).toHaveLength(96)
})
