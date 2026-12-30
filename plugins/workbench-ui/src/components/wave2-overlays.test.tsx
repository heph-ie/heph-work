/** @vitest-environment jsdom */

import type { AgentProfile, Channel } from "@heph/protocol"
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
  kind: "role",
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
    {
      kind: "project" as const,
      id: "ws",
      name: "Demo",
      rootPath: "/tmp/demo",
      createdAt,
    },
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
  return { ...view, call, stores }
}

it("requires an explicit Bot name even with a default CLI", async () => {
  const { call } = renderApp(
    <CreateEntityModal mode="agent" onClose={vi.fn()} />,
  )
  expect(screen.getByLabelText(en.agentName)).toHaveProperty("value", "")
  fireEvent.change(screen.getByLabelText(en.agentName), {
    target: { value: "   " },
  })
  const form = screen.getByLabelText(en.agentName).closest("form")
  if (!form) throw new Error("Missing Bot editor")
  fireEvent.submit(form)
  expect(call).not.toHaveBeenCalledWith("agent.create", expect.anything())
})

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

  call.mockResolvedValue([{ id: "codex", available: true }])
  fireEvent.click(screen.getByTestId("channel-add-agent-button"))
  await screen.findByRole("button", { name: "Codex" })
  fireEvent.click(screen.getByText(`+ ${en.createAndAddAgent}`))
  choose(en.agentPreset, "Codex")
  expect(
    screen.getByRole("combobox", { name: en.agentPreset }).textContent,
  ).toContain("Codex")
})

