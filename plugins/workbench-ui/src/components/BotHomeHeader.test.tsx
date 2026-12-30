/** @vitest-environment jsdom */

import type { AgentProfile, BotHomeResult } from "@heph/protocol"
import { BotConfigSchema } from "@heph/protocol"
import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react"
import { afterEach, expect, it, vi } from "vitest"
import { AppProvider } from "../app-context.js"
import { NavService } from "../nav.js"
import { DaemonRpcClient } from "../rpc-client.js"
import { createWorkbenchStores } from "../stores.js"
import { WorkbenchShell } from "../views/WorkbenchShell.js"
import { BotHomeHeader } from "./BotHomeHeader.js"

afterEach(() => {
  cleanup()
  sessionStorage.clear()
})

const createdAt = "2026-12-30T00:00:00Z"
const bot: AgentProfile = {
  id: "bot",
  kind: "role",
  name: "Mira",
  providerId: "claude-code",
  botConfig: {
    ...BotConfigSchema.parse({ codeWork: "workers" }),
    worker: { providerId: "codex" },
  },
  permissionPolicy: "ask",
  createdAt,
}
const home = { id: "primary", channelId: "dm", workspaceId: "home", createdAt }
const side = {
  ...home,
  id: "side",
  title: "Design",
  createdAt: "2026-12-30T00:01:00Z",
}
const result: BotHomeResult = {
  workspace: {
    id: "home",
    kind: "bot_home",
    botAgentId: bot.id,
    name: bot.name,
    rootPath: "/tmp/home",
    createdAt,
  },
  channel: {
    id: "dm",
    name: bot.name,
    kind: "dm",
    leadAgentId: bot.id,
    memberAgentIds: [bot.id],
    workspaceId: "home",
    maxAutoHops: 5,
  },
  thread: side,
  threads: [home, side],
}

function setup() {
  const stores = createWorkbenchStores()
  stores.agent.set(() => [bot])
  stores.workspace.set(() => [result.workspace])
  stores.channel.set(() => [result.channel])
  stores.thread.set(() => result.threads)
  const nav = new NavService(stores)
  return { nav, stores }
}

it("restores only the active Bot's root chat on the same endpoint", () => {
  const { nav, stores } = setup()
  nav.openThread({ channelId: "dm", threadId: "side" })
  nav.rememberBotChat("local")
  const reloaded = new NavService(stores)
  reloaded.restoreBotChat("remote")
  expect(reloaded.route.getSnapshot()).toBeNull()
  reloaded.restoreBotChat("local")
  expect(reloaded.route.getSnapshot()).toEqual(nav.route.getSnapshot())
  stores.agent.set(() => [{ ...bot, archivedAt: createdAt }])
  reloaded.setRoute(null)
  reloaded.restoreBotChat("local")
  expect(reloaded.route.getSnapshot()).toBeNull()
})

it("switches root chats and handles a new-chat RPC arriving after socket hydration", async () => {
  const { nav, stores } = setup()
  const client = new DaemonRpcClient({
    endpoint: { url: "https://example.test", token: "test" },
  })
  const call = vi.spyOn(client, "call").mockResolvedValue(result)
  render(
    <AppProvider client={client} nav={nav} stores={stores} initialLocale="en">
      <BotHomeHeader
        bot={bot}
        threads={[
          home,
          { ...home, id: "fork", title: "Fork", parentThreadId: home.id },
          side,
        ]}
        threadId={side.id}
      />
    </AppProvider>,
  )
  expect(screen.getByTestId("bot-home-header").textContent).toContain(
    "Coordinator",
  )
  fireEvent.click(screen.getByTestId("bot-chat-switcher"))
  expect(screen.queryByText("Fork")).toBeNull()
  fireEvent.click(screen.getByRole("menuitem", { name: "Bot Home" }))
  expect(nav.route.getSnapshot()).toMatchObject({ threadId: home.id })
  fireEvent.click(screen.getByTestId("bot-chat-switcher"))
  fireEvent.click(screen.getByRole("menuitem", { name: "New chat" }))
  await waitFor(() =>
    expect(nav.route.getSnapshot()).toMatchObject({ threadId: side.id }),
  )
  expect(call).toHaveBeenCalledWith("bot.newChat", { agentId: bot.id })
  expect(stores.thread.getSnapshot()).toEqual(result.threads)
})

it.each(["archive", "delete"])(
  "leaves an open Home on remote %s",
  async (action) => {
    const { nav, stores } = setup()
    const client = new DaemonRpcClient({
      endpoint: { url: "https://example.test", token: "test" },
    })
    vi.spyOn(client, "call").mockResolvedValue([])
    nav.openThread({ channelId: "dm", threadId: "side" })
    render(
      <AppProvider client={client} nav={nav} stores={stores} initialLocale="en">
        <WorkbenchShell />
      </AppProvider>,
    )
    expect(screen.getByTestId("bot-home-header")).toBeTruthy()
    const fields = { id: "e", seq: 1, workspaceId: "home", createdAt }
    await act(async () => {
      if (action === "archive")
        stores.applyEnvelope({
          ...fields,
          type: "agent_profile.updated",
          payload: { agentProfile: { ...bot, archivedAt: createdAt } },
        })
      else
        stores.applyEnvelope({
          ...fields,
          type: "workspace.deleted",
          payload: { workspaceId: "home" },
        })
    })
    expect(nav.route.getSnapshot()?.kind).toBe("start")
    expect(screen.queryByTestId("bot-home-header")).toBeNull()
    if (action === "delete") {
      expect(stores.channel.getSnapshot()).toHaveLength(0)
      expect(stores.thread.getSnapshot()).toHaveLength(0)
    }
  },
)

it("shows usage for the active chat on hover without blurring the composer", async () => {
  const { nav, stores } = setup()
  const client = new DaemonRpcClient({
    endpoint: { url: "https://example.test", token: "test" },
  })
  stores.memberSession.set(() =>
    [home, side].map(({ id }, index) => ({
      id,
      agentProfileId: bot.id,
      threadId: id,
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
  )
  render(
    <AppProvider client={client} nav={nav} stores={stores} initialLocale="en">
      <BotHomeHeader bot={bot} threads={result.threads} threadId={side.id} />
      <textarea />
    </AppProvider>,
  )
  const composer = screen.getByRole("textbox")
  composer.focus()
  const trigger = screen.getByRole("button", { name: "Context" })
  fireEvent.mouseEnter(trigger)
  expect((await screen.findByRole("tooltip")).textContent).toContain(
    "31% · 62.4k / 200k",
  )
  expect(document.activeElement).toBe(composer)
  expect(fireEvent.mouseDown(trigger)).toBe(false)
})
