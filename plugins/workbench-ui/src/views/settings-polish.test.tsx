/** @vitest-environment jsdom */

import type { AgentProfile, DaemonEventEnvelope } from "@heph/protocol"
import { createToastController, Toaster } from "@heph/ui"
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

it("applies preset shells immediately without a success toast", async () => {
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
  await waitFor(() =>
    expect(shell.getAttribute("data-value")).toBe("/bin/bash"),
  )
  expect(screen.queryByText(en.saved)).toBeNull()
})

it("preserves the shell draft on error and only updates local state after a successful retry", async () => {
  const call = vi.fn(async (method: string): Promise<unknown> => {
    if (method === "settings.patch") throw new Error("Shell unavailable")
    return {}
  })
  mount(<SettingsPreferencesView />, createWorkbenchStores(), call)
  fireEvent.click(
    screen.getByRole("combobox", { name: en.terminalDefaultShell }),
  )
  fireEvent.click(screen.getByRole("option", { name: en.shellCustom }))
  const path = screen.getByRole("textbox", { name: en.shellCustom })
  expect(screen.queryByRole("button", { name: en.save })).toBeNull()
  fireEvent.change(path, { target: { value: "/bin/fish" } })
  fireEvent.keyDown(path, { key: "Enter", isComposing: true })
  fireEvent.keyDown(path, { key: "Enter", keyCode: 229 })
  expect(call).not.toHaveBeenCalledWith("settings.patch", expect.anything())
  fireEvent.keyDown(path, { key: "Enter" })
  expect((await screen.findByRole("alert")).textContent).toContain(
    "Shell unavailable",
  )
  expect(screen.getByDisplayValue("/bin/fish")).toBe(path)
  expect(readPreferences().terminalShell).toBe("")
  call.mockResolvedValueOnce({})
  fireEvent.click(screen.getByRole("button", { name: en.save }))
  await waitFor(() => expect(readPreferences().terminalShell).toBe("/bin/fish"))
  expect(screen.queryByRole("alert")).toBeNull()
  expect(screen.queryByRole("button", { name: en.save })).toBeNull()
  fireEvent.change(path, { target: { value: "/usr/bin/fish" } })
  fireEvent.click(screen.getByRole("button", { name: en.cancel }))
  expect(screen.getByDisplayValue("/bin/fish")).toBe(path)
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

  ["workspaces", "form", SettingsWorkspacesView],
  ["plugins", "split", SettingsPluginsView],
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
  fireEvent.click(screen.getByText(en.launchAndEnv))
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
  const shortcuts = screen.getByText(en.shortcuts)
  expect(shortcuts.closest("details")?.open).toBe(false)
  fireEvent.click(shortcuts)
  expect(shortcuts.closest("details")?.open).toBe(true)
  for (const key of ["⌘", "K", "Esc"])
    expect(screen.getByText(key).tagName).toBe("KBD")
})

it("persists send and notification choices without success toasts", () => {
  vi.stubGlobal("__HEPH_DESKTOP__", { setBadgeCount: vi.fn() })
  mount(<SettingsPreferencesView />)
  fireEvent.click(screen.getByRole("tab", { name: "⌘ / Ctrl + Enter" }))
  fireEvent.click(
    screen.getByRole("switch", { name: "Enable desktop notifications" }),
  )
  fireEvent.click(
    screen.getByRole("switch", { name: "Show pending count on Dock icon" }),
  )
  expect(screen.queryByText(en.saved)).toBeNull()
  expect(readPreferences()).toMatchObject({
    sendKey: "mod-enter",
    notificationsEnabled: false,
    dockBadgeEnabled: false,
  })
})

