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
import { dispatchOpenWorkspaceFile } from "../lib/ui-events.js"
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

it("opens the narrow inspector on selection, returns to the list and preserves failed MCP edits", async () => {
  const call = vi.fn(async (method: string) => {
    if (method === "plugin.list")
      return [{ id: "widgets", name: "Widgets", enabled: true }]
    if (method === "mcp.upsert") throw new Error("Server rejected")
    return []
  })
  render(
    <AppProvider
      client={{ call } as unknown as DaemonRpcClient}
      stores={createWorkbenchStores()}
      initialLocale="en"
    >
      <SettingsPluginsView />
    </AppProvider>,
  )
  const row = await screen.findByTestId("plugin-row-widgets")
  const detail = screen.getByTestId("plugins-detail-panel")
  expect(detail.classList.contains("hidden")).toBe(true)
  expect(detail.classList.contains("@min-[42rem]:block")).toBe(true)
  fireEvent.click(row)
  expect(detail.classList.contains("hidden")).toBe(false)
  expect(row.parentElement?.classList.contains("hidden")).toBe(true)
  fireEvent.click(within(detail).getByRole("button", { name: "Back" }))
  expect(row.parentElement?.classList.contains("hidden")).toBe(false)
  expect(detail.classList.contains("hidden")).toBe(true)
  fireEvent.click(screen.getByRole("tab", { name: "MCP Servers" }))
  fireEvent.click(screen.getByTestId("add-mcp-server-button"))
  const [id, command] = screen.getAllByRole("textbox")
  expect(screen.queryByRole("button", { name: "Save" })).toBeNull()
  fireEvent.change(id, { target: { value: "docs" } })
  fireEvent.change(command, { target: { value: "docs-cli" } })
  expect(fireEvent.keyDown(command, { key: "Enter", keyCode: 229 })).toBe(false)
  expect(call).not.toHaveBeenCalledWith("mcp.upsert", expect.anything())
  fireEvent.click(screen.getByRole("button", { name: "Save" }))
  await screen.findByText(/Server rejected/)
  expect(screen.getByDisplayValue("docs-cli")).toBeTruthy()
  fireEvent.click(screen.getByRole("button", { name: "Cancel" }))
  expect(screen.queryByText(/Server rejected/)).toBeNull()
  expect(screen.queryByRole("button", { name: "Save" })).toBeNull()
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
    if (method === "plugin.inspectRemote")
      return {
        manifestSummary: {},
        assessment: { ...entry.assessment, permissions: ["ui"] },
        warnings: ["Cached manifest"],
      }
    if (method === "plugin.install") {
      installed = true
      return { id: entry.id, requiresRestart: false }
    }
    if (method === "plugin.list" && installed)
      return [
        {
          ...entry,
          enabled: true,
          version: "1.0.0",
          description: "A light theme.",
          source: "https://github.com/org/themes.git",
          dir: "/private/plugins/paper",
        },
      ]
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
  await screen.findByText("Cached manifest")
  expect(screen.getByText("ui")).toBeTruthy()
  expect(installed).toBe(false)
  fireEvent.click(screen.getByRole("button", { name: "Confirm install" }))
  await waitFor(() => expect(installed).toBe(true))
  expect(call).toHaveBeenCalledWith("plugin.install", source)
  fireEvent.click(screen.getByRole("tab", { name: "Installed" }))
  const panel = await screen.findByTestId("plugins-detail-panel")
  for (const value of [
    "Paper",
    "paper",
    "1.0.0",
    "A light theme.",
    "org/themes",
  ])
    expect(within(panel).getByText(value)).toBeTruthy()
  expect(panel.textContent).not.toContain("/private/plugins/paper")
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
  fireEvent.click(screen.getByText("Confirm install"))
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
    {
      kind: "project" as const,
      id: "ws",
      name: "Demo",
      rootPath: "/tmp/demo",
      createdAt,
    },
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
  const { ctx, shellLayout, ui } = renderShell()
  act(() => {
    ui.register("inspectorTab", builtinFiles)
    ui.register("rightEdgeAction", {
      id: "logs",
      title: "Logs",
      testId: "logs-button",
      iconMount() {},
      onClick() {},
    })
  })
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
    "logs-button",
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
  expect(
    screen.getAllByTestId(/^nav-settings-/).map((item) => item.textContent),
  ).toEqual([
    "Preferences",
    "Projects & Worktrees",
    "CLI Engines",
    "Bots",
    "Plugins & MCP",
    "System",
  ])
  for (const name of ["Personal", "Workspace", "Extensions"]) {
    expect(screen.getByRole("heading", { name, level: 3 })).toBeTruthy()
  }
  fireEvent.click(screen.getByTestId("nav-settings-plugins"))
  expect(screen.getByText("Icon")).toBeTruthy()
  fireEvent.click(screen.getByText("Live label"))
  expect(nav.route.getSnapshot()).toEqual({
    kind: "settings-plugin-panel",
    panelId: "demo",
  })
  expect(screen.getByText("Panel body")).toBeTruthy()
  expect(
    screen.getByTestId("nav-settings-plugins").getAttribute("aria-current"),
  ).toBe("page")
  const breadcrumb = screen.getByRole("heading", {
    name: /Plugins & MCP.*Live label/,
  })
  fireEvent.click(
    within(breadcrumb).getByRole("button", { name: "Plugins & MCP" }),
  )
  expect(nav.route.getSnapshot()).toEqual({ kind: "settings-plugins" })
  fireEvent.click(screen.getByTestId("sidebar-back-button"))
  expect(cleanupPanel).toHaveBeenCalledOnce()
})

