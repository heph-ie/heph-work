/** @vitest-environment jsdom */

import type { AgentProfile, DaemonEventEnvelope } from "@heph/protocol"
import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from "@testing-library/react"
import type { ReactNode } from "react"
import { afterEach, expect, it, vi } from "vitest"
import { AppProvider, STREAM_WIDTH_STORAGE_KEY } from "../app-context.js"
import { ChatComposer } from "../components/ChatComposer.js"
import { CreateEntityModal } from "../components/CreateEntityModal.js"
import { DesktopCloseDialog } from "../components/DesktopCloseDialog.js"
import { en } from "../i18n/en.js"
import {
  readDefaultAccessLevel,
  readDefaultHostToolsPolicy,
  writeDefaultAccessLevel,
  writeDefaultHostToolsPolicy,
} from "../lib/permissions.js"
import { readPreferences } from "../lib/preferences.js"
import { createToastController, Toaster } from "../primitives/Toaster.js"
import type { DaemonRpcClient } from "../rpc-client.js"
import { createWorkbenchStores } from "../stores.js"
import { SettingsAcpAgentsView } from "./SettingsAcpAgentsView.js"

import { SettingsAgentsView } from "./SettingsAgentsView.js"
import { SettingsDaemonView } from "./SettingsDaemonView.js"

import { SettingsPluginsView } from "./SettingsPluginsView.js"
import { SettingsPreferencesView } from "./SettingsPreferencesView.js"

import { SettingsWorkspacesView } from "./SettingsWorkspacesView.js"

afterEach(() => {
  cleanup()
  vi.unstubAllGlobals()
  localStorage.clear()
})

function mount(
  view: ReactNode,
  stores = createWorkbenchStores(),
  call = vi.fn(async (_method: string): Promise<unknown> => ({})),
  locale: "en" | "zh-CN" = "en",
) {
  const toast = createToastController()
  render(
    <AppProvider
      client={{ call } as unknown as DaemonRpcClient}
      stores={stores}
      toast={toast}
      initialLocale={locale}
    >
      {view}
      <Toaster controller={toast} />
    </AppProvider>,
  )
  return call
}

it("shows a dragged reading width with no preset selected", () => {
  localStorage.setItem(STREAM_WIDTH_STORAGE_KEY, "1360")
  mount(<SettingsPreferencesView />)
  expect(screen.getByText("1360px")).toBeTruthy()
  const wide = screen.getByRole("tab", { name: "Wide" })
  const group = wide.closest('[role="tablist"]') as HTMLElement
  expect(within(group).queryByRole("tab", { selected: true })).toBeNull()
  fireEvent.click(wide)
  expect(wide.getAttribute("aria-selected")).toBe("true")
  expect(screen.queryByText("1360px")).toBeNull()
})

it("selects Full for full reading width", () => {
  localStorage.setItem(STREAM_WIDTH_STORAGE_KEY, "full")
  mount(<SettingsPreferencesView />)
  expect(screen.getByRole("tab", { name: "Full", selected: true })).toBeTruthy()
})

it("saves a shell from the custom Select and shows Saved", async () => {
  const call = mount(<SettingsPreferencesView />)
  const shell = screen.getByRole("combobox", { name: "Default terminal shell" })
  expect(screen.getAllByText(en.sendShortcut)).toHaveLength(1)
  expect(screen.queryByText(en.settingsAppearanceSubtitle)).toBeNull()
  expect(document.querySelector("select")).toBeNull()
  fireEvent.click(shell)
  fireEvent.click(screen.getByRole("option", { name: "/bin/bash" }))
  expect(call).toHaveBeenCalledWith("settings.patch", {
    defaultShell: "/bin/bash",
  })
  expect(shell.getAttribute("data-value")).toBe("/bin/bash")
  expect(await screen.findByText("Saved")).toBeTruthy()
})