it("saves default access without requiring a project", async () => {
  mount(<SettingsAgentsView />)
  fireEvent.click(screen.getByText(en.roleDefaults))
  fireEvent.click(screen.getByTestId("default-permission-policy"))
  fireEvent.click(screen.getByRole("option", { name: "Read-only" }))
  expect(readDefaultAccessLevel()).toBe("readonly")
  expect(screen.getByText(en.hostToolsPolicyDesc)).toBeTruthy()
  fireEvent.click(
    screen.getByRole("combobox", { name: en.defaultHostToolsPolicy }),
  )
  fireEvent.click(screen.getByRole("option", { name: "Host managed" }))
  expect(readDefaultHostToolsPolicy()).toBe("host")
  expect(screen.queryByText("Saved")).toBeNull()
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
    mount(<SettingsAgentsView />)
    fireEvent.click(screen.getByText(en.roleDefaults))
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
  fireEvent.click(screen.getByText(en.launchAndEnv))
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
  fireEvent.click(button("Cancel"))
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
    expect(await screen.findByRole("button", { name: "Copied" })).toBeTruthy()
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
  expect(screen.queryByRole("button", { name: en.save })).toBeNull()
  expect(screen.queryByRole("button", { name: en.resetDefault })).toBeNull()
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
  expect(screen.queryByRole("button", { name: en.save })).toBeNull()
  fireEvent.change(hops, { target: { value: "3" } })
  fireEvent.click(screen.getByRole("button", { name: en.resetDefault }))
  expect(hops.value).toBe("5")
  expect(call).not.toHaveBeenCalledWith("settings.patch", expect.anything())
  fireEvent.click(screen.getByRole("button", { name: en.cancel }))
  expect(hops.value).toBe("4")
  fireEvent.change(hops, { target: { value: "6" } })
  const save = screen.getByRole<HTMLButtonElement>("button", { name: en.save })
  expect(save.disabled).toBe(true)
  fireEvent.change(hops, { target: { value: "5" } })
  fireEvent.click(save)
  await waitFor(() =>
    expect(call).toHaveBeenCalledWith("settings.patch", {
      ...settings,
      maxAutoHops: 5,
    }),
  )
  await waitFor(() =>
    expect(screen.queryByRole("button", { name: en.save })).toBeNull(),
  )
  expect(hops.value).toBe("5")
})

