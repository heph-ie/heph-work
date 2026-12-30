/** @vitest-environment jsdom */

import type { MemoryEntry, Message, Turn, TurnEvent } from "@heph/protocol"
import { BotConfigSchema } from "@heph/protocol"
import { Toaster } from "@heph/ui"
import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
  within,
} from "@testing-library/react"
import { afterEach, expect, it, vi } from "vitest"
import { AppProvider, useApp } from "../app-context.js"
import { createClientKernel } from "../client-kernel.js"
import { en } from "../i18n/en.js"
import { zhCN } from "../i18n/zh-CN.js"
import { DaemonRpcClient } from "../rpc-client.js"
import { createWorkbenchStores } from "../stores.js"
import { ThreadOverview } from "./ThreadOverview.js"

afterEach(cleanup)

const createdAt = "2026-12-29T12:00:00Z"
const thread = {
  id: "th",
  workspaceId: "ws",
  channelId: "ch",
  worktreeId: "wt",
  createdAt,
}
const prompt: Message = {
  id: "m1",
  threadId: "th",
  sequence: 1,
  authorType: "human",
  authorLabel: "Me",
  hopCount: 0,
  body: "Review this",
  createdAt,
}
const turn: Turn = {
  id: "t1",
  threadId: "th",
  triggerMessageId: "m1",
  triggerSequence: 1,
  status: "completed",
  handedOff: false,
  memberSessionId: "s",
  agentProfileId: "Ada",
  createdAt,
  tokenUsage: { inputTokens: 2, outputTokens: 3 },
}
function event(
  sequence: number,
  kind: TurnEvent["kind"],
  payload: unknown,
  turnId = "t1",
): TurnEvent {
  return { id: `e${sequence}`, turnId, sequence, kind, payload, createdAt }
}
function State() {
  const { inspector, route, toast } = useApp()
  return (
    <>
      <output>{JSON.stringify({ inspector, route })}</output>
      <Toaster controller={toast} />
    </>
  )
}

function setup() {
  const stores = createWorkbenchStores()
  const client = new DaemonRpcClient({
    endpoint: { url: "http://localhost", token: "test" },
  })
  const call = vi.spyOn(client, "call").mockResolvedValue([])
  const { ui } = createClientKernel(stores)
  const open = vi.spyOn(ui.inspector, "openResource")
  const onJump = vi.fn()
  stores.thread.set(() => [thread])
  stores.channel.set(() => [
    {
      id: "ch",
      workspaceId: "ws",
      name: "Lab",
      kind: "channel",
      memberAgentIds: ["Bo", "Ada"],
      leadAgentId: "Ada",
      maxAutoHops: 5,
    },
  ])
  stores.worktree.set(() => [
    {
      id: "wt",
      path: "/repo/topic",
      repoPath: "/repo",
      branch: "topic",
      status: "active",
      workspaceId: "ws",
      createdAt,
    },
  ])
  stores.agent.set(() =>
    ["Ada", "Bo"].map((name) => ({
      id: name,
      kind: "role",
      name,
      permissionPolicy: "ask",
      defaultModel: "model",
      providerId: "codex",
      createdAt,
    })),
  )
  stores.message.set(() => [
    prompt,
    { ...prompt, id: "m2", sequence: 2, body: "More" },
    { ...prompt, id: "unrelated", threadId: "other", body: "Hidden" },
  ])
  stores.turn.set(() => [
    turn,
    {
      ...turn,
      id: "t2",
      triggerMessageId: "m2",
      triggerSequence: 2,
      tokenUsage: { inputTokens: 1, outputTokens: 2, totalTokens: 105 },
    },
    { ...turn, id: "t3", threadId: "other" },
  ])
  function show(locale: "en" | "zh-CN" = "en") {
    render(
      <AppProvider
        stores={stores}
        client={client}
        ui={ui}
        initialLocale={locale}
      >
        <ThreadOverview threadId="th" onJump={onJump} />
        <State />
      </AppProvider>,
    )
  }
  return { stores, show, onJump, call, open, ui }
}