it("shares the popover surface across mention and slash menus", () => {
  const stores = createWorkbenchStores()
  stores.applyEnvelope({
    id: "evt",
    seq: 1,
    type: "agent_profile.added",
    workspaceId: "ws",
    createdAt: "2026-12-24T00:00:00Z",
    payload: {
      agentProfile: {
        id: "agent",
        workspaceId: "ws",
        name: "Claude",
        providerId: "claude-code",
        permissionPolicy: "ask",
        createdAt: "2026-12-24T00:00:00Z",
      },
    },
  } as DaemonEventEnvelope)
  mount(
    <ChatComposer
      memberAgentIds={["agent"]}
      threadId="thread"
      workspaceId="ws"
    />,
    stores,
  )
  const editor = screen.getByTestId("composer-input")
  fireEvent.change(editor, { target: { value: "@" } })
  const mention = screen.getByTestId("mention-menu").className
  fireEvent.change(editor, { target: { value: "/" } })
  const slash = screen.getByTestId("slash-menu")
  expect(slash.className).toBe(mention)
  expect([...slash.classList]).toEqual(
    expect.arrayContaining(["border-hairline", "shadow-popover"]),
  )
})

it.each([
  ["preferences", "form", SettingsPreferencesView],

  ["acp-agents", "form", SettingsAcpAgentsView],

  ["workspaces", "wide", SettingsWorkspacesView],
  ["plugins", "wide", SettingsPluginsView],
  ["daemon", "form", SettingsDaemonView],
] as const)(
  "renders %s in the shared scrolling %s layout",
  async (name, layout, View) => {
    await act(async () => {
      mount(<View />)
    })
    const root = screen.getByTestId(`settings-${name}-view`)
    const heading = within(root).getByRole("heading", { level: 1 })
    const page = heading.closest("section[data-layout]")
    expect(page?.getAttribute("data-layout")).toBe(layout)
    expect(page?.classList.contains("overflow-auto")).toBe(true)
    expect(heading.closest("header")).toBeTruthy()
  },
)

it("keeps credentials masked while adding a custom agent in a portal", async () => {
  const call = vi.fn(async (method: string): Promise<unknown> => {
    if (method === "acp.listAgentsConfig")
      return [
        {
          id: "codex",
          label: "Codex",
          nativeConfigPath: "/tmp/config.toml",
          env: {},
          enabled: true,
          available: true,
          hostToolsPolicy: "agent",
        },
      ]
    if (method === "acp.readNativeConfig")
      return { exists: true, content: "password=private-value" }
    return {}
  })
  mount(<SettingsAcpAgentsView />, createWorkbenchStores(), call)
  fireEvent.click(await screen.findByTestId("acp-agent-toggle-codex"))
  fireEvent.click(screen.getByTestId("acp-native-config-toggle"))
  const preview = await screen.findByTestId("acp-native-config-preview")
  expect(preview.textContent).toContain("password=")
  expect(document.body.innerHTML).not.toContain("private-value")
  fireEvent.keyDown(screen.getByRole("dialog"), { key: "Escape" })
  fireEvent.click(screen.getByTestId("add-custom-acp-agent-button"))
  const backdrop = screen.getByTestId("dialog-backdrop")
  expect(backdrop.parentElement).toBe(document.body)
  const dialog = within(backdrop).getByRole("dialog")
  expect(within(dialog).getAllByRole("textbox")).toHaveLength(4)
  fireEvent.keyDown(dialog, { key: "Escape" })
  expect(screen.queryByRole("dialog")).toBeNull()
  expect(document.body.innerHTML).not.toContain("private-value")
})

it("renders separate keyboard badges for chat shortcuts", () => {
  mount(<SettingsPreferencesView />)
  for (const key of ["⌘", "K", "Esc"])
    expect(screen.getByText(key).tagName).toBe("KBD")
})

it("persists send and notification choices from General", () => {
  mount(<SettingsPreferencesView />)
  fireEvent.click(screen.getByRole("tab", { name: "⌘ / Ctrl + Enter" }))
  fireEvent.click(
    screen.getByRole("switch", { name: "Enable desktop notifications" }),
  )
  fireEvent.click(
    screen.getByRole("switch", { name: "Show pending count on Dock icon" }),
  )
  expect(readPreferences()).toMatchObject({
    sendKey: "mod-enter",
    notificationsEnabled: false,
    dockBadgeEnabled: false,
  })
})