it("resumes a failed join with the existing custom role", async () => {
  const { call } = renderApp(<ConversationTeamStack channel={channel} />)
  const agent = { ...lead, id: "new", name: "Helper" }
  let fail = true
  call.mockImplementation(async (method) => {
    if (method === "acp.probePresets") return [{ id: "codex", available: true }]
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
  await picker.findByRole("button", { name: "Codex" })
  fireEvent.click(picker.getByText(`+ ${en.createAndAddAgent}`))
  fireEvent.change(picker.getByLabelText(en.agentName), {
    target: { value: "Helper" },
  })
  const button = picker.getByText(en.addAgentToThread)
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

const thread = {
  id: "thread",
  channelId: channel.id,
  workspaceId: channel.workspaceId,
  createdAt,
}
const claude: AgentProfile = {
  ...lead,
  id: "engine:claude-code",
  kind: "engine",
  workspaceId: null,
  providerId: "claude-code",
  name: "Claude Code",
}

it("switches directly to an enabled engine or non-member role and applies the complete response", async () => {
  const solo = { ...channel, memberAgentIds: [lead.id] }
  const { call, stores } = renderApp(
    <ConversationTeamStack channel={solo} thread={thread} />,
  )
  const grace = stores.agent.getSnapshot()[1]
  const updated = {
    channel: {
      ...channel,
      memberAgentIds: [lead.id, claude.id],
      leadAgentId: claude.id,
    },
    thread: { ...thread, activeAgentProfileId: claude.id },
    agent: claude,
  }
  call.mockImplementation(async (method) => {
    if (method === "acp.probePresets")
      return [
        { id: "claude-code", available: true },
        { id: "disabled", available: true, enabled: false },
        { id: "missing", available: false },
        { id: "custom", available: true, label: "My CLI" },
      ]
    return updated
  })
  fireEvent.click(screen.getByTestId("lead-switcher"))
  const option = await screen.findByRole("option", { name: "Claude Code" })
  expect(
    screen.getAllByRole("option").map((o) => o.getAttribute("data-value")),
  ).toEqual([claude.id, "engine:custom", lead.id, grace.id])
  expect(screen.getByText("My CLI")).toBeTruthy()
  fireEvent.click(option)
  await waitFor(() =>
    expect(stores.thread.getSnapshot()).toEqual([updated.thread]),
  )
  expect(stores.channel.getSnapshot()).toEqual([updated.channel])
  expect(stores.agent.getSnapshot()).toContainEqual(claude)
  expect(call).toHaveBeenCalledWith("thread.switchAgent", {
    threadId: thread.id,
    providerId: claude.providerId,
  })
  fireEvent.click(screen.getByTestId("lead-switcher"))
  await screen.findByRole("option", { name: "Claude Code" })
  expect(screen.getAllByRole("option", { name: "Claude Code" })).toHaveLength(1)
  fireEvent.click(screen.getByRole("option", { name: "Grace" }))
  expect(call).toHaveBeenCalledWith("thread.switchAgent", {
    threadId: thread.id,
    agentProfileId: grace.id,
  })
  expect(call).not.toHaveBeenCalledWith("agent.create", expect.anything())
  await waitFor(() => expect(screen.queryByRole("menu")).toBeNull())
})

it("adds the canonical engine and edits its access through ACP configuration", async () => {
  const team = {
    ...channel,
    memberAgentIds: [lead.id, claude.id],
    leadAgentId: claude.id,
  }
  const { call, stores } = renderApp(
    <ConversationTeamStack channel={team} thread={thread} />,
  )
  call.mockImplementation(async (method) => {
    if (method === "acp.probePresets") return [{ id: "codex", available: true }]
    if (method === "agent.ensureEngine")
      return {
        ...claude,
        id: "engine:codex",
        name: "Codex",
        providerId: "codex",
      }
    return team
  })
  fireEvent.click(screen.getByTestId("channel-add-agent-button"))
  fireEvent.click(await screen.findByRole("button", { name: "Codex" }))
  await waitFor(() =>
    expect(screen.queryByTestId("quick-add-agent-popover")).toBeNull(),
  )
  expect(call).toHaveBeenCalledWith("agent.ensureEngine", {
    providerId: "codex",
  })
  expect(call).toHaveBeenCalledWith("channel.addMember", {
    channelId: team.id,
    agentId: "engine:codex",
  })
  expect(call).not.toHaveBeenCalledWith("agent.create", expect.anything())
  act(() => stores.agent.set(() => [claude]))
  fireEvent.click(await screen.findByTestId("lead-switcher"))
  await screen.findByRole("option", { name: "Codex" })
  expect(screen.queryByText(en.agents)).toBeNull()
  expect(screen.getByText(`+ ${en.manageRoles}`)).toBeTruthy()
  choose(en.accessLevel, en.accessReadonly)
  expect(call).toHaveBeenCalledWith("acp.updateAgentConfig", {
    id: claude.providerId,
    permissionPolicy: "readonly",
  })
  await waitFor(() =>
    expect(stores.agent.getSnapshot()[0].permissionPolicy).toBe("readonly"),
  )
})

it("switches an existing engine member by provider from its avatar", async () => {
  const team = { ...channel, memberAgentIds: [lead.id, claude.id] }
  const { call, stores } = renderApp(
    <ConversationTeamStack channel={team} thread={thread} />,
  )
  act(() => stores.agent.set(() => [lead, claude]))
  call.mockResolvedValue({
    agent: claude,
    channel: team,
    thread: { ...thread, activeAgentProfileId: claude.id },
  })
  fireEvent.click(screen.getByRole("button", { name: /Claude Code/ }))
  fireEvent.click(screen.getByRole("menuitem", { name: en.setLead }))
  expect(call).toHaveBeenCalledWith("thread.switchAgent", {
    threadId: thread.id,
    providerId: claude.providerId,
  })
  await waitFor(() => expect(screen.queryByRole("menu")).toBeNull())
})

it("updates each team ring and the selected member's context readout independently", () => {
  const { stores } = renderApp(
    <ConversationTeamStack channel={channel} thread={thread} />,
  )
  act(() =>
    stores.memberSession.set(() =>
      channel.memberAgentIds.map((agentProfileId, index) => ({
        id: agentProfileId,
        threadId: thread.id,
        agentProfileId,
        status: "idle" as const,
        lastSeenSequence: 0,
        stoppedThroughSequence: 0,
        createdAt,
        updatedAt: createdAt,
        contextUsage: {
          used: index ? 62400 : 2000,
          size: 200000,
          updatedAt: createdAt,
        },
      })),
    ),
  )
  const grace = screen.getByRole("button", { name: /Grace/ })
  expect(grace.querySelector('[data-context-percent="31"]')).toBeTruthy()
  expect(
    screen
      .getByTestId("lead-switcher")
      .querySelector('[data-context-percent="1"]'),
  ).toBeTruthy()
  fireEvent.click(grace)
  expect(screen.getByRole("menu").textContent).toContain("31% · 62.4k / 200k")
})