it("rechecks dirty state and serializes reviewed removals", async () => {
  const stores = createWorkbenchStores()
  stores.workspace.set(() => [
    {
      kind: "project",
      id: "ws",
      name: "demo",
      rootPath: "/tmp/demo",
      createdAt: "2026-12-24T00:00:00Z",
    },
  ])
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
      if (method === "worktree.inspect") return { isGit: true }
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
  fireEvent.click(screen.getByTestId("workspace-toggle-ws"))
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

it("retains the guardrails draft on a failed write and cancels to saved values", async () => {
  mount(
    <SettingsDaemonView />,
    undefined,
    vi.fn(async (method: string) => {
      if (method === "settings.patch") throw new Error("settings write failed")
      if (method === "settings.get")
        return { idleTimeoutMinutes: 9, maxAutoHops: 4, gateTimeoutMinutes: 10 }
      return {}
    }),
  )
  const idle = screen.getByRole<HTMLInputElement>("spinbutton", {
    name: en.idleReapMinutes,
  })
  await waitFor(() => expect(idle.value).toBe("9"))
  fireEvent.change(idle, { target: { value: "8" } })
  fireEvent.click(screen.getByRole("button", { name: en.save }))
  expect((await screen.findByRole("alert")).textContent).toContain(
    "settings write failed",
  )
  expect(idle.value).toBe("8")
  fireEvent.click(screen.getByRole("button", { name: en.cancel }))
  expect(idle.value).toBe("9")
  expect(screen.queryByRole("alert")).toBeNull()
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
  expect(screen.queryByRole("button", { name: en.save })).toBeNull()
  expect(
    screen.getByRole<HTMLInputElement>("spinbutton", {
      name: en.maxAutoHopsLabel,
    }).disabled,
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
  expect(call).not.toHaveBeenCalledWith("daemon.logs", expect.anything())
  fireEvent.click(screen.getByRole("button", { name: en.daemonLogs }))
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
  kind: "role",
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
      kind: "project",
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
  fireEvent.click(screen.getByRole("button", { name: "Edit Bot Scout" }))
  const name = screen.getByLabelText(en.agentName)
  fireEvent.change(name, { target: { value: "Draft" } })
  fireEvent.change(name, { target: { value: "Scout" } })
  expect(screen.queryByRole("button", { name: en.save })).toBeNull()
  act(() =>
    stores.agent.set(() => [{ ...scout, permissionPolicy: "readonly" }]),
  )
  fireEvent.change(name, { target: { value: "  Reviewer  " } })
  fireEvent.click(screen.getByRole("button", { name: en.save }))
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
  fireEvent.click(screen.getByRole("button", { name: "Edit Bot Scout" }))
  const host = screen.getByRole("tab", { name: en.hostToolsHost })
  const inherit = screen.getByRole("tab", {
    name: en.hostToolsInherited,
    selected: true,
  })
  fireEvent.click(host)
  fireEvent.click(inherit)
  expect(screen.queryByRole("button", { name: en.save })).toBeNull()
  fireEvent.click(host)
  fireEvent.click(screen.getByRole("button", { name: en.save }))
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
  fireEvent.click(screen.getByRole("button", { name: "Edit Bot Scout" }))
  function chooseProvider(name: string) {
    fireEvent.click(
      screen.getByRole("combobox", {
        name: `${en.botBrain} · ${en.agentPreset}`,
      }),
    )
    fireEvent.click(screen.getByRole("option", { name }))
  }
  chooseProvider("Pi")
  chooseProvider("Codex")
  expect(screen.queryByRole("button", { name: en.save })).toBeNull()
  chooseProvider("Pi")
  fireEvent.click(screen.getByRole("button", { name: en.save }))
  await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull())
  expect(call).toHaveBeenCalledWith("agent.update", {
    agentId: "scout",
    providerId: "pi",
    defaultModel: null,
    defaultConfigOptions: {},
  })
})

it("creates, edits, archives, restores and deletes a global agent with native model and effort defaults", async () => {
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
  await screen.findByText(/Codex · reasoner ·/)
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
  fireEvent.click(screen.getByRole("button", { name: "Edit Bot Scout" }))
  fireEvent.change(screen.getByLabelText(en.agentDescription), {
    target: { value: "Code review" },
  })
  fireEvent.click(screen.getByRole("button", { name: en.save }))
  await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull())
  expect(call).toHaveBeenCalledWith("agent.update", {
    agentId: "a",
    description: "Code review",
  })
  function confirmAction(name: string) {
    fireEvent.click(
      screen.getByRole("button", { name: `${en.moreActions} Scout` }),
    )
    fireEvent.click(screen.getByRole("menuitem", { name }))
    fireEvent.click(screen.getByRole("button", { name }))
  }
  confirmAction(en.archiveAgent)
  tryDismissWhilePending()
  await screen.findByText(en.noAgents)
  expect(call).toHaveBeenCalledWith("agent.archive", { agentId: "a" })
  fireEvent.click(screen.getByRole("switch", { name: en.showArchived }))
  confirmAction(en.unarchiveAgent)
  await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull())
  expect(screen.queryByText(en.archivedProfile)).toBeNull()
  expect(call).toHaveBeenCalledWith("agent.unarchive", { agentId: "a" })
  confirmAction(en.deleteAgent)
  await screen.findByText(en.noAgents)
  expect(call).toHaveBeenCalledWith("agent.remove", { agentId: "a" })
})