it("saves default access without requiring a project", async () => {
  await act(async () => {
    mount(<SettingsAcpAgentsView />)
  })
  fireEvent.click(screen.getByTestId("default-permission-policy"))
  fireEvent.click(screen.getByRole("option", { name: "Read-only" }))
  expect(readDefaultAccessLevel()).toBe("readonly")
  const advanced = screen.getByText(en.advancedDefaults)
  expect(advanced.closest("details")?.open).toBe(false)
  fireEvent.click(advanced)
  expect(screen.getByText(en.hostToolsPolicyDesc)).toBeTruthy()
  fireEvent.click(
    screen.getByRole("combobox", { name: "Default tool execution" }),
  )
  fireEvent.click(screen.getByRole("option", { name: "Host managed" }))
  expect(readDefaultHostToolsPolicy()).toBe("host")
  expect(screen.getByText("Saved")).toBeTruthy()
})

it("restarts the active daemon from System and reports manual recovery", async () => {
  const stores = createWorkbenchStores()
  stores.daemon.set(() => ({
    endpoint: { url: "https://remote.example" },
    state: "online",
    missedEvents: false,
  }))
  const call = mount(<SettingsDaemonView />, stores)
  fireEvent.click(screen.getByTestId("restart-daemon-button"))
  expect(call).toHaveBeenCalledWith("daemon.restart", {})
  expect(await screen.findByText(/restart heph-workd manually/)).toBeTruthy()
})

it.each(["readonly", "ask", "accept_edits"] as const)(
  "requires confirmation before raising %s to full access",
  async (level) => {
    writeDefaultAccessLevel(level)
    await act(async () => {
      mount(<SettingsAcpAgentsView />)
    })
    const chooseFull = () => {
      fireEvent.click(screen.getByTestId("default-permission-policy"))
      fireEvent.click(screen.getByRole("option", { name: "Full access" }))
    }
    chooseFull()
    expect(readDefaultAccessLevel()).toBe(level)
    fireEvent.click(within(screen.getByRole("dialog")).getByText("Cancel"))
    expect(readDefaultAccessLevel()).toBe(level)
    expect(screen.queryByRole("dialog")).toBeNull()
    chooseFull()
    fireEvent.click(screen.getByTestId("confirm-full-access"))
    expect(readDefaultAccessLevel()).toBe("full_access")
    expect(screen.queryByRole("dialog")).toBeNull()
  },
)

it("masks environment variables individually, resets edits and saves a key/value map", async () => {
  const call = vi.fn(
    async (method: string): Promise<unknown> =>
      method === "acp.listAgentsConfig"
        ? [
            {
              id: "codex",
              label: "Codex",
              enabled: true,
              available: true,
              hostToolsPolicy: "agent",
              env: { TOKEN: "private" },
            },
          ]
        : {},
  )
  mount(<SettingsAcpAgentsView />, createWorkbenchStores(), call)
  fireEvent.click(await screen.findByTestId("acp-agent-toggle-codex"))
  const button = (name: string) => screen.getByRole("button", { name })
  const value = screen.getByPlaceholderText<HTMLInputElement>("Value")
  expect(value.value).toBe("private")
  expect(value.type).toBe("password")
  fireEvent.click(button("Show value"))
  expect(value.type).toBe("text")
  fireEvent.click(button("Hide value"))
  expect(value.type).toBe("password")
  fireEvent.click(button("Remove"))
  expect(screen.queryByDisplayValue("TOKEN")).toBeNull()
  fireEvent.click(button("Reset"))
  expect(screen.getByDisplayValue("TOKEN")).toBeTruthy()
  fireEvent.click(button("Add variable"))
  fireEvent.change(screen.getAllByPlaceholderText("Key")[1], {
    target: { value: "OTHER" },
  })
  fireEvent.change(screen.getAllByPlaceholderText("Value")[1], {
    target: { value: "x=y" },
  })
  fireEvent.click(button("Save"))
  await waitFor(() =>
    expect(call).toHaveBeenCalledWith(
      "acp.updateAgentConfig",
      expect.objectContaining({
        id: "codex",
        env: { TOKEN: "private", OTHER: "x=y" },
      }),
    ),
  )
})