it("scopes metadata, renders the latest ACP plan and links both generations", () => {
  const { stores, show, ui, onJump } = setup()
  const mount = vi.fn()
  ui.register("fileAction", { id: "test/open", mount })
  stores.thread.set(() => [
    { ...thread, parentThreadId: "p" },
    { ...thread, id: "p", title: "Original" },
    {
      ...thread,
      id: "fork",
      title: "Child",
      parentThreadId: "th",
      relationshipToParent: "fork",
    },
  ])
  stores.turnEvent.set(() => [
    event(1, "plan_step", { entries: [{ content: "Old" }] }),
    event(
      2,
      "plan_step",
      {
        entries: [
          { content: "Ready", status: "completed" },
          { content: "Working", status: "in_progress" },
        ],
      },
      "t2",
    ),
  ])
  show()
  const meta = screen.getByTestId("overview-meta")
  expect(meta.textContent).toMatch(
    /topic.*AdaLeadmodelAsk approval.*Bo.*Turns 2 · 110 tokens/,
  )
  expect(mount).toHaveBeenCalledWith(
    expect.any(HTMLElement),
    expect.objectContaining({ workspaceId: "ws", threadId: "th" }),
  )
  expect(screen.queryByText("Old")).toBeNull()
  expect(screen.queryByText("Hidden")).toBeNull()
  expect(screen.getByText("1 / 2")).toBeTruthy()
  expect(screen.getByTestId("overview-plan").textContent).toBe("ReadyWorking")
  fireEvent.click(screen.getByText("Original"))
  expect(screen.getByRole("status").textContent).toContain('"threadId":"p"')
  fireEvent.click(screen.getByText("Child"))
  expect(screen.getByRole("status").textContent).toContain('"threadId":"fork"')
  fireEvent.click(screen.getByText("#2"))
  expect(onJump).toHaveBeenCalledWith("m2")
})

it("groups edits and late provider activity under the original prompt and opens Files or Subagents", () => {
  const { stores, show, open } = setup()
  const provider = {
    id: "p",
    title: "Search",
    parentThreadId: "th",
    parentTurnId: "t1",
    startedAt: createdAt,
    updatedAt: createdAt,
    status: "running",
  }
  stores.turnEvent.set(() => [
    event(1, "tool_call", {
      toolCallId: "a",
      kind: "edit",
      rawInput: { path: "/repo/topic/a.ts", oldText: "a", newText: "b" },
    }),
    event(2, "tool_result", { toolCallId: "a", status: "completed" }),
    event(3, "tool_call", {
      kind: "edit",
      status: "completed",
      rawInput: { path: "a.ts", oldText: "", newText: "c" },
    }),
    event(4, "tool_call", {
      kind: "edit",
      status: "failed",
      rawInput: { path: "failed.ts" },
    }),
    event(5, "tool_call", { providerSubagent: provider }),
    event(6, "diff", { path: "a.ts" }),
  ])
  stores.artifact.set(() => [
    {
      id: "art",
      workspaceId: "ws",
      threadId: "th",
      turnId: "t1",
      kind: "diff",
      uri: "diff:a",
      label: "a.ts",
      createdAt,
    },
  ])
  show()
  const first = within(
    screen.getByTestId("overview-turn-1").parentElement as HTMLElement,
  )
  const file = first.getByTestId("overview-file")
  expect(file.textContent).toBe("a.ts+2 −1")
  fireEvent.click(file)
  expect(open).toHaveBeenCalledWith(
    expect.stringContaining("heph://file/"),
    expect.objectContaining({ threadId: "th", path: "a.ts" }),
  )
  expect(first.getByText(en.running)).toBeTruthy()
  act(() =>
    stores.turnEvent.set((prev) => [
      ...prev,
      event(
        7,
        "tool_result",
        { providerSubagent: { ...provider, status: "completed" } },
        "t2",
      ),
    ]),
  )
  expect(first.getByText(en.done)).toBeTruthy()
  expect(first.getByText(en.nativeSubagent)).toBeTruthy()
  fireEvent.click(first.getByTestId("overview-subagent"))
  expect(screen.getByRole("status").textContent).toContain(
    '"origin":"provider"',
  )
})