it("limits default projects, tracks reverted toggles and saves only changed Bot settings", async () => {
  const stores = createWorkbenchStores()
  stores.workspace.set(() =>
    ["Lab", "Private"].map((id) => ({
      kind: "project" as const,
      id,
      name: id,
      rootPath: `/${id}`,
      createdAt: scout.createdAt,
    })),
  )
  stores.agent.set(() => [
    {
      ...scout,
      botConfig: {
        codeWork: "self",
        projectAccess: "all",
        memoryEnabled: false,
        defaultWorkspaceId: "Private",
      },
    },
  ])
  const call = mount(
    <SettingsAgentsView />,
    stores,
    vi.fn(async (method: string) => (method === "agent.update" ? scout : [])),
  )
  fireEvent.click(screen.getByRole("button", { name: "Edit Bot Scout" }))
  const memory = screen.getByTestId("bot-memory-toggle")
  const checks = screen.getByTestId("bot-checkins-toggle")
  for (const toggle of [memory, checks]) {
    expect(toggle.getAttribute("aria-checked")).toBe("false")
    fireEvent.click(toggle)
    fireEvent.click(toggle)
    expect(screen.queryByRole("button", { name: en.save })).toBeNull()
  }
  const access = within(screen.getByTestId("bot-project-access"))
  fireEvent.click(access.getByText(en.botNoProjects))
  expect(screen.queryByTestId("bot-default-project-select")).toBeNull()
  fireEvent.click(access.getByText(en.botSelectedProjects))
  fireEvent.click(
    within(screen.getByTestId("bot-allowed-projects")).getByText("Lab"),
  )
  const select = screen.getByTestId("bot-default-project-select")
  expect(select.getAttribute("data-value")).toBe("")
  fireEvent.click(select)
  expect(screen.queryByRole("option", { name: "Private" })).toBeNull()
  fireEvent.click(screen.getByRole("option", { name: "Lab" }))
  fireEvent.click(memory)
  fireEvent.click(checks)
  fireEvent.click(screen.getByRole("combobox", { name: en.botCheckInInterval }))
  fireEvent.click(screen.getByRole("option", { name: "30m" }))
  fireEvent.click(screen.getByRole("switch", { name: en.botQuietHours }))
  const start = screen.getByLabelText(en.botQuietStart)
  fireEvent.change(start, { target: { value: "23:30" } })
  expect(fireEvent.keyDown(start, { key: "Enter", keyCode: 229 })).toBe(false)
  fireEvent.click(screen.getByRole("button", { name: en.save }))
  await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull())
  expect(call).toHaveBeenCalledWith("agent.update", {
    agentId: scout.id,
    botConfig: {
      codeWork: "self",
      projectAccess: "selected",
      allowedWorkspaceIds: ["Lab"],
      defaultWorkspaceId: "Lab",
      memoryEnabled: true,
      checkIns: {
        enabled: true,
        intervalMinutes: 30,
        quietHours: { start: "23:30", end: "08:00" },
      },
    },
  })
})

it("refreshes project skills, preserves unknown names and ignores reordered selections", async () => {
  const stores = createWorkbenchStores()
  const project = {
    id: "lab",
    name: "Laboratory",
    rootPath: "/lab",
    createdAt: scout.createdAt,
  }
  stores.workspace.set(() => [
    { ...project, kind: "project" },
    { ...project, kind: "bot_home", id: "home", name: "Home" },
  ])
  stores.agent.set(() => [
    {
      ...scout,
      botConfig: {
        codeWork: "self",
        projectAccess: "all",
        memoryEnabled: false,
        skillNames: ["old", "other"],
      },
    },
  ])
  const call = mount(
    <SettingsAgentsView />,
    stores,
    vi.fn(async (method: string, params?: { workspaceId?: string }) => {
      if (method === "skills.list" && params?.workspaceId === "lab")
        return [{ name: "review", description: "Review code" }]
      return method === "agent.update" ? scout : []
    }),
  )
  fireEvent.click(screen.getByRole("button", { name: "Edit Bot Scout" }))
  const picker = within(screen.getByTestId("bot-skills-picker"))
  const old = picker.getByRole("button", { name: "old", pressed: true })
  fireEvent.click(old)
  fireEvent.click(old)
  expect(screen.queryByRole("button", { name: en.save })).toBeNull()
  expect(call).toHaveBeenCalledWith("skills.list", { workspaceId: undefined })
  const select = screen.getByTestId("bot-default-project-select")
  fireEvent.click(select)
  expect(screen.queryByRole("option", { name: "Home" })).toBeNull()
  fireEvent.click(screen.getByRole("option", { name: "Laboratory" }))
  fireEvent.click(await picker.findByTitle("Review code"))
  picker.getByRole("button", { name: "review", pressed: true })
  fireEvent.click(screen.getByRole("button", { name: en.save }))
  await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull())
  expect(call).toHaveBeenCalledWith("agent.update", {
    agentId: scout.id,
    botConfig: {
      codeWork: "self",
      projectAccess: "all",
      memoryEnabled: false,
      defaultWorkspaceId: "lab",
      skillNames: ["other", "old", "review"],
    },
  })
})

