/** @vitest-environment jsdom */

import type { AgentProfile, Channel } from "@heph/protocol"
import {
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from "@testing-library/react"
import type { ReactNode } from "react"
import { afterEach, expect, it, vi } from "vitest"
import { AppProvider } from "../app-context.js"
import { en } from "../i18n/en.js"
import { DaemonRpcClient } from "../rpc-client.js"
import { createWorkbenchStores } from "../stores.js"
import { ConversationTeamStack } from "./ConversationTeamStack.js"
import { CreateEntityModal } from "./CreateEntityModal.js"
import { CreateProjectModal } from "./CreateProjectModal.js"

afterEach(cleanup)

const createdAt = "2026-12-24T00:00:00Z"
const lead: AgentProfile = {
  id: "agent1",
  workspaceId: "ws",
  name: "Ada",
  providerId: "codex",
  permissionPolicy: "ask",
  createdAt,
}
const channel: Channel = {
  id: "channel",
  workspaceId: "ws",
  kind: "channel",
  name: "Team",
  leadAgentId: lead.id,
  memberAgentIds: [lead.id, "agent2"],
  maxAutoHops: 5,
}

function renderApp(ui: ReactNode) {
  const stores = createWorkbenchStores()
  stores.workspace.set(() => [
    { id: "ws", name: "Demo", rootPath: "/tmp/demo", createdAt },
  ])
  stores.agent.set(() => [lead, { ...lead, id: "agent2", name: "Grace" }])
  const client = new DaemonRpcClient({
    endpoint: { url: "http://localhost", token: "test" },
  })
  const call = vi
    .spyOn(client, "call")
    .mockResolvedValue({ ...lead, permissionPolicy: "readonly" })
  const view = render(
    <AppProvider initialLocale="en" client={client} stores={stores}>
      {ui}
    </AppProvider>,
  )
  return { ...view, call }
}

it.each([
  [
    "CreateProjectModal",
    (onClose: () => void) => <CreateProjectModal onClose={onClose} />,
  ],
  [
    "CreateEntityModal",
    (onClose: () => void) => (
      <CreateEntityModal mode="channel" onClose={onClose} />
    ),
  ],
] as const)("%s portals a modal dialog and handles Escape once", (_, modal) => {
  const onClose = vi.fn()
  const { container } = renderApp(modal(onClose))
  const dialog = screen.getByRole("dialog")
  expect(dialog.getAttribute("aria-modal")).toBe("true")
  expect(container.contains(dialog)).toBe(false)
  expect(dialog.parentElement).toBe(screen.getByTestId("dialog-backdrop"))
  expect(dialog.parentElement?.parentElement).toBe(document.body)
  fireEvent.keyDown(dialog, { key: "Escape", isComposing: true })
  expect(onClose).not.toHaveBeenCalled()
  fireEvent.keyDown(dialog, { key: "Escape" })
  expect(onClose).toHaveBeenCalledTimes(1)
})

it("changes the channel lead by keyboard and keeps the dialog open on listbox Escape", () => {
  const onClose = vi.fn()
  renderApp(<CreateEntityModal mode="channel" onClose={onClose} />)
  expect(document.querySelector("select")).toBeNull()
  const trigger = screen.getByRole("combobox", { name: en.selectLead })
  fireEvent.keyDown(trigger, { key: "Enter" })
  fireEvent.keyDown(trigger, { key: "ArrowDown" })
  fireEvent.keyDown(trigger, { key: "Enter", isComposing: true })
  expect(trigger.getAttribute("data-value")).toBe(lead.id)
  fireEvent.keyDown(trigger, { key: "Enter" })
  expect(trigger.textContent).toContain("Grace")
  fireEvent.click(trigger)
  fireEvent.keyDown(trigger, { key: "Escape" })
  expect(screen.queryByRole("listbox")).toBeNull()
  expect(onClose).not.toHaveBeenCalled()
})

function choose(label: string, name: string) {
  expect(document.querySelector("select")).toBeNull()
  const trigger = screen.getByRole("combobox", { name: label })
  fireEvent.click(trigger)
  const option = screen.getByRole("option", { name })
  fireEvent.mouseDown(option)
  fireEvent.click(option)
}

it("updates team access and quick-add preset through portalled options", async () => {
  const { call } = renderApp(<ConversationTeamStack channel={channel} />)
  fireEvent.click(screen.getByTestId("lead-switcher"))
  choose(en.accessLevel, en.accessReadonly)
  expect(call).toHaveBeenCalledWith("agent.update", {
    agentId: lead.id,
    permissionPolicy: "readonly",
  })
  await within(
    screen.getByRole("combobox", { name: en.accessLevel }),
  ).findByText(en.accessReadonly)

  fireEvent.click(screen.getByTestId("channel-add-agent-button"))
  fireEvent.click(screen.getByText(`+ ${en.createAndAddAgent}`))
  choose(en.agentPreset, "Codex")
  expect(
    screen.getByRole("combobox", { name: en.agentPreset }).textContent,
  ).toContain("Codex")
})

it("resumes a failed join with the existing preset agent", async () => {
  const { call } = renderApp(<ConversationTeamStack channel={channel} />)
  const agent = { ...lead, id: "new", name: "Helper" }
  let fail = true
  call.mockImplementation(async (method) => {
    if (method === "agent.create") return agent
    if (method === "channel.addMember") {
      if (fail) {
        fail = false
        throw new Error("Join failed")
      }
      return {
        ...channel,
        memberAgentIds: [...channel.memberAgentIds, agent.id],
      }
    }
    return []
  })
  fireEvent.click(screen.getByTestId("channel-add-agent-button"))
  const picker = within(screen.getByTestId("quick-add-agent-popover"))
  const button = picker.getByText("Codex", { selector: "button" })
  fireEvent.click(button)
  await picker.findByText("Helper")
  await waitFor(() => expect(button.matches(":disabled")).toBe(false))
  fireEvent.click(button)
  await waitFor(() =>
    expect(screen.queryByTestId("quick-add-agent-popover")).toBeNull(),
  )
  expect(
    call.mock.calls.filter(([method]) => method === "agent.create"),
  ).toHaveLength(1)
  expect(
    call.mock.calls.filter(([method]) => method === "channel.addMember"),
  ).toEqual(
    Array(2).fill([
      "channel.addMember",
      { channelId: channel.id, agentId: agent.id },
    ]),
  )
})