it("shows the restore exclusions and requires confirmation even for a thread-level checkpoint", () => {
  const { stores, show, call } = setup()
  stores.artifact.set(() => [
    {
      id: "art",
      workspaceId: "ws",
      threadId: "th",
      kind: "git-checkpoint",
      uri: "git:commit:sha",
      label: "cp",
      createdAt,
    },
  ])
  show()
  fireEvent.click(screen.getByTestId("checkpoint-revert-button"))
  const dialog = screen.getByRole("dialog")
  expect(dialog.textContent).toContain(".gitignore")
  expect(dialog.textContent).toMatch(/5\s?MB/)
  fireEvent.click(within(dialog).getByRole("button", { name: en.cancel }))
  expect(call).not.toHaveBeenCalledWith(
    "worktree.revertCheckpoint",
    expect.anything(),
  )
})

it("omits empty sections and retains the project and participants", () => {
  const { stores, show } = setup()
  stores.message.set(() => [])
  stores.turn.set(() => [])
  show("zh-CN")
  expect(screen.getByText(zhCN.overviewEmpty)).toBeTruthy()
  expect(screen.getByText("Ada")).toBeTruthy()
  expect(screen.getByText("/repo/topic")).toBeTruthy()
  expect(screen.queryByText(zhCN.overviewLineage)).toBeNull()
  expect(screen.queryByText(zhCN.overviewPlan)).toBeNull()
  expect(screen.queryByText("#1")).toBeNull()
})

it("keeps the outline snapshot stable for live tokens and tracks plan updates", () => {
  const { stores, show } = setup()
  show()
  const before = stores.overviewEventsByTurnId.getSnapshot()
  function append(turnEvent: TurnEvent) {
    act(() =>
      stores.applyEnvelope({
        type: "turn_event.appended",
        payload: { turnEvent },
        id: turnEvent.id,
        seq: turnEvent.sequence,
        workspaceId: "ws",
        createdAt,
      }),
    )
  }
  append(event(1, "text_delta", { text: "token" }))
  append(event(2, "thinking", { text: "thought" }))
  expect(stores.overviewEventsByTurnId.getSnapshot()).toBe(before)
  append(
    event(3, "plan_step", {
      entries: [{ content: "New step", status: "pending" }],
    }),
  )
  expect(screen.getByText("New step")).toBeTruthy()
})

it("follows the active engine lead while retaining the original owner of earlier runs", () => {
  const { stores, show } = setup()
  const id = "engine:claude-code"
  stores.agent.set((agents) => [
    ...agents,
    {
      id,
      name: "Claude Code",
      kind: "engine",
      providerId: "claude-code",
      permissionPolicy: "ask",
      createdAt,
    },
  ])
  stores.thread.set(() => [{ ...thread, activeAgentProfileId: id }])
  stores.delegatedTask.set(() => [
    {
      id: "task",
      parentTurnId: "t1",
      parentThreadId: thread.id,
      childThreadId: "child",
      title: "Review",
      workspaceId: "ws",
      targetAgentProfileId: id,
      prompt: "Review",
      status: "running",
      permissionPolicy: "ask",
      isolation: "shared",
      mode: "async",
      completionWake: "always",
      handoffVersion: 1,
      createdAt,
      updatedAt: createdAt,
    },
  ])
  show()
  const meta = screen.getByTestId("overview-meta")
  expect(meta.textContent).toContain("Claude CodeLead")
  expect(meta.querySelector('[data-avatar-kind="engine"] svg')).toBeTruthy()
  const item = screen.getByTestId("overview-subagent")
  expect(item.textContent).toContain("Delegated · Claude Code")
  expect(item.querySelector('[data-avatar-kind="engine"] svg')).toBeTruthy()
})