it("allows clearing project and saved skills without the skills plugin", async () => {
  const stores = createWorkbenchStores()
  stores.workspace.set(() => [
    {
      kind: "project",
      id: "lab",
      name: "Lab",
      rootPath: "/lab",
      createdAt: scout.createdAt,
    },
  ])
  stores.agent.set(() => [
    {
      ...scout,
      botConfig: {
        codeWork: "self",
        projectAccess: "all",
        memoryEnabled: false,
        defaultWorkspaceId: "lab",
        skillNames: ["missing"],
      },
    },
  ])
  const call = mount(
    <SettingsAgentsView />,
    stores,
    vi.fn(async (method: string) => {
      if (method === "skills.list") throw new Error("plugin disabled")
      return method === "agent.update" ? scout : []
    }),
  )
  fireEvent.click(screen.getByRole("button", { name: "Edit Bot Scout" }))
  const select = screen.getByTestId("bot-default-project-select")
  expect(select.getAttribute("data-value")).toBe("lab")
  fireEvent.click(select)
  fireEvent.click(screen.getByRole("option", { name: en.noDefaultProject }))
  fireEvent.click(
    screen.getByRole("button", { name: "missing", pressed: true }),
  )
  fireEvent.click(screen.getByRole("button", { name: en.save }))
  await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull())
  expect(call).toHaveBeenCalledWith("agent.update", {
    agentId: scout.id,
    botConfig: { codeWork: "self", projectAccess: "all", memoryEnabled: false },
  })
})

it("limits pre-attached skills to 32 while allowing replacement", async () => {
  const stores = createWorkbenchStores()
  const skillNames = Array.from({ length: 32 }, (_, i) => `skill-${i}`)
  stores.agent.set(() => [
    {
      ...scout,
      botConfig: {
        codeWork: "self",
        projectAccess: "all",
        memoryEnabled: false,
        skillNames,
      },
    },
  ])
  mount(
    <SettingsAgentsView />,
    stores,
    vi.fn(async (method: string) =>
      method === "skills.list" ? [{ name: "replacement" }] : [],
    ),
  )
  fireEvent.click(screen.getByRole("button", { name: "Edit Bot Scout" }))
  const picker = within(screen.getByTestId("bot-skills-picker"))
  const replacement = await picker.findByText("replacement")
  expect(replacement.hasAttribute("disabled")).toBe(true)
  fireEvent.click(picker.getByText("skill-0"))
  fireEvent.click(replacement)
  expect(replacement.getAttribute("aria-pressed")).toBe("true")
  expect(picker.getByText("skill-0").hasAttribute("disabled")).toBe(true)
})