it("filters the default choices and toggles a CLI without opening its details", async () => {
  const call = vi.fn(
    async (method: string): Promise<unknown> =>
      method === "acp.listAgentsConfig"
        ? ["ready", "missing", "disabled"].map((id) => ({
            id,
            label: id,
            enabled: id !== "disabled",
            available: id !== "missing",
            hostToolsPolicy: "agent",
          }))
        : {},
  )
  mount(<SettingsAcpAgentsView />, createWorkbenchStores(), call)
  const toggle = await screen.findByTestId("acp-agent-toggle-disabled")
  fireEvent.click(screen.getByTestId("default-agent-select"))
  expect(
    screen
      .getAllByRole("option")
      .map((option) => option.getAttribute("data-value")),
  ).toEqual(["ready"])
  fireEvent.click(screen.getByRole("option"))
  fireEvent.click(
    within(screen.getByTestId("acp-agent-item-disabled")).getByRole("switch"),
  )
  await waitFor(() =>
    expect(call).toHaveBeenCalledWith("acp.updateAgentConfig", {
      id: "disabled",
      enabled: true,
    }),
  )
  expect(toggle.getAttribute("aria-expanded")).toBe("false")
})

it("copies an unavailable agent's manual install hint and labels its tool options", async () => {
  const writeText = vi.fn().mockResolvedValue(undefined)
  vi.stubGlobal("navigator", { clipboard: { writeText } })
  try {
    const installHint = "npm install -g pi-acp"
    const call = vi.fn(
      async (_method: string): Promise<unknown> => [
        {
          id: "pi",
          label: "Pi",
          enabled: true,
          available: false,
          canInstall: false,
          installHint,
          hostToolsPolicy: "agent",
        },
      ],
    )
    mount(<SettingsAcpAgentsView />, createWorkbenchStores(), call)
    const toggle = await screen.findByTestId("acp-agent-toggle-pi")
    expect(screen.queryByText(installHint)).toBeNull()
    fireEvent.click(toggle)
    expect(screen.getByText(installHint).tagName).toBe("CODE")
    fireEvent.click(screen.getByRole("button", { name: "Copy" }))
    expect(writeText).toHaveBeenCalledWith(installHint)
    expect(await screen.findByText("Copied")).toBeTruthy()
    const policy = within(
      screen.getByRole("tablist", { name: "Tool execution" }),
    )
    expect(
      policy.getByRole("tab", { name: "CLI native", selected: true }),
    ).toBeTruthy()
    expect(policy.getByRole("tab", { name: "CLI native" })).toBeTruthy()
    expect(policy.getByRole("tab", { name: "Host managed" })).toBeTruthy()
  } finally {
    vi.unstubAllGlobals()
  }
})

it("protects daemon guardrails until hydrated and enforces five hops", async () => {
  const initial = Promise.withResolvers<unknown>()
  const call = mount(
    <SettingsDaemonView />,
    undefined,
    vi.fn(async (method: string) =>
      method === "settings.get" ? initial.promise : {},
    ),
  )
  const save = screen.getByRole<HTMLButtonElement>("button", { name: en.save })
  expect(save.disabled).toBe(true)
  expect(
    screen.getByRole<HTMLButtonElement>("button", { name: en.resetDefault })
      .disabled,
  ).toBe(true)
  const settings = {
    idleTimeoutMinutes: 9,
    maxAutoHops: 4,
    gateTimeoutMinutes: 19,
  }
  await act(async () => initial.resolve(settings))
  const hops = screen.getByRole<HTMLInputElement>("spinbutton", {
    name: en.maxAutoHopsLabel,
  })
  expect(hops.max).toBe("5")
  expect(hops.value).toBe("4")
  fireEvent.change(hops, { target: { value: "6" } })
  expect(save.disabled).toBe(true)
  fireEvent.change(hops, { target: { value: "5" } })
  fireEvent.click(save)
  await waitFor(() =>
    expect(call).toHaveBeenCalledWith("settings.patch", {
      ...settings,
      maxAutoHops: 5,
    }),
  )
})

