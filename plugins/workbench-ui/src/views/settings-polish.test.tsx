/** @vitest-environment jsdom */

import type { DaemonEventEnvelope } from "@heph/protocol"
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
import { en } from "../i18n/en.js"
import {
  readDefaultAccessLevel,
  readDefaultHostToolsPolicy,
  writeDefaultAccessLevel,
} from "../lib/permissions.js"
import { readPreferences } from "../lib/preferences.js"
import { createToastController, Toaster } from "../primitives/Toaster.js"
import type { DaemonRpcClient } from "../rpc-client.js"
import { createWorkbenchStores } from "../stores.js"
import { SettingsAcpAgentsView } from "./SettingsAcpAgentsView.js"

import { SettingsDaemonView } from "./SettingsDaemonView.js"

import { SettingsPluginsView } from "./SettingsPluginsView.js"
import { SettingsPreferencesView } from "./SettingsPreferencesView.js"

import { SettingsWorkspacesView } from "./SettingsWorkspacesView.js"

afterEach(() => {
  cleanup()
  localStorage.clear()
})

function mount(
  view: ReactNode,
  stores = createWorkbenchStores(),
  call = vi.fn(async (_method: string): Promise<unknown> => ({})),
) {
  const toast = createToastController()
  render(
    <AppProvider
      client={{ call } as unknown as DaemonRpcClient}
      stores={stores}
      toast={toast}
      initialLocale="en"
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
          hostToolsPolicy: "auto",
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
  expect(readPreferences()).toMatchObject({
    sendKey: "mod-enter",
    notificationsEnabled: true,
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
              hostToolsPolicy: "auto",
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
            hostToolsPolicy: "auto",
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
          hostToolsPolicy: "auto",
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
      policy.getByRole("tab", { name: "Follow default", selected: true }),
    ).toBeTruthy()
    expect(policy.getByRole("tab", { name: "CLI native" })).toBeTruthy()
    expect(policy.getByRole("tab", { name: "Host managed" })).toBeTruthy()
  } finally {
    vi.unstubAllGlobals()
  }
})