it("saves worker defaults separately from the Bot's own CLI options", async () => {
  const stores = createWorkbenchStores()
  stores.agent.set(() => [{ ...scout, defaultModel: "brain-model" }])
  const call = mount(
    <SettingsAgentsView />,
    stores,
    vi.fn(async (method: string) => {
      if (method === "acp.describeOptions")
        return {
          available: true,
          models: { availableModels: [{ modelId: "worker-model" }] },
          configOptions: [{ id: "effort", options: [{ value: "high" }] }],
        }
      if (method === "agent.update") return scout
      return []
    }),
  )
  fireEvent.click(screen.getByRole("button", { name: "Edit Bot Scout" }))
  fireEvent.click(screen.getByRole("tab", { name: en.delegateToWorker }))
  const select = (control: HTMLElement, name: string) => {
    fireEvent.click(control)
    fireEvent.click(screen.getByRole("option", { name }))
  }
  select(screen.getByTestId("bot-worker-engine-select"), "Pi")
  select(await screen.findByTestId("worker-model-select"), "worker-model")
  select(screen.getByTestId("worker-thought-select"), "high")
  select(
    screen.getByRole("combobox", { name: en.workPermission }),
    en.accessReadonly,
  )
  fireEvent.click(screen.getByRole("tab", { name: en.workDirectly }))
  expect(screen.queryByRole("button", { name: en.save })).toBeNull()
  fireEvent.click(screen.getByRole("tab", { name: en.delegateToWorker }))
  fireEvent.click(screen.getByRole("button", { name: en.save }))
  await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull())
  expect(call).toHaveBeenCalledWith("agent.update", {
    agentId: scout.id,
    botConfig: {
      codeWork: "workers",
      projectAccess: "all",
      memoryEnabled: false,
      worker: {
        providerId: "pi",
        model: "worker-model",
        configOptions: { effort: "high" },
        permissionPolicy: "readonly",
      },
    },
  })
})

