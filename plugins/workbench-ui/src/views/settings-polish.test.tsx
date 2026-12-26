/** @vitest-environment jsdom */

import type { DaemonEventEnvelope } from "@heph/protocol"
import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
  within,
} from "@testing-library/react"
import type { ReactNode } from "react"
import { afterEach, expect, it, vi } from "vitest"
import { AppProvider, STREAM_WIDTH_STORAGE_KEY } from "../app-context.js"
import { ChatComposer } from "../components/ChatComposer.js"
import { createToastController, Toaster } from "../primitives/Toaster.js"
import type { DaemonRpcClient } from "../rpc-client.js"
import { createWorkbenchStores } from "../stores.js"
import { SettingsAcpAgentsView } from "./SettingsAcpAgentsView.js"
import { SettingsChatView } from "./SettingsChatView.js"
import { SettingsDaemonView } from "./SettingsDaemonView.js"
import { SettingsNotificationsView } from "./SettingsNotificationsView.js"
import { SettingsPermissionsView } from "./SettingsPermissionsView.js"
import { SettingsPluginsView } from "./SettingsPluginsView.js"
import { SettingsPreferencesView } from "./SettingsPreferencesView.js"
import { SettingsRolesView } from "./SettingsRolesView.js"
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
  const call = mount(<SettingsChatView />)
  const shell = screen.getByRole("combobox", { name: "Default terminal shell" })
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
  ["chat", "form", SettingsChatView],
  ["notifications", "form", SettingsNotificationsView],
  ["permissions", "form", SettingsPermissionsView],
  ["acp-agents", "split", SettingsAcpAgentsView],
  ["roles", "wide", SettingsRolesView],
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
  const preview = await screen.findByTestId("acp-native-config-preview")
  expect(preview.textContent).toContain("password=")
  expect(document.body.innerHTML).not.toContain("private-value")
  fireEvent.click(screen.getByTestId("add-custom-acp-agent-button"))
  const backdrop = screen.getByTestId("dialog-backdrop")
  expect(backdrop.parentElement).toBe(document.body)
  const dialog = within(backdrop).getByRole("dialog")
  expect(within(dialog).getAllByRole("textbox")).toHaveLength(4)
  fireEvent.keyDown(dialog, { key: "Escape" })
  expect(screen.queryByRole("dialog")).toBeNull()
  expect(document.body.innerHTML).not.toContain("private-value")
})

it("opens the role editor in a drawer and dismisses it on Escape", async () => {
  await act(async () => {
    mount(<SettingsRolesView />)
  })
  fireEvent.click(screen.getByTestId("settings-roles-create"))
  const drawer = within(screen.getByTestId("drawer-backdrop")).getByRole(
    "dialog",
  )
  const name = within(drawer).getByTestId("settings-role-name-input")
  fireEvent.keyDown(name, { key: "Escape" })
  expect(screen.queryByRole("dialog")).toBeNull()
})

it("renders separate keyboard badges for chat shortcuts", () => {
  mount(<SettingsChatView />)
  for (const key of ["⌘", "K", "Esc"])
    expect(screen.getByText(key).tagName).toBe("KBD")
})