it("rechecks dirty state and serializes reviewed removals", async () => {
  const stores = createWorkbenchStores()
  stores.worktree.set(() =>
    ["a", "b", "c"].map((id) => ({
      id,
      workspaceId: "ws",
      repoPath: "/tmp/demo",
      path: `/tmp/${id}`,
      branch: id,
      status: "active" as const,
      createdAt: "2026-12-24T00:00:00Z",
    })),
  )
  const pending = new Map(
    ["a", "b"].map((id) => [id, Promise.withResolvers<unknown>()]),
  )
  let changed = false
  const call = vi.fn(
    async (method: string, params?: { worktreeId: string }) => {
      const id = params?.worktreeId ?? ""
      if (method === "worktree.status")
        return {
          worktreeId: id,
          activeTurns: 0,
          dirty: changed && id === "c",
          changedFiles: 1,
          isGit: true,
        }
      if (method === "worktree.inspectRemoval") {
        const dirty = changed && id === "c"
        return {
          canRemove: !dirty,
          blockers: dirty ? ["dirty"] : [],
          dirtyCount: dirty ? 1 : 0,
          untrackedCount: 0,
          unpushedCount: 0,
          threadIds: [],
          activeTurnIds: [],
          activeTaskIds: [],
          pendingGateIds: [],
          queuedDeliveryIds: [],
        }
      }
      if (method === "worktree.remove") return pending.get(id)?.promise
      return {}
    },
  )
  mount(<SettingsWorkspacesView />, stores, call)
  const remove = (id: string) =>
    screen.getByTestId<HTMLButtonElement>(`worktree-remove-${id}`)
  await waitFor(() => expect(remove("a").disabled).toBe(false))
  const confirm = () =>
    screen.getByRole<HTMLButtonElement>("button", { name: en.confirmRemove })
  fireEvent.click(remove("c"))
  await screen.findByTestId("worktree-confirm-c")
  changed = true
  fireEvent.click(confirm())
  await screen.findByText(/Removal blocked/)
  expect(confirm().disabled).toBe(true)
  expect(call).not.toHaveBeenCalledWith(
    "worktree.remove",
    expect.objectContaining({ worktreeId: "c" }),
  )
  fireEvent.click(screen.getByRole("button", { name: en.cancel }))
  for (const id of ["a", "b"]) {
    fireEvent.click(remove(id))
    await screen.findByTestId(`worktree-confirm-${id}`)
    fireEvent.click(confirm())
    await waitFor(() =>
      expect(call).toHaveBeenCalledWith("worktree.remove", {
        worktreeId: id,
        expectedThreadIds: [],
      }),
    )
    expect(confirm().disabled).toBe(true)
    await act(async () => pending.get(id)?.resolve({}))
    expect(screen.queryByTestId(`worktree-row-${id}`)).toBeNull()
  }
})

it("keeps guardrails locked after failed hydration and cancels cache clearing", async () => {
  const call = mount(
    <SettingsDaemonView />,
    undefined,
    vi.fn(async (method: string) => {
      if (method === "settings.get") throw new Error("settings unavailable")
      if (method === "storage.stats")
        return {
          dbBytes: 1,
          attachmentsBytes: 2,
          attachmentsCount: 1,
          avatarsBytes: 1,
          avatarsCount: 1,
        }
      return {}
    }),
  )
  expect(await screen.findByText(/settings unavailable/)).toBeTruthy()
  expect(
    screen.getByRole<HTMLButtonElement>("button", { name: en.save }).disabled,
  ).toBe(true)
  fireEvent.click(screen.getByRole("button", { name: en.clearAllAttachments }))
  fireEvent.click(
    within(screen.getByRole("dialog")).getByRole("button", { name: en.cancel }),
  )
  await act(async () => {})
  expect(call).not.toHaveBeenCalledWith("storage.clearAttachments", {
    all: true,
  })
})

it("distinguishes log failures from empty logs and retries the selected level", async () => {
  const retry = Promise.withResolvers<unknown>()
  let failed = false
  const call = mount(
    <SettingsDaemonView />,
    undefined,
    vi.fn(async (method: string, params?: { level: string }) => {
      if (method === "daemon.logs" && params?.level === "warn") {
        if (failed) return retry.promise
        failed = true
        throw new Error("logs offline")
      }
      if (method === "settings.get")
        return { idleTimeoutMinutes: 3, maxAutoHops: 5, gateTimeoutMinutes: 10 }
      return { entries: [] }
    }),
  )
  await screen.findByText("—")
  expect(screen.queryByRole("alert")).toBeNull()
  fireEvent.click(screen.getByRole("tab", { name: en.logFilterWarn }))
  const alert = await screen.findByRole("alert")
  expect(alert.textContent).toContain("logs offline")
  expect(screen.queryByText("—")).toBeNull()
  fireEvent.click(screen.getByRole("button", { name: en.retry }))
  expect(call).toHaveBeenLastCalledWith("daemon.logs", { level: "warn" })
  expect(screen.queryByRole("alert")).toBeNull()
  await act(async () =>
    retry.resolve({
      entries: [
        { seq: 1, timestamp: "10:00", level: "warn", message: "Back online" },
      ],
    }),
  )
  expect(screen.getByText("Back online")).toBeTruthy()
})