it("groups project profiles under their workspace and omits empty projects", () => {
  const stores = createWorkbenchStores()
  stores.workspace.set(() =>
    ["Alpha", "Empty"].map((name) => ({
      kind: "project" as const,
      id: name,
      name,
      rootPath: `/tmp/${name}`,
      createdAt: scout.createdAt,
    })),
  )
  stores.agent.set(() => [
    scout,
    { ...scout, id: "local", name: "Reviewer", workspaceId: "Alpha" },
  ])
  mount(<SettingsAgentsView />, stores)
  expect(
    screen
      .getAllByRole("heading", { level: 2 })
      .map((node) => node.textContent),
  ).toEqual([en.globalProfiles, "Alpha"])
  expect(screen.getByText("Scout")).toBeTruthy()
  expect(screen.getByText("Reviewer")).toBeTruthy()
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

it("excludes canonical and clamped engines from the role library", () => {
  const stores = createWorkbenchStores()
  stores.agent.set(() => [
    {
      ...scout,
      id: "engine:codex",
      kind: "engine",
      workspaceId: null,
      name: "Codex",
    },
    {
      ...scout,
      id: "engine-w-codex.ask",
      kind: "engine",
      workspaceId: "w",
      name: "Codex",
    },
  ])
  stores.workspace.set(() => [
    {
      kind: "project",
      id: "w",
      name: "Project",
      rootPath: "/repo",
      createdAt: scout.createdAt,
    },
  ])
  mount(<SettingsAgentsView />, stores)
  expect(screen.getByRole("heading", { name: "Bots" })).toBeTruthy()
  expect(screen.getByText(en.noAgents)).toBeTruthy()
  expect(screen.queryByText("Codex")).toBeNull()
  expect(screen.queryByText("Project")).toBeNull()
  act(() => stores.agent.set((agents) => [...agents, scout]))
  expect(screen.getByText("Scout")).toBeTruthy()
  expect(screen.queryByText(en.noAgents)).toBeNull()
})

it("saves model, effort and permissions to the selected CLI without changing launch or role defaults", async () => {
  const call = vi.fn(async (method: string): Promise<unknown> => {
    if (method === "acp.listAgentsConfig")
      return [
        {
          id: "codex",
          label: "Codex",
          enabled: true,
          available: true,
          env: { TOKEN: "private" },
          hostToolsPolicy: "agent",
          permissionPolicy: "ask",
          defaultModel: "old",
          defaultConfigOptions: { effort: "low", retained: "yes" },
        },
      ]
    if (method === "acp.describeOptions")
      return {
        available: true,
        models: { availableModels: [{ modelId: "new" }] },
        configOptions: [{ id: "effort", options: [{ value: "high" }] }],
      }
    return {}
  })
  mount(<SettingsAcpAgentsView />, createWorkbenchStores(), call)
  fireEvent.click(await screen.findByTestId("acp-agent-toggle-codex"))
  expect(screen.getByRole("heading", { name: "CLI Engines" })).toBeTruthy()
  expect(screen.getByText(en.launchAndEnv).closest("details")?.open).toBe(false)
  await screen.findByTestId("codex-thought-select")
  for (const [id, name] of [
    ["codex-model-select", "new"],
    ["codex-thought-select", "high"],
    ["codex-permission-policy", "Read-only"],
  ]) {
    fireEvent.click(screen.getByTestId(id))
    fireEvent.click(screen.getByRole("option", { name }))
  }
  fireEvent.click(screen.getByRole("tab", { name: en.hostToolsHost }))
  fireEvent.click(screen.getByRole("button", { name: en.save }))
  await waitFor(() =>
    expect(call).toHaveBeenCalledWith("acp.updateAgentConfig", {
      id: "codex",
      defaultModel: "new",
      defaultConfigOptions: { effort: "high", retained: "yes" },
      permissionPolicy: "readonly",
      hostToolsPolicy: "host",
    }),
  )
  expect(readDefaultAccessLevel()).toBe("ask")
  expect(readDefaultHostToolsPolicy()).toBe("agent")
})

it("shows a deferred upgrade and enables offline recovery only for the desktop endpoint", async () => {
  const stores = createWorkbenchStores()
  const daemonUpdatePending = vi.fn(async () => true)
  vi.stubGlobal("__HEPH_DESKTOP__", {
    daemonUpdatePending,
    restartDaemon: vi.fn(),
  })
  stores.daemon.set(() => ({
    endpoint: { url: window.location.origin },
    state: "offline",
    missedEvents: false,
  }))
  mount(<SettingsDaemonView />, stores)
  expect(await screen.findByText(en.daemonUpdatePending)).toBeTruthy()
  const button = screen.getByTestId(
    "restart-daemon-button",
  ) as HTMLButtonElement
  expect(button.disabled).toBe(false)
  act(() =>
    stores.daemon.set(() => ({
      endpoint: { url: "https://remote.example" },
      state: "offline",
      missedEvents: false,
    })),
  )
  expect(screen.queryByText(en.daemonUpdatePending)).toBeNull()
  expect(button.disabled).toBe(true)
  expect(daemonUpdatePending).toHaveBeenCalledOnce()
})

it("edits argv by position without splitting paths or submitting IME input", async () => {
  const call = vi.fn(
    async (method: string): Promise<unknown> =>
      method === "acp.listAgentsConfig"
        ? [
            {
              id: "custom-test",
              label: "Test",
              isCustom: true,
              command: "test",
              enabled: true,
              available: false,
              overrideArgs: ["--remove", "/some path/file"],
            },
          ]
        : {},
  )
  mount(<SettingsAcpAgentsView />, createWorkbenchStores(), call)
  fireEvent.click(await screen.findByTestId("acp-agent-toggle-custom-test"))
  fireEvent.click(screen.getByText(en.launchAndEnv))
  expect(screen.getByDisplayValue("/some path/file")).toBeTruthy()
  fireEvent.click(screen.getByRole("button", { name: "Remove argument 1" }))
  fireEvent.click(screen.getByRole("button", { name: "Add argument" }))
  const input = screen.getByRole("textbox", { name: "Arguments 2" })
  expect(document.activeElement).toBe(input)
  fireEvent.change(input, { target: { value: "  参数 with spaces  " } })
  fireEvent.keyDown(input, { key: "Enter", isComposing: true })
  fireEvent.keyDown(input, { key: "Enter", keyCode: 229 })
  fireEvent.keyDown(input, { key: "Process" })
  expect(call).not.toHaveBeenCalledWith(
    "acp.updateAgentConfig",
    expect.anything(),
  )
  fireEvent.click(screen.getByRole("button", { name: "Save" }))
  await waitFor(() =>
    expect(call).toHaveBeenCalledWith("acp.updateAgentConfig", {
      id: "custom-test",
      args: ["/some path/file", "  参数 with spaces  "],
    }),
  )
})