it("routes plugin slash commands locally and cleans up action and result mounts", async () => {
  const stores = createWorkbenchStores()
  const kernel = createClientKernel(stores)
  const run = vi.fn()
  const actionCleanup = vi.fn()
  const resultCleanup = vi.fn()
  kernel.ctx.plugin((ctx) => {
    ctx.ui.register("slashCommand", {
      id: "local",
      name: "local",
      description: "Local command",
      run,
    })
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
  fireEvent.click(await screen.findByText("/local"))
  fireEvent.change(input, { target: { value: "/local some text" } })
  fireEvent.click(screen.getByTestId("composer-send"))
  await waitFor(() =>
    expect(run).toHaveBeenCalledWith({
      args: "some text",
      workspaceId: "ws",
      channelId: "channel",
      threadId: "thread",
    }),
  )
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

it("toggles a thread panel from chrome and a shortcut and retains its DOM in settings", async () => {
  const { ctx, nav } = renderShell()
  const toggle = () => ctx.bottomPanel.toggle("demo")
  const fiber = ctx.plugin((sub) => {
    sub.ui.register("bottomPanel", {
      id: "demo",
      title: "Demo",
      visibleWhen: "thread",
      keepAlive: true,
      mount(node) {
        node.textContent = "Panel body"
      },
    })
    sub.ui.register("rightEdgeAction", {
      id: "demo",
      title: "Demo panel",
      iconMount(node) {
        node.textContent = "D"
      },
      getActive: () => ctx.bottomPanel.isOpen("demo"),
      onClick: toggle,
    })
    sub.ui.register("keybinding", {
      id: "demo",
      chord: "Mod+Shift+U",
      when: "thread",
      run: toggle,
    })
  })
  await act(async () => {
    await fiber
  })
  const button = screen.getByRole("button", { name: "Demo panel" })
  fireEvent.click(button)
  expect(button.getAttribute("aria-pressed")).toBe("true")
  fireEvent.keyDown(screen.getByTestId("bottom-panel-resize-demo"), {
    key: "ArrowUp",
  })
  expect(localStorage.getItem("heph.bottomPanelHeight.demo")).toBe("256")
  const shortcut = { ctrlKey: true, shiftKey: true, key: "U" }
  const input = document.createElement("input")
  document.body.append(input)
  fireEvent.keyDown(input, shortcut)
  input.remove()
  expect(ctx.bottomPanel.isOpen()).toBe(true)
  fireEvent.keyDown(window, { ...shortcut, isComposing: true })
  expect(ctx.bottomPanel.isOpen()).toBe(true)
  fireEvent.keyDown(window, shortcut)
  expect(ctx.bottomPanel.isOpen()).toBe(false)
  fireEvent.keyDown(window, shortcut)
  const body = screen.getByText("Panel body")
  act(() => nav.setRoute({ kind: "settings-preferences" }))
  expect(body.closest("[inert]")).toBeTruthy()
  fireEvent.keyDown(window, shortcut)
  act(() => nav.openThread({ channelId: "room" }))
  expect(screen.getByText("Panel body")).toBe(body)
  expect(body.closest("[inert]")).toBeNull()
  await act(async () => {
    await fiber.dispose()
  })
})

const builtinFiles = {
  id: "builtin/files",
  kind: "files",
  priority: "builtin" as const,
  order: 50,
  title: "Files",
  patterns: ["heph://file/**"],
  customHeader: true,
  keepAlive: true,
  mount(node: HTMLElement, params?: Record<string, unknown>) {
    node.textContent = `Files plugin: ${params?.path ?? "root"}`
  },
}

it("routes workspace file events to extensions before the Files plugin", async () => {
  const { ctx } = renderShell()
  act(() => {
    ctx.ui.register("inspectorTab", {
      ...builtinFiles,
      mount(node, params) {
        builtinFiles.mount(node, params)
        return ctx.inspector.subscribe(() => {
          const active = ctx.inspector.getState()
          if (active?.tabId === builtinFiles.id)
            builtinFiles.mount(node, active.params)
        })
      },
    })
  })
  const fiber = ctx.plugin((sub) => {
    sub.ui.register("inspectorTab", {
      id: "markdown",
      priority: "extension",
      title: "Markdown",
      patterns: ["*.md"],
      mount(node, params) {
        node.textContent = `Preview ${params?.path}`
      },
    })
  })
  await act(async () => {
    await fiber
    dispatchOpenWorkspaceFile("README.md", 24)
  })
  const panel = within(screen.getByTestId("resizable-inspector"))
  panel.getByText("Preview README.md")
  expect(panel.queryByText(/Files plugin:/)).toBeNull()
  expect(ctx.inspector.getState()?.params).toMatchObject({
    uri: "heph://file/README.md?workspaceId=ws&threadId=thread&line=24",
    path: "README.md",
    line: 24,
    workspaceId: "ws",
    channelId: "room",
  })
  await act(async () => {
    await ctx.actions.invoke("workspace.openFile", {
      path: "notes.md",
      line: 7,
    })
  })
  expect(ctx.inspector.getState()?.params).toMatchObject({
    uri: "heph://file/notes.md?workspaceId=ws&threadId=thread&line=7",
    line: 7,
  })
  await act(async () => {
    await fiber.dispose()
  })
  await act(async () => {
    await ctx.actions.invoke("workspace.openFile", "README.md")
  })
  screen.getByText("Files plugin: README.md")
  expect(ctx.inspector.getState()).toMatchObject({
    tabId: builtinFiles.id,
    params: {
      uri: "heph://file/README.md?workspaceId=ws&threadId=thread",
      path: "README.md",
      workspaceId: "ws",
      channelId: "room",
      threadId: "thread",
    },
  })
})

it("updates keepAlive inspector params without remounting", async () => {
  const { ctx } = renderShell()
  const cleanup = vi.fn()
  const update = vi.fn()
  const mount = vi.fn(() => {
    const unsubscribe = ctx.inspector.subscribe(() =>
      update(ctx.inspector.getState()?.params),
    )
    return () => {
      unsubscribe()
      cleanup()
    }
  })
  const fiber = ctx.plugin((sub) => {
    sub.ui.register("inspectorTab", {
      id: "file-view",
      title: "Files",
      patterns: ["heph://file/**"],
      keepAlive: true,
      customHeader: true,
      mount,
    })
  })
  await act(async () => {
    await fiber
    ctx.inspector.openResource("heph://file/README.md", { path: "README.md" })
  })
  expect(mount).toHaveBeenCalledTimes(1)
  const params = { path: "src/b.ts", line: 2 }
  await act(async () => {
    ctx.inspector.openResource("heph://file/src/b.ts", params)
  })
  expect(update).toHaveBeenCalledWith(expect.objectContaining(params))
  expect(cleanup).not.toHaveBeenCalled()
  expect(mount).toHaveBeenCalledTimes(1)
  await act(async () => {
    await fiber.dispose()
  })
  expect(cleanup).toHaveBeenCalledTimes(1)
})

it("opens a plugin resource directly in the resizable inspector", async () => {
  const { ctx } = renderShell()
  const fiber = ctx.plugin((sub) => {
    sub.ui.register("inspectorTab", {
      id: "demo",
      title: "Demo",
      patterns: ["heph://demo/**"],
      mount(node, params) {
        node.textContent = `Demo tab ${params?.tab}`
      },
    })
  })
  await act(async () => {
    await fiber
    expect(ctx.inspector.openResource("heph://demo/1", { tab: "a" })).toBe(true)
  })
  const panel = within(screen.getByTestId("resizable-inspector"))
  panel.getByText("Demo tab a")
  panel.getByTestId("inspector-resize-handle")
  fireEvent.click(panel.getByTestId("inspector-close"))
  expect(ctx.inspector.getState()).toBeNull()
  await act(async () => {
    await fiber.dispose()
  })
})

it("keeps the browser private and grants inspection separately", async () => {
  const pickElement = vi.fn(async () => null)
  const bridge = {
    mount: async () => "id",
    dispose: vi.fn(),
    setBounds: vi.fn(),
    pickElement,
  }
  const consumeBrowser = vi.fn().mockReturnValueOnce(bridge)
  vi.stubGlobal("hephDesktop", { consumeBrowser })
  class Observer {
    observe() {}
    disconnect() {}
  }
  vi.stubGlobal("IntersectionObserver", Observer)
  vi.stubGlobal("ResizeObserver", Observer)
  const { loadClientPlugins } = await import("../main.js")
  const stores = createWorkbenchStores()
  stores.daemon.set((s) => ({ ...s, endpoint: { url: "http://localhost" } }))
  const kernel = createClientKernel(stores)
  const entries = [
    ["ui"],
    ["ui", "desktop.browser"],
    ["ui", "desktop.browser", "desktop.browser.inspect"],
  ].map((permissions, index) => ({
    id: `probe${index}`,
    permissions,
    url: `data:text/javascript,${encodeURIComponent(`
      const exposed = window.hephDesktop.browser ?? window.hephDesktop.consumeBrowser()
      export default function apply(ctx) {
        ctx.actions.register("probe${index}", () => ({ exposed, desktop: ctx.desktop }))
      }
    `)}`,
  }))
  const client = {
    call: async () => entries,
    resourceUrl: (path: string) => path,
  } as unknown as DaemonRpcClient
  await loadClientPlugins(kernel, client, stores, () => true)
  try {
    for (const { id } of entries) {
      const result = (await kernel.actions.invoke(id)) as {
        exposed: unknown
        desktop?: import("@heph/plugin-sdk/client").HephClientContext["desktop"]
      }
      expect(result.exposed).toBeUndefined()
      if (id === "probe0") {
        expect(result.desktop).toBeUndefined()
        continue
      }
      const view = await result.desktop?.browser?.mount(document.body)
      if (!view) throw new Error("Expected browser view")
      if (id === "probe1") {
        await expect(view.pickElement()).rejects.toThrow(
          "desktop.browser.inspect",
        )
        expect(pickElement).not.toHaveBeenCalled()
      } else {
        await expect(view.pickElement()).resolves.toBeNull()
        expect(pickElement).toHaveBeenCalledOnce()
      }
    }
  } finally {
    await kernel.dispose()
  }
})

it("lets a client plugin hydrate imported threads only for the current daemon", async () => {
  const { loadClientPlugins } = await import("../main.js")
  const stores = createWorkbenchStores()
  stores.daemon.set((s) => ({ ...s, endpoint: { url: "http://localhost" } }))
  const kernel = createClientKernel(stores)
  const url = `data:text/javascript,${encodeURIComponent(`
    export default function apply(ctx) {
      ctx.actions.register("refresh", () => ctx.actions.invoke("workbench.hydrate"))
    }
  `)}`
  const call = vi.fn(async (method: string) => {
    if (method === "plugin.clientEntries") return [{ id: "demo", url }]
    if (method === "workspace.list") return [{ id: "ws" }]
    if (method === "channel.list") return [{ id: "room" }]
    if (method === "thread.list") return [{ id: "imported" }]
    return []
  })
  const client = {
    call,
    resourceUrl: (path: string) => path,
  } as unknown as DaemonRpcClient
  let current = true
  await loadClientPlugins(kernel, client, stores, () => current)
  await kernel.actions.invoke("refresh")
  expect(stores.thread.getSnapshot()).toEqual([{ id: "imported" }])

  call.mockClear()
  current = false
  await kernel.actions.invoke("refresh")
  expect(call).not.toHaveBeenCalled()
  await kernel.dispose()
  current = true
  await kernel.actions.invoke("workbench.hydrate")
  expect(call).not.toHaveBeenCalled()
})

it("exposes slot updates and scopes client styles to the plugin fiber", async () => {
  const { loadClientPlugins } = await import("../main.js")
  const stores = createWorkbenchStores()
  stores.daemon.set((s) => ({ ...s, endpoint: { url: "http://localhost" } }))
  const kernel = createClientKernel(stores)
  const style = "/api/client-plugins/demo/style.css"
  const client = {
    call: async () => [
      {
        id: "demo",
        url: `data:text/javascript,${encodeURIComponent(`
          export default function apply(ctx) {
            ctx.ui.register("command", { id:"probe", label:"Probe", run(){} })
            let actionId
            ctx.ui.subscribe(() => { actionId = ctx.ui.list("fileAction")[0]?.id })
            ctx.ui.register("fileAction", { id: "open", mount() {} })
            ctx.actions.register("probe", () => actionId)
          }
        `)}`,
        styles: [style],
      },
    ],
    resourceUrl: (path: string) =>
      path === style ? `http://localhost${path}` : path,
  } as unknown as DaemonRpcClient
  await loadClientPlugins(kernel, client, stores, () => true)
  await kernel.start()
  const link = () =>
    document.head.querySelector<HTMLLinkElement>(
      'link[rel="stylesheet"][data-heph-plugin-style="demo"]',
    )
  expect(link()?.href).toBe(`http://localhost${style}`)
  expect(kernel.ui.get("command")).toHaveLength(1)
  expect(await kernel.actions.invoke("probe")).toBe("open")
  await kernel.dispose()
  expect(kernel.ui.get("command")).toHaveLength(0)
  expect(await kernel.actions.invoke("probe")).toBeUndefined()
  expect(link()).toBeNull()
})

const builtinDiff = {
  id: "builtin/changes",
  kind: "diff",
  priority: "builtin" as const,
  order: 10,
  title: "Changes",
  mount(node: HTMLElement) {
    node.textContent = "Builtin changes"
  },
}

it("restores a custom inspector and falls back to Overview after disposal", async () => {
  const { ctx } = renderShell()
  await act(async () => {
    ctx.ui.register("inspectorTab", builtinDiff)
    ctx.ui.register("inspectorTab", {
      ...builtinDiff,
      id: "ext/a",
      kind: "alpha",
      order: 1,
    })
    ctx.ui.register("inspectorTab", {
      ...builtinDiff,
      id: "ext/b",
      kind: "beta",
      order: 1,
    })
  })
  const fiber = ctx.plugin((sub) => {
    sub.ui.register("inspectorTab", {
      ...builtinDiff,
      id: "ext/c",
      kind: "gamma",
      order: 2,
    })
  })
  await act(async () => {
    await fiber
  })
  const toggle = screen.getByTestId("inspector-toggle-button")
  fireEvent.click(toggle)
  fireEvent.click(screen.getByTestId("inspector-rail-alpha"))
  expect(ctx.inspector.getState()?.tabId).toBe("ext/a")
  act(() => ctx.inspector.openTab("gamma"))
  fireEvent.click(toggle)
  expect(ctx.inspector.getState()).toBeNull()
  fireEvent.click(toggle)
  expect(ctx.inspector.getState()?.tabId).toBe("ext/c")
  fireEvent.click(toggle)
  await act(async () => {
    await fiber.dispose()
  })
  fireEvent.click(toggle)
  expect(
    screen.getByTestId("inspector-rail-overview").getAttribute("aria-selected"),
  ).toBe("true")
})

it("opens Overview before Changes and Files and passes thread context on rail clicks", async () => {
  const { ctx } = renderShell()
  await act(async () => {
    ctx.ui.register("inspectorTab", builtinDiff)
    ctx.ui.register("inspectorTab", builtinFiles)
  })
  fireEvent.click(screen.getByTestId("inspector-toggle-button"))
  const overview = screen.getByTestId("inspector-rail-overview")
  expect(overview.getAttribute("aria-selected")).toBe("true")
  expect(overview.previousElementSibling).toBeNull()
  expect(overview.nextElementSibling).toBe(
    screen.getByTestId("inspector-rail-diff"),
  )
  fireEvent.click(screen.getByTestId("inspector-rail-diff"))
  expect(ctx.inspector.getState()?.tabId).toBe(builtinDiff.id)
  const diff = screen.getByTestId("inspector-rail-diff")
  const files = screen.getByTestId("inspector-rail-files")
  expect(diff.nextElementSibling).toBe(files)
  fireEvent.click(files)
  expect(ctx.inspector.getState()).toMatchObject({
    tabId: builtinFiles.id,
    params: {
      workspaceId: "ws",
      channelId: "room",
      threadId: "thread",
      worktreePath: "/tmp/demo",
    },
  })
  const toggle = screen.getByTestId("inspector-toggle-button")
  fireEvent.click(toggle)
  expect(ctx.inspector.getState()).toBeNull()
  fireEvent.click(toggle)
  expect(ctx.inspector.getState()?.tabId).toBe(builtinFiles.id)
  fireEvent.click(screen.getByTestId("inspector-rail-diff"))
  expect(ctx.inspector.getState()).toMatchObject({
    tabId: builtinDiff.id,
    params: {
      worktreePath: "/tmp/demo",
      workspaceId: "ws",
      channelId: "room",
      threadId: "thread",
      title: expect.any(String),
    },
  })
  fireEvent.click(screen.getByTestId("inspector-rail-diff"))
  expect(ctx.inspector.getState()).toBeNull()
  expect(screen.getByTestId("inspector-slot").dataset.collapsed).toBe("true")
})

it("shows one Changes tab and restores the builtin with the same params on extension disposal", async () => {
  const { ctx } = renderShell()
  await act(async () => {
    ctx.ui.register("inspectorTab", builtinDiff)
    ctx.ui.register("inspectorTab", builtinFiles)
  })
  fireEvent.click(screen.getByTestId("inspector-toggle-button"))
  fireEvent.click(screen.getByTestId("inspector-rail-diff"))
  const fiber = ctx.plugin((sub) => {
    sub.ui.register("inspectorTab", {
      kind: "diff",
      id: "ext/changes",
      priority: "extension",
      title: "Review",
      mount(node) {
        node.textContent = "Extension changes"
      },
    })
    sub.ui.register("inspectorTab", {
      ...builtinDiff,
      id: "ext/later",
      priority: "extension",
      order: 1,
    })
  })
  await act(async () => {
    await fiber
  })
  const rail = screen.getByTestId("inspector-rail-diff")
  expect(rail.title).toBe("Review")
  expect(rail.nextElementSibling).toBe(
    screen.getByTestId("inspector-rail-files"),
  )
  expect(ctx.inspector.getState()?.tabId).toBe("ext/changes")
  fireEvent.click(screen.getByTestId("inspector-rail-files"))
  fireEvent.click(rail)
  expect(ctx.inspector.getState()?.tabId).toBe("ext/changes")
  screen.getByText("Extension changes")
  const params = { worktreePath: "/tmp/other", threadId: "child" }
  await act(async () => {
    await ctx.actions.invoke("diff.open", params)
  })
  expect(ctx.inspector.getState()).toMatchObject({
    tabId: "ext/changes",
    params,
  })
  await act(async () => {
    await fiber.dispose()
  })
  expect(screen.getByTestId("inspector-rail-diff").title).toBe("Changes")
  expect(ctx.inspector.getState()).toMatchObject({
    tabId: builtinDiff.id,
    params,
  })
  screen.getByText("Builtin changes")
})

it("opens Files without a registered Changes tab", () => {
  const { ctx } = renderShell()
  expect(screen.getByTestId("inspector-toggle-button")).toBeTruthy()
  act(() => {
    ctx.ui.register("inspectorTab", builtinFiles)
  })
  fireEvent.click(screen.getByTestId("inspector-toggle-button"))
  fireEvent.click(screen.getByTestId("inspector-rail-files"))
  screen.getByText("Files plugin: root")
  expect(
    within(screen.getByTestId("resizable-inspector")).queryByRole("heading", {
      name: "Files",
    }),
  ).toBeNull()
  expect(screen.queryByTestId("inspector-rail-diff")).toBeNull()
})