const scout: AgentProfile = {
  id: "scout",
  name: "Scout",
  providerId: "codex",
  permissionPolicy: "ask",
  createdAt: "2026-12-24T00:00:00Z",
}

function tryDismissWhilePending() {
  const dialog = screen.getByRole("dialog")
  for (const name of [en.close, en.cancel]) {
    const button = within(dialog).getByRole<HTMLButtonElement>("button", {
      name,
    })
    expect(button.disabled).toBe(true)
    fireEvent.click(button)
  }
  fireEvent.keyDown(dialog, { key: "Escape" })
  fireEvent.click(screen.getByTestId("dialog-backdrop"))
  expect(screen.getByRole("dialog")).toBe(dialog)
}

it("keeps entity creation open through pending RPCs and unlocks after a failure", async () => {
  const stores = createWorkbenchStores()
  stores.agent.set(() => [scout])
  stores.workspace.set(() => [
    {
      id: "ws",
      name: "Project",
      rootPath: "/repo",
      createdAt: scout.createdAt,
    },
  ])
  const pending = Promise.withResolvers<unknown>()
  const close = vi.fn()
  mount(
    <CreateEntityModal mode="channel" onClose={close} />,
    stores,
    vi.fn(async () => pending.promise),
  )
  fireEvent.change(screen.getByTestId("create-channel-name"), {
    target: { value: "team" },
  })
  fireEvent.click(screen.getByTestId("create-modal-submit"))
  tryDismissWhilePending()
  expect(close).not.toHaveBeenCalled()
  await act(async () => pending.reject(new Error("creation failed")))
  expect(screen.getByText("creation failed")).toBeTruthy()
  fireEvent.click(screen.getByRole("button", { name: en.cancel }))
  expect(close).toHaveBeenCalledOnce()
})

it("localizes entity creation validation in the active locale", async () => {
  mount(
    <CreateEntityModal mode="channel" onClose={vi.fn()} />,
    undefined,
    undefined,
    "zh-CN",
  )
  fireEvent.click(screen.getByTestId("create-modal-submit"))
  expect((await screen.findByRole("alert")).textContent).toContain("仓库路径")
})

it("keeps the editor open while saving and leaves inherited tools and concurrent changes alone", async () => {
  writeDefaultHostToolsPolicy("host")
  const stores = createWorkbenchStores()
  stores.agent.set(() => [scout])
  const pending = Promise.withResolvers<unknown>()
  const call = mount(
    <SettingsAgentsView />,
    stores,
    vi.fn(async (method: string) =>
      method === "agent.update" ? pending.promise : [],
    ),
  )
  fireEvent.click(screen.getByRole("button", { name: "Edit agent Scout" }))
  const name = screen.getByLabelText(en.agentName)
  const save = screen.getByRole<HTMLButtonElement>("button", { name: en.save })
  fireEvent.change(name, { target: { value: "Draft" } })
  fireEvent.change(name, { target: { value: "Scout" } })
  expect(save.disabled).toBe(true)
  act(() =>
    stores.agent.set(() => [{ ...scout, permissionPolicy: "readonly" }]),
  )
  fireEvent.change(name, { target: { value: "  Reviewer  " } })
  fireEvent.click(save)
  expect(call).toHaveBeenCalledWith("agent.update", {
    agentId: "scout",
    name: "Reviewer",
  })
  tryDismissWhilePending()
  await act(async () => pending.reject(new Error("save failed")))
  expect(screen.getByRole("alert").textContent).toContain("save failed")
  fireEvent.keyDown(document, { key: "Escape" })
  expect(screen.queryByRole("dialog")).toBeNull()
})