function botHome() {
  const result = setup()
  const { stores } = result
  stores.workspace.set(() => [
    {
      id: "ws",
      name: "Ada",
      kind: "bot_home",
      botAgentId: "Ada",
      rootPath: "/bots/ada",
      createdAt,
    },
    {
      id: "project",
      name: "Lab",
      kind: "project",
      rootPath: "/lab",
      createdAt,
    },
  ])
  stores.agent.set((agents) =>
    agents.map((agent) =>
      agent.id === "Ada"
        ? {
            ...agent,
            description: "Project coordinator",
            botConfig: {
              ...BotConfigSchema.parse({ codeWork: "workers" }),
              worker: { providerId: "claude-code", model: "sonnet" },
            },
          }
        : agent,
    ),
  )
  stores.thread.set(() => [
    thread,
    { ...thread, id: "side" },
    {
      ...thread,
      id: "worker",
      workspaceId: "project",
      channelId: "lab",
      parentThreadId: "side",
      relationshipToParent: "subagent",
    },
    { ...thread, id: "other", workspaceId: "project", channelId: "lab" },
  ])
  return result
}

it.each([
  ["overview-meta", setup],
  ["bot-overview", botHome],
] as const)("tracks the active thread's live context in %s", (id, create) => {
  const { stores, show } = create()
  stores.turn.set(() => [])
  const session = {
    id: "s",
    threadId: thread.id,
    agentProfileId: "Ada",
    status: "idle" as const,
    lastSeenSequence: 0,
    stoppedThroughSequence: 0,
    createdAt,
    updatedAt: createdAt,
    contextUsage: { used: 62400, size: 200000, updatedAt: createdAt },
  }
  stores.memberSession.set(() => [
    { ...session, id: "other", threadId: "side" },
  ])
  show()
  const panel = screen.getByTestId(id)
  expect(panel.querySelector("[data-context-percent]")).toBeNull()
  act(() => stores.memberSession.set((prev) => [...prev, session]))
  expect(panel.querySelectorAll('[data-context-percent="31"]')).toHaveLength(1)
  expect(panel.textContent).toContain("31% · 62.4k / 200k")
  expect(panel.textContent).toContain(en.contextLabel)
})

it("shows saved skills and only a valid default project in Bot summary", () => {
  const { stores, show } = botHome()
  stores.agent.set((agents) =>
    agents.map((agent) => ({
      ...agent,
      botConfig: {
        ...BotConfigSchema.parse({}),
        defaultWorkspaceId: "project",
        skillNames: ["proofread", "review"],
      },
    })),
  )
  show()
  const overview = within(screen.getByTestId("bot-overview"))
  overview.getByText(en.defaultProject)
  overview.getByText("Lab")
  overview.getByText(en.botSkills)
  overview.getByText("review")
  overview.getByText("proofread")
  act(() =>
    stores.workspace.set((workspaces) =>
      workspaces.filter((ws) => ws.id !== "project"),
    ),
  )
  expect(overview.queryByText(en.defaultProject)).toBeNull()
  overview.getByText("review")
})

it("combines side-chat and delegated activity without leaking unrelated gates or changing the turn navigator", () => {
  const { stores, show, onJump } = botHome()
  stores.gate.set(() =>
    ["side", "worker", "other"].map((threadId) => ({
      id: threadId,
      threadId,
      title: `Approve ${threadId}`,
      kind: "permission",
      status: "pending",
      payload: {},
      workspaceId: threadId === "side" ? "ws" : "project",
      createdAt,
    })),
  )
  stores.delegatedTask.set(() => [
    {
      id: "work",
      parentThreadId: "side",
      childThreadId: "worker",
      workspaceId: "project",
      targetAgentProfileId: "Bo",
      title: "Prepare patch",
      prompt: "Implement",
      status: "running",
      permissionPolicy: "ask",
      isolation: "worktree",
      mode: "async",
      completionWake: "always",
      handoffVersion: 1,
      createdAt,
      updatedAt: createdAt,
    },
  ])
  show()
  const overview = within(screen.getByTestId("bot-overview"))
  overview.getByText("Project coordinator")
  overview.getByText("Codex · model")
  overview.getByText("Claude Code · sonnet")
  overview.getByRole("button", { name: en.editAgent })
  expect(overview.queryByText("Approve other")).toBeNull()
  fireEvent.click(overview.getByRole("button", { name: "Approve side" }))
  expect(screen.getByRole("status").textContent).toContain('"threadId":"side"')
  fireEvent.click(overview.getByRole("button", { name: "Approve worker" }))
  expect(screen.getByRole("status").textContent).toContain(
    '"threadId":"worker"',
  )
  fireEvent.click(overview.getByText("Prepare patch"))
  expect(
    JSON.parse(screen.getByRole("status").textContent ?? "{}").inspector,
  ).toMatchObject({
    kind: "subagent",
    workspaceId: "project",
    channelId: "lab",
    parentThreadId: "side",
    childThreadId: "worker",
    taskId: "work",
  })
  fireEvent.click(screen.getByText("#1"))
  expect(onJump).toHaveBeenCalledWith("m1")
})