it("allows an explicit tool policy even when it matches the local creation default", async () => {
  writeDefaultHostToolsPolicy("host")
  const stores = createWorkbenchStores()
  stores.agent.set(() => [scout])
  const call = mount(
    <SettingsAgentsView />,
    stores,
    vi.fn(async (method: string) =>
      method === "agent.update" ? { ...scout, hostToolsPolicy: "host" } : [],
    ),
  )
  fireEvent.click(screen.getByRole("button", { name: "Edit agent Scout" }))
  const host = screen.getByRole("tab", { name: en.hostToolsHost })
  const inherit = screen.getByRole("tab", {
    name: en.hostToolsInherited,
    selected: true,
  })
  const save = screen.getByRole<HTMLButtonElement>("button", { name: en.save })
  fireEvent.click(host)
  fireEvent.click(inherit)
  expect(save.disabled).toBe(true)
  fireEvent.click(host)
  fireEvent.click(save)
  await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull())
  expect(call).toHaveBeenCalledWith("agent.update", {
    agentId: "scout",
    hostToolsPolicy: "host",
  })
})

it("clears saved engine defaults only if the provider change is kept", async () => {
  const stores = createWorkbenchStores()
  stores.agent.set(() => [
    { ...scout, defaultModel: "old", defaultConfigOptions: { effort: "high" } },
  ])
  const call = mount(
    <SettingsAgentsView />,
    stores,
    vi.fn(async (method: string) =>
      method === "agent.update" ? { ...scout, providerId: "pi" } : [],
    ),
  )
  fireEvent.click(screen.getByRole("button", { name: "Edit agent Scout" }))
  const save = screen.getByRole<HTMLButtonElement>("button", { name: en.save })
  function chooseProvider(name: string) {
    fireEvent.click(screen.getByRole("combobox", { name: en.agentPreset }))
    fireEvent.click(screen.getByRole("option", { name }))
  }
  chooseProvider("Pi")
  chooseProvider("Codex")
  expect(save.disabled).toBe(true)
  chooseProvider("Pi")
  fireEvent.click(save)
  await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull())
  expect(call).toHaveBeenCalledWith("agent.update", {
    agentId: "scout",
    providerId: "pi",
    defaultModel: null,
    defaultConfigOptions: {},
  })
})

it("creates, edits, archives and restores a global agent with native model and effort defaults", async () => {
  const agent = {
    id: "a",
    name: "Scout",
    providerId: "codex",
    permissionPolicy: "ask",
    hostToolsPolicy: "agent",
    createdAt: new Date().toISOString(),
    defaultModel: "reasoner",
    defaultConfigOptions: { reasoning_effort: "high" },
  }
  const call = vi.fn(async (method: string): Promise<unknown> => {
    if (method === "acp.probePresets") return [{ id: "codex", available: true }]
    if (method === "acp.describeOptions")
      return {
        available: true,
        models: { availableModels: [{ modelId: "reasoner" }] },
        configOptions: [
          { id: "reasoning_effort", options: [{ value: "high" }] },
        ],
      }
    if (method === "agent.archive")
      return { ...agent, archivedAt: agent.createdAt }
    return agent
  })
  mount(<SettingsAgentsView />, createWorkbenchStores(), call)
  expect(call).not.toHaveBeenCalled()
  fireEvent.click(screen.getByRole("button", { name: en.newAgent }))
  const input = screen.getByLabelText(en.agentName)
  fireEvent.change(input, { target: { value: agent.name } })
  expect(fireEvent.keyDown(input, { key: "Enter", keyCode: 229 })).toBe(false)
  fireEvent.click(await screen.findByTestId("cli-options-model-select"))
  fireEvent.click(screen.getByRole("option", { name: "reasoner" }))
  fireEvent.click(screen.getByTestId("cli-options-thought-select"))
  fireEvent.click(screen.getByRole("option", { name: "high" }))
  fireEvent.click(screen.getByRole("button", { name: en.create }))
  await screen.findByText("reasoner · high")
  expect(call).toHaveBeenCalledWith(
    "agent.create",
    expect.objectContaining({
      name: agent.name,
      defaultModel: agent.defaultModel,
      defaultConfigOptions: agent.defaultConfigOptions,
    }),
  )
  expect(call).not.toHaveBeenCalledWith(
    "agent.create",
    expect.objectContaining({ workspaceId: expect.anything() }),
  )
  fireEvent.click(screen.getByRole("button", { name: "Edit agent Scout" }))
  fireEvent.change(screen.getByLabelText(en.agentDescription), {
    target: { value: "Code review" },
  })
  fireEvent.click(screen.getByRole("button", { name: en.save }))
  await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull())
  expect(call).toHaveBeenCalledWith("agent.update", {
    agentId: "a",
    description: "Code review",
  })
  fireEvent.click(screen.getByRole("button", { name: "Archive Scout" }))
  fireEvent.click(screen.getByRole("button", { name: en.archiveAgent }))
  tryDismissWhilePending()
  await screen.findByText(en.noAgents)
  expect(call).toHaveBeenCalledWith("agent.archive", { agentId: "a" })
  fireEvent.click(screen.getByRole("switch", { name: en.showArchived }))
  fireEvent.click(screen.getByRole("button", { name: "Unarchive Scout" }))
  fireEvent.click(screen.getByRole("button", { name: en.unarchiveAgent }))
  await screen.findByRole("button", { name: "Archive Scout" })
  expect(call).toHaveBeenCalledWith("agent.unarchive", { agentId: "a" })
})