it("opens only active assignments owned by this Bot via the installed plugin actions", async () => {
  const { ui, call, show } = botHome()
  const openTask = vi.fn()
  const openAutomation = vi.fn()
  ui.actions.register("todos.openDetail", openTask)
  ui.actions.register("automations.openDetail", openAutomation)
  for (const id of ["heph.todos.board", "heph.automations.schedules"])
    ui.register("mainView", { id, title: id, mount: vi.fn() })
  const task = {
    id: "t",
    title: "Review build",
    assigneeKind: "agent",
    agentProfileId: "Ada",
    status: "backlog",
  }
  const automation = {
    id: "a",
    name: "Nightly",
    enabled: true,
    agentProfileId: "Ada",
  }
  call.mockImplementation(async (method) => {
    if (method === "todos.list")
      return [
        task,
        { ...task, title: "Other task", agentProfileId: "Bo" },
        { ...task, title: "Finished", status: "done" },
      ]
    if (method === "automations.list")
      return [
        automation,
        { ...automation, name: "Paused", enabled: false },
        { ...automation, name: "Other schedule", agentProfileId: "Bo" },
      ]
    return []
  })
  show()
  fireEvent.click(await screen.findByText(task.title))
  fireEvent.click(await screen.findByText(automation.name))
  expect(openTask).toHaveBeenCalledWith("t")
  expect(openAutomation).toHaveBeenCalledWith("a")
  expect(
    screen.queryByText(/Other task|Finished|Paused|Other schedule/),
  ).toBeNull()
})

const memory: MemoryEntry = {
  id: "note",
  scope: "bot",
  agentProfileId: "Ada",
  category: "preference",
  title: "Language",
  body: "Reply in Chinese",
  createdBy: "human",
  status: "active",
  createdAt,
  updatedAt: createdAt,
}

async function click(element: HTMLElement) {
  await act(async () => {
    fireEvent.click(element)
  })
}

it("enables Bot memory without overwriting the worker configuration", async () => {
  const { show, call, stores } = botHome()
  show()
  expect(screen.queryByTestId("memory-bot-add")).toBeNull()
  const bot = stores.agent.getSnapshot().find((a) => a.id === "Ada")
  const botConfig = { ...bot?.botConfig, memoryEnabled: true }
  call.mockResolvedValueOnce({ ...bot, botConfig })
  await click(screen.getByText(en.memory.enable))
  expect(call).toHaveBeenCalledWith("agent.update", {
    agentId: "Ada",
    botConfig,
  })
  screen.getByTestId("memory-bot-add")
})

it("scopes project memories, guards IME Enter and trims inline saves", async () => {
  const { show, call, stores } = botHome()
  stores.memories.set(() => [memory])
  stores.thread.set(() => [{ ...thread, workspaceId: "project" }])
  show("zh-CN")
  screen.getByText(zhCN.memory.project)
  expect(screen.queryByText(memory.title)).toBeNull()
  await click(screen.getByTestId("memory-project-add"))
  for (const [id, value] of [
    ["title", "测试"],
    ["body", " pnpm test "],
  ]) {
    const input = screen.getByTestId(`memory-${id}`)
    fireEvent.change(input, { target: { value } })
    expect(fireEvent.keyDown(input, { key: "Enter", isComposing: true })).toBe(
      false,
    )
    expect(fireEvent.keyDown(input, { key: "Enter", keyCode: 229 })).toBe(false)
    expect(fireEvent.keyDown(input, { key: "Process", code: "Enter" })).toBe(
      false,
    )
    expect(fireEvent.keyDown(input, { key: "Process", code: "KeyA" })).toBe(
      true,
    )
  }
  expect(call).not.toHaveBeenCalledWith("memory.save", expect.anything())
  await click(screen.getByTestId("memory-save"))
  expect(call).toHaveBeenCalledWith("memory.save", {
    scope: "project",
    workspaceId: "project",
    title: "测试",
    body: "pnpm test",
    category: "fact",
  })
})

it("edits a scoped Bot memory and supports toast Undo after leaving Bot Home", async () => {
  const { show, call, stores } = botHome()
  stores.memories.set(() => [
    memory,
    { ...memory, id: "elsewhere", agentProfileId: "Bo", title: "Other Bot" },
  ])
  show()
  expect(screen.queryByText("Other Bot")).toBeNull()
  await click(screen.getByTestId("memory-edit-note"))
  fireEvent.change(screen.getByTestId("memory-body"), {
    target: { value: "English" },
  })
  await click(screen.getByTestId("memory-save"))
  expect(call).toHaveBeenCalledWith("memory.save", {
    scope: "bot",
    agentProfileId: "Ada",
    title: memory.title,
    body: "English",
    category: "preference",
    id: memory.id,
  })
  await click(screen.getByTestId("memory-forget-note"))
  expect(call).toHaveBeenCalledWith("memory.forget", { id: memory.id })
  act(() => stores.thread.set(() => [{ ...thread, workspaceId: "project" }]))
  await click(screen.getByRole("button", { name: en.memory.undo }))
  expect(call).toHaveBeenCalledWith("memory.restore", { id: memory.id })
})

it("makes forgotten entries restorable and confirms permanent deletion", async () => {
  const { show, call, stores } = botHome()
  stores.memories.set(() => [
    { ...memory, status: "forgotten", forgottenAt: createdAt },
  ])
  show()
  expect(screen.queryByText(memory.title)).toBeNull()
  await click(screen.getByTestId("memory-forgotten"))
  await click(screen.getByText(en.memory.restore))
  expect(call).toHaveBeenCalledWith("memory.restore", { id: memory.id })
  await click(screen.getByText(en.memory.delete))
  expect(call).not.toHaveBeenCalledWith("memory.delete", expect.anything())
  await click(within(screen.getByRole("dialog")).getByText(en.memory.delete))
  expect(call).toHaveBeenCalledWith("memory.delete", { id: memory.id })
})

it("checks now, dismisses and starts only open suggestions for this Bot", async () => {
  const { show, call, stores } = botHome()
  const suggestion = {
    id: "one",
    agentProfileId: "Ada",
    title: "Review PR",
    why: "Tests failed",
    ask: "Check results",
    targetWorkspaceId: "project",
    status: "open" as const,
    dedupKey: "one",
    createdAt,
  }
  stores.botSuggestions.set(() => [
    suggestion,
    { ...suggestion, id: "two", title: "Review tests" },
    { ...suggestion, id: "other", agentProfileId: "Bo" },
    { ...suggestion, id: "closed", status: "started" },
  ])
  show()
  screen.getByText(suggestion.title)
  within(screen.getByTestId("bot-suggestion-one")).getByText("Lab")
  await click(screen.getByTestId("bot-checkin-run-now"))
  expect(call).toHaveBeenCalledWith("bot.checkIn.runNow", { agentId: "Ada" })
  act(() =>
    stores.botCheckIns.set(() => [
      {
        agentProfileId: "Ada",
        lastStatus: "completed",
        lastCheckedAt: createdAt,
        updatedAt: createdAt,
      },
    ]),
  )
  screen.getByText(en.botSuggestions.completed, { exact: false })
  await click(screen.getByTestId("bot-suggestion-dismiss-two"))
  expect(call).toHaveBeenCalledWith("bot.suggestions.dismiss", {
    suggestionId: "two",
  })
  call.mockResolvedValueOnce({ suggestion, channelId: "ch", threadId: "side" })
  await click(screen.getByTestId("bot-suggestion-start-one"))
  expect(call).toHaveBeenCalledWith("bot.suggestions.start", {
    suggestionId: "one",
  })
  expect(screen.getByRole("status").textContent).toContain('"threadId":"side"')
})