it("acknowledges a mounted close dialog, cancels on Escape and defaults to minimizing", async () => {
  const stores = createWorkbenchStores()
  let request!: (id: string | null) => void
  const acknowledgeClose = vi.fn(async () => {
    expect(
      screen.getByRole("dialog", { name: en.desktopClose.title }),
    ).toBeTruthy()
  })
  const resolveClose = vi.fn(async () => {})
  vi.stubGlobal("__HEPH_DESKTOP__", {
    onCloseRequested: (callback: typeof request) => {
      request = callback
      return () => {}
    },
    acknowledgeClose,
    resolveClose,
  })
  mount(<DesktopCloseDialog />, stores)
  act(() => request("1"))
  expect(acknowledgeClose).toHaveBeenCalledWith("1")
  expect(screen.queryByText(en.desktopClose.active)).toBeNull()
  act(() =>
    stores.turn.set(() => [
      {
        id: "turn",
        threadId: "thread",
        memberSessionId: "session",
        agentProfileId: "agent",
        triggerMessageId: "message",
        triggerSequence: 1,
        status: "running",
        handedOff: false,
        createdAt: "2026-01-01T00:00:00Z",
      },
    ]),
  )
  expect(screen.getByText(en.desktopClose.active)).toBeTruthy()
  fireEvent.click(screen.getByLabelText(en.desktopClose.remember))
  fireEvent.keyDown(document, { key: "Escape" })
  expect(resolveClose).toHaveBeenCalledWith("1", "cancel", false)
  await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull())
  act(() => request("2"))
  fireEvent.keyDown(screen.getByRole("dialog"), { key: "Enter" })
  expect(resolveClose).toHaveBeenCalledWith("2", "minimize", false)
  await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull())
  act(() => request("3"))
  fireEvent.click(screen.getByLabelText(en.desktopClose.remember))
  fireEvent.click(screen.getByText(en.desktopClose.quit))
  expect(resolveClose).toHaveBeenCalledWith("3", "quit", true)
  await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull())
  act(() => request("4"))
  act(() => request(null))
  expect(screen.queryByRole("dialog")).toBeNull()
  expect(resolveClose).toHaveBeenCalledTimes(3)
})

it("shows the close preference only on desktop and refreshes it after restore", async () => {
  const name = en.desktopClose.preference
  mount(<SettingsPreferencesView />)
  expect(screen.queryByText(name)).toBeNull()
  cleanup()
  let behavior = "ask"
  const setCloseBehavior = vi.fn(async (value: string) => {
    behavior = value
  })
  vi.stubGlobal("__HEPH_DESKTOP__", {
    getCloseBehavior: async () => behavior,
    setCloseBehavior,
  })
  mount(<SettingsPreferencesView />)
  const field = await screen.findByRole("combobox", { name })
  expect(field.getAttribute("data-value")).toBe("ask")
  fireEvent.click(field)
  fireEvent.click(screen.getByRole("option", { name: en.desktopClose.quit }))
  expect(setCloseBehavior).toHaveBeenCalledWith("quit")
  await waitFor(() => expect(field.getAttribute("data-value")).toBe("quit"))
  behavior = "minimize"
  fireEvent.focus(window)
  await waitFor(() => expect(field.getAttribute("data-value")).toBe("minimize"))
})
