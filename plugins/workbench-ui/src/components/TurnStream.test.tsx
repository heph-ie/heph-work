/** @vitest-environment jsdom */
import type { DelegatedTask, Message, Turn } from "@heph/protocol"
import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
  within,
} from "@testing-library/react"
import { Profiler } from "react"
import { afterEach, expect, it, vi } from "vitest"
import { AppProvider } from "../app-context.js"
import { createClientKernel } from "../client-kernel.js"
import { DaemonRpcClient } from "../rpc-client.js"
import { createWorkbenchStores } from "../stores.js"
import { ChatComposer } from "./ChatComposer.js"
import { StreamViewport } from "./StreamViewport.js"
import { TurnStream } from "./TurnStream.js"

const createdAt = "2026-12-29T12:00:00Z"
function message(sequence: number, author: string, body: string): Message {
  const person = author === "human" || author === "system"
  return {
    id: `m${sequence}`,
    sequence,
    threadId: "parent",
    createdAt,
    authorType: person ? author : "agent",
    authorLabel: author,
    agentProfileId: person ? undefined : author,
    body,
    hopCount: 0,
  }
}
const turn: Turn = {
  id: "turn",
  threadId: "parent",
  memberSessionId: "session",
  agentProfileId: "Ada",
  triggerMessageId: "m1",
  triggerSequence: 1,
  status: "completed",
  handedOff: false,
  createdAt,
}
function setup(kind: "channel" | "dm" = "channel") {
  const stores = createWorkbenchStores()
  const client = new DaemonRpcClient({
    endpoint: { url: "http://localhost", token: "test" },
  })
  const call = vi.spyOn(client, "call").mockResolvedValue([])
  stores.agent.set(() =>
    ["Ada", "Bo"].map((name) => ({
      id: name,
      kind: "role",
      name,
      providerId: "codex",
      createdAt,
      permissionPolicy: "ask",
    })),
  )
  stores.channel.set(() => [
    {
      id: "room",
      kind,
      workspaceId: "ws",
      leadAgentId: "Ada",
      name: "Lab",
      memberAgentIds: kind === "dm" ? ["Ada"] : ["Ada", "Bo"],
      maxAutoHops: 5,
    },
  ])
  stores.thread.set(() => [
    { id: "parent", channelId: "room", workspaceId: "ws", createdAt },
  ])
  const show = (
    composer = false,
    ui?: ReturnType<typeof createClientKernel>["ui"],
  ) =>
    render(
      <AppProvider client={client} stores={stores} initialLocale="en" ui={ui}>
        <StreamViewport>
          {(overlay) => (
            <TurnStream
              jumpTarget={overlay}
              compact
              threadId="parent"
              channelId="room"
              workspaceId="ws"
              worktreePath="/repo"
            />
          )}
        </StreamViewport>
        {composer && (
          <ChatComposer
            threadId="parent"
            workspaceId="ws"
            memberAgentIds={["Ada"]}
          />
        )}
        {composer && (
          <ChatComposer
            threadId="other"
            workspaceId="ws"
            memberAgentIds={["Bo"]}
            isSubagent
          />
        )}
      </AppProvider>,
    )
  return { stores, show, call, client }
}
afterEach(() => {
  cleanup()
  localStorage.clear()
  vi.restoreAllMocks()
})

it("renders whole engine labels and resolves explicit role mentions by ID before names", () => {
  const { stores, show } = setup()
  stores.agent.set((agents) => [
    ...agents,
    { ...agents[0], id: "short", name: "claude" },
    { ...agents[0], id: "collision", name: "Claude Code" },
    { ...agents[0], id: "reviewer", name: "Code Reviewer" },
  ])
  stores.message.set(() => [
    {
      ...message(
        1,
        "human",
        "让 @claude code 对代码进行详细的分析 @Ada @Code Reviewer",
      ),
      delegationTargets: [
        { kind: "engine", providerId: "claude-code", label: "Claude Code" },
        { kind: "agent", agentProfileId: "Bo", label: "Ada" },
      ],
    },
  ])
  show()
  const row = screen.getByTestId("human-msg-m1")
  const chip = row.querySelector('[data-mention-kind="engine"]')
  expect(chip?.querySelector("svg title")?.textContent).toBe("Claude Code")
  expect(chip?.lastChild?.textContent).toBe("Claude Code")
  expect(chip?.querySelector("img")).toBeNull()
  expect(within(row).getByAltText("Bo")).toBeTruthy()
  expect(within(row).getByAltText("Code Reviewer")).toBeTruthy()
})

it.each(["channel", "dm"] as const)(
  "deduplicates %s identity but keeps each article accessible across interruptions",
  (kind) => {
    const { stores, show } = setup(kind)
    stores.message.set(() => [
      message(1, "Ada", "One"),
      message(2, "Ada", "Two"),
      message(3, "system", "Intervention"),
      message(4, "Ada", "Three"),
      message(5, "human", "Again"),
      message(6, "Ada", "Four"),
    ])
    show()
    expect(screen.getAllByTestId("agent-avatar-badge")).toHaveLength(3)
    expect(screen.getAllByRole("article", { name: /Ada/ })).toHaveLength(4)
    const second = screen.getByTestId("agent-msg-m2")
    expect(within(second).queryByTestId("agent-avatar")).toBeNull()
    expect(
      second.closest<HTMLElement>("[data-entry-key]")?.style.marginTop,
    ).toBe("6px")
    expect(
      screen
        .getByTestId("agent-msg-m4")
        .closest<HTMLElement>("[data-entry-key]")?.style.marginTop,
    ).toBe("12px")
    if (kind === "channel")
      expect(second.getAttribute("aria-label")).toContain("Lead")
  },
)

it("keeps a full channel role and handoff for a new speaker and a subsequent live turn", () => {
  const { stores, show } = setup()
  stores.message.set(() => [
    message(1, "Ada", "Pass"),
    { ...message(2, "Bo", "Ready"), hopCount: 1 },
  ])
  stores.turn.set(() => [
    {
      ...turn,
      agentProfileId: "Bo",
      status: "running",
      triggerMessageId: undefined,
      triggerSequence: 2,
    },
  ])
  show()
  expect(screen.getByTestId("handoff-strip").textContent).toContain("Bo")
  expect(screen.getAllByRole("article", { name: /Bo.*Member/ })).toHaveLength(2)
  expect(screen.getAllByTestId("agent-avatar-badge")).toHaveLength(2)
})

it("treats ordinary system prose as text even when it looks like a fork or delegation", () => {
  const { stores, show } = setup()
  const plain = "Forked to thread example at turn sample"
  stores.message.set(() => [message(1, "system", plain)])
  show()
  expect(screen.getByText(plain)).toBeTruthy()
  expect(screen.queryByRole("button")).toBeNull()
})

it("places a plugin-owned card once at the original call between reads, including a late result", async () => {
  const { stores, show } = setup()
  const kernel = createClientKernel(stores)
  kernel.ctx.plugin((ctx) => {
    ctx.ui.register("messageRenderer", {
      id: "custom-read",
      match: { kind: "tool", name: "ReadCustom" },
      render(node, message) {
        const payload = message.card?.payload as {
          status: string
          resultDetail: string
        }
        node.textContent = `Custom ${payload.status} ${payload.resultDetail}`
        return () => node.replaceChildren()
      },
    })
  })
  await kernel.start()
  try {
    stores.turn.set(() => [turn])
    stores.turnEvent.set(() =>
      [
        { title: "Read", rawInput: { path: "first.ts" }, status: "completed" },
        { title: "ReadCustom", toolCallId: "custom" },
        { title: "Read", rawInput: { path: "last.ts" }, status: "completed" },
        { toolCallId: "custom", summary: "done" },
      ].map((payload, i) => ({
        id: String(i),
        sequence: i + 1,
        turnId: turn.id,
        createdAt,
        kind: i === 3 ? ("tool_result" as const) : ("tool_call" as const),
        payload,
      })),
    )
    const view = show(false, kernel.ui)
    expect(screen.getAllByText("Custom completed done")).toHaveLength(1)
    expect(screen.getByTestId("turn-turn").textContent).toMatch(
      /first\.ts.*Custom completed done.*last\.ts/,
    )
    view.unmount()
  } finally {
    await kernel.dispose()
  }
})

it("fills only the target composer without posting or losing unsent work and retries as a new turn with the attachments", async () => {
  const { stores, show, call } = setup()
  const original = {
    ...message(1, "human", "First line\nSecond line"),
    artifactIds: ["image"],
  }
  stores.message.set(() => [original])
  show(true)
  const [parent, child] = screen.getAllByTestId(
    "composer-input",
  ) as HTMLInputElement[]
  fireEvent.change(parent, { target: { value: "Draft" } })
  fireEvent.change(child, { target: { value: "Other child" } })
  const row = within(screen.getByTestId("human-msg-m1"))
  fireEvent.click(row.getByRole("button", { name: "Fill composer" }))
  expect(parent.value).toBe("Draft\nFirst line\nSecond line")
  expect(child.value).toBe("Other child")
  expect(stores.message.getSnapshot()).toEqual([original])
  expect(
    call.mock.calls.some(([name]) => name === "channels.postHumanMessage"),
  ).toBe(false)
  await act(async () =>
    fireEvent.click(row.getByRole("button", { name: /Retry/ })),
  )
  expect(call).toHaveBeenCalledWith("channels.postHumanMessage", {
    threadId: "parent",
    body: original.body,
    deliveryMode: "auto",
    attachmentArtifactIds: ["image"],
  })
  expect(parent.value).toBe("Draft\nFirst line\nSecond line")
})

it("separates copying an answer from copying the prompt, sanitized work and final answer", async () => {
  const { stores, show } = setup()
  const copy = vi.fn(async (_text: string) => {})
  const original = Object.getOwnPropertyDescriptor(navigator, "clipboard")
  Object.defineProperty(navigator, "clipboard", {
    value: { writeText: copy },
    configurable: true,
  })
  try {
    stores.message.set(() => [
      message(1, "human", "Investigate"),
      message(2, "Ada", "Fixed it"),
    ])
    stores.turn.set(() => [turn])
    stores.turnEvent.set(() => [
      {
        id: "tool",
        turnId: "turn",
        kind: "tool_call",
        sequence: 1,
        createdAt,
        payload: {
          title: "Bash",
          toolCallId: "tc",
          rawInput: { command: "pnpm test", token: "private-token" },
        },
      },
      {
        id: "result",
        turnId: "turn",
        kind: "tool_result",
        sequence: 2,
        createdAt,
        payload: { toolCallId: "tc", status: "completed", rawOutput: "ok" },
      },
    ])
    show()
    const row = within(screen.getByTestId("turn-turn"))
    await act(async () =>
      fireEvent.click(row.getByRole("button", { name: "Copy answer" })),
    )
    expect(copy.mock.calls[0][0]).toBe("Fixed it")
    await act(async () =>
      fireEvent.click(row.getByRole("button", { name: "Copy full turn" })),
    )
    expect(copy.mock.calls[1][0]).toMatch(
      /Investigate[\s\S]*pnpm test[\s\S]*Fixed it/,
    )
    expect(copy.mock.calls[1][0]).not.toContain("private-token")
    expect(row.getByRole("button", { name: "Fork" })).toBeTruthy()
  } finally {
    if (original) Object.defineProperty(navigator, "clipboard", original)
    else Reflect.deleteProperty(navigator, "clipboard")
  }
})

it("keeps checkpoints in the inspector and approved tools together across hidden ledger entries", () => {
  const { stores, show } = setup()
  stores.turn.set(() => [turn])
  stores.artifact.set(() => [
    {
      id: "artifact",
      threadId: "parent",
      workspaceId: "ws",
      turnId: "turn",
      kind: "git-checkpoint",
      uri: "git:commit:sha",
      label: "cp",
      createdAt,
    },
  ])
  const at = (n: number) => `2026-12-29T12:00:0${n}Z`
  stores.gate.set(() =>
    [1, 2].map((n) => ({
      id: `g${n}`,
      threadId: "parent",
      workspaceId: "ws",
      turnId: "turn",
      kind: "permission",
      status: "resolved",
      title: "Bash",
      createdAt: at(n),
      resolvedAt: at(n + 1),
      payload: { toolCallId: `t${n}` },
      resolution: { outcome: "approved" },
    })),
  )
  stores.turnEvent.set(() =>
    [1, 2, 3].map((n) => ({
      id: `e${n}`,
      turnId: "turn",
      sequence: n,
      createdAt: at(n),
      kind: "tool_call",
      payload: { toolCallId: `t${n}`, title: "Bash", status: "completed" },
    })),
  )
  stores.message.set(() => [
    message(1, "human", "Start"),
    {
      ...message(2, "system", "Gate one"),
      authorType: "gate_resolution",
      createdAt: at(2),
    },
    {
      ...message(3, "system", "Gate two"),
      notice: {
        kind: "gate_resolved",
        gateId: "g2",
        gateKind: "permission",
        outcome: "approved",
      },
      createdAt: at(3),
    },
    message(4, "Ada", "Done"),
  ])
  const { container } = show()
  expect(container.querySelectorAll("[data-entry-key]")).toHaveLength(2)
  expect(screen.queryByTestId("checkpoint-revert-button")).toBeNull()
  const trace = screen.getByTestId("tool-trace-turn")
  for (const n of [1, 2]) {
    const row = within(trace).getByTestId(`tool-trace-item-t${n}`)
    expect(within(row).getByText("Approved")).toBeTruthy()
  }
})

function task(id: string): DelegatedTask {
  return {
    id,
    workspaceId: "ws",
    parentThreadId: "parent",
    parentTurnId: "turn",
    childThreadId: `child-${id}`,
    title: `Review ${id}`,
    targetAgentProfileId: "Bo",
    prompt: "Check",
    status: "running",
    permissionPolicy: "ask",
    isolation: "shared",
    mode: "async",
    completionWake: "always",
    handoffVersion: 1,
    createdAt,
    updatedAt: createdAt,
  }
}

function started(sequence: number, taskId: string): Message {
  return {
    ...message(sequence, "system", "Raw notice"),
    notice: {
      kind: "delegation_started",
      taskId,
      childThreadId: `child-${taskId}`,
      title: `Started ${taskId}`,
      targetAgentProfileId: "Bo",
      targetAgentName: "Bo",
      isolation: "shared",
    },
  }
}

it("labels detached engines from the profile even without the parent notice", () => {
  const { stores, show } = setup()
  const engine = "engine-ws-codex.ask"
  stores.agent.set((roles) => [
    ...roles,
    {
      id: engine,
      kind: "engine",
      name: "Codex",
      providerId: "codex",
      workspaceId: "ws",
      permissionPolicy: "ask",
      createdAt,
    },
  ])
  stores.turn.set(() => [
    { ...turn, agentProfileId: engine, status: "running" },
  ])
  show()
  const article = screen.getByRole("article", { name: /Codex/ })
  expect(article.querySelector("svg title")?.textContent).toBe("Codex")
  expect(article.querySelector('[data-avatar-kind="engine"]')).toBeTruthy()
})

function stack(parentTurnId?: string) {
  const matches = screen
    .getAllByTestId("delegated-task-stack")
    .filter((element) => element.dataset.parentTurnId === parentTurnId)
  expect(matches).toHaveLength(1)
  return matches[0]
}

function laterTurn(sequence: number): Turn {
  return {
    ...turn,
    id: "later",
    triggerSequence: sequence,
    triggerMessageId: `m${sequence}`,
  }
}

it("places each pair of delegated tasks directly below its own reply", () => {
  const { stores, show } = setup()
  stores.message.set(() => [
    message(1, "human", "First"),
    message(2, "Ada", "First reply"),
    started(3, "a"),
    message(4, "human", "Second"),
    message(5, "Ada", "Second reply"),
    started(6, "c"),
  ])
  stores.turn.set(() => [turn, laterTurn(4)])
  stores.delegatedTask.set(() => [
    { ...task("a"), status: "completed" },
    { ...task("b"), status: "completed" },
    { ...task("c"), parentTurnId: "later" },
    { ...task("d"), parentTurnId: "later" },
  ])
  show()
  expect(screen.getAllByTestId("delegated-task-stack")).toHaveLength(2)
  for (const [id, a, b] of [
    ["turn", "a", "b"],
    ["later", "c", "d"],
  ]) {
    const roster = stack(id)
    const entry = screen.getByTestId(`turn-${id}`).closest("[data-entry-key]")
    expect(entry?.nextElementSibling?.contains(roster)).toBe(true)
    expect(within(roster).getAllByRole("listitem")).toHaveLength(2)
    expect(within(roster).getByTestId(`delegated-task-row-${a}`)).toBeTruthy()
    expect(within(roster).getByTestId(`delegated-task-row-${b}`)).toBeTruthy()
  }
  expect(screen.queryByText(/Started [ac]/)).toBeNull()
})

it("surfaces only live work from hidden turns until earlier history loads", () => {
  const { stores, show } = setup()
  stores.message.set(() => [
    ...Array.from({ length: 100 }, (_, i) =>
      message(i + 1, i % 2 ? "Ada" : "human", `Entry ${i + 1}`),
    ),
    started(101, "old"),
    started(102, "live"),
  ])
  stores.turn.set(() => [turn, laterTurn(99)])
  stores.delegatedTask.set(() => [
    { ...task("old"), status: "completed" },
    task("live"),
    { ...task("new"), parentTurnId: "later" },
  ])
  show()
  expect(screen.queryByTestId("turn-turn")).toBeNull()
  expect(screen.queryByText("Review old")).toBeNull()
  expect(screen.queryByText(/Started old/)).toBeNull()
  expect(screen.getByText("Review live")).toBeTruthy()
  expect(screen.queryByText(/Started live/)).toBeNull()
  expect(within(stack("later")).getAllByRole("listitem")).toHaveLength(1)
  expect(within(stack("later")).getByText("Review new")).toBeTruthy()
  fireEvent.click(screen.getByRole("button", { name: "Load earlier" }))
  expect(within(stack(turn.id)).getByText("Review old")).toBeTruthy()
  expect(within(stack(turn.id)).getByText("Review live")).toBeTruthy()
  expect(screen.queryByText(/Started old/)).toBeNull()
  expect(screen.getAllByTestId("delegated-task-stack")).toHaveLength(2)
})

it("keeps providers with their parent, separates orphan work and preserves replies triggered by hidden notices", () => {
  const { stores, show } = setup()
  const managed = task("test")
  stores.thread.set((prev) => [
    ...prev,
    {
      id: "legacy",
      title: "Existing checkout",
      channelId: "room",
      parentThreadId: "parent",
      workspaceId: "ws",
      createdAt,
    },
    {
      id: managed.childThreadId,
      relationshipToParent: "subagent",
      channelId: "room",
      parentThreadId: "parent",
      workspaceId: "ws",
      createdAt,
    },
  ])
  stores.delegatedTask.set(() => [
    managed,
    { ...task("next"), parentTurnId: "after" },
    { ...task("missing"), parentTurnId: "absent" },
    { ...task("unscoped"), parentTurnId: undefined },
  ])
  stores.message.set(() => [
    message(1, "human", "Run tests"),
    message(2, "Ada", "Delegating"),
    started(3, "test"),
    started(4, "test-elsewhere"),
    {
      ...message(5, "system", "Raw question"),
      notice: {
        kind: "delegation_question",
        taskId: "test",
        childThreadId: managed.childThreadId,
        questionId: "question",
        title: "Review question",
      },
    },
    {
      ...message(6, "system", "Raw summary"),
      notice: {
        kind: "delegation_settled",
        taskId: "test",
        childThreadId: managed.childThreadId,
        title: "Settled",
        status: "completed",
        summary: "Tests passed",
      },
    },
  ])
  stores.turn.set(() => [
    turn,
    {
      ...turn,
      id: "after",
      status: "running",
      triggerSequence: 3,
      triggerMessageId: "m3",
    },
  ])
  stores.turnEvent.set(() => [
    {
      turnId: turn.id,
      sequence: 1,
      kind: "tool_call",
      id: "provider",
      createdAt,
      payload: {
        title: "Agent",
        toolCallId: "tool",
        providerSubagent: {
          id: "turn:tool",
          parentThreadId: "parent",
          parentTurnId: turn.id,
          origin: "provider",
          status: "running",
          title: "Native search",
          startedAt: createdAt,
          updatedAt: createdAt,
        },
      },
    },
  ])
  show()
  const roster = stack(turn.id)
  expect(within(roster).getAllByRole("listitem")).toHaveLength(2)
  expect(within(stack("after")).getByText("Review next")).toBeTruthy()
  const fallback = within(stack())
  expect(fallback.getByText("Review missing")).toBeTruthy()
  expect(fallback.getByText("Review unscoped")).toBeTruthy()
  expect(within(roster).getByText("Review test")).toBeTruthy()
  expect(fallback.getByText("Existing checkout")).toBeTruthy()
  expect(within(roster).getByText("Native search")).toBeTruthy()
  expect(screen.queryByTestId("tool-trace-turn")).toBeNull()
  expect(document.querySelector('[data-entry-key="m3"]')).toBeNull()
  expect(screen.getByTestId("turn-after")).toBeTruthy()
  expect(screen.getByText(/Started test-elsewhere/)).toBeTruthy()
  expect(screen.queryByText(/Review question/)).toBeNull()
  expect(screen.queryByText("Tests passed")).toBeNull()
  act(() =>
    stores.delegatedTask.set(() => [{ ...managed, detachedAt: createdAt }]),
  )
  expect(document.querySelector('[data-entry-key="m3"]')).toBeNull()
})

it("collapses the parent roster on returning from a detached child", () => {
  const { stores, client } = setup()
  const tasks = ["a", "b", "c", "d", "e"].map((id) => ({
    ...task(id),
    status: "completed" as const,
  }))
  stores.delegatedTask.set(() => tasks)
  stores.turn.set(() => [turn])
  stores.message.set(() => [message(1, "human", "Go")])
  const view = (threadId: string) => (
    <AppProvider stores={stores} client={client} initialLocale="en">
      <TurnStream threadId={threadId} channelId="room" workspaceId="ws" />
    </AppProvider>
  )
  const { rerender } = render(view("parent"))
  const summary = () => screen.getByTestId("delegation-roster-summary")
  fireEvent.click(summary())
  expect(summary().getAttribute("aria-expanded")).toBe("true")
  act(() => stores.delegatedTask.set(() => tasks.slice(1)))
  rerender(view(tasks[0].childThreadId))
  expect(screen.queryByTestId("delegation-roster-summary")).toBeNull()
  rerender(view("parent"))
  expect(summary().getAttribute("aria-expanded")).toBe("false")
  fireEvent.click(summary())
  expect(
    within(screen.getByTestId("delegated-task-stack")).getAllByRole("listitem"),
  ).toHaveLength(4)
})

it("preserves independent expansion across new turns and keeps notices hidden on collapse", () => {
  const { stores, client } = setup()
  const tasks = ["a", "b", "c", "d"].map(task)
  stores.delegatedTask.set(() => tasks)
  stores.message.set(() => [
    message(1, "human", "Go"),
    message(2, "Ada", "On it"),
    ...tasks.map((task, i) => started(i + 3, task.id)),
  ])
  stores.turn.set(() => [turn])
  const duplicates: string[] = []
  render(
    <AppProvider stores={stores} client={client} initialLocale="en">
      <Profiler
        id="roster"
        onRender={() => {
          for (const task of tasks) {
            if (
              screen.queryByTestId(`delegated-task-row-${task.id}`) &&
              screen.queryByText(new RegExp(`Started ${task.id}`))
            )
              duplicates.push(task.id)
          }
        }}
      >
        <TurnStream threadId="parent" channelId="room" workspaceId="ws" />
      </Profiler>
    </AppProvider>,
  )
  expect(screen.queryByText(/Started d/)).toBeNull()
  expect(screen.queryByText(/Started a/)).toBeNull()
  fireEvent.click(screen.getByRole("button", { name: "Show all 4" }))
  expect(screen.queryByText(/Started d/)).toBeNull()
  act(() => {
    stores.turn.set((previous) => [...previous, laterTurn(6)])
    stores.delegatedTask.set((previous) => [
      ...previous,
      ...["e", "f", "g", "h"].map((id) => ({
        ...task(id),
        parentTurnId: "later",
      })),
    ])
  })
  const header = within(stack(turn.id)).getByTestId("delegation-roster-summary")
  const later = within(stack("later")).getByTestId("delegation-roster-summary")
  expect(later.getAttribute("aria-expanded")).toBe("false")
  fireEvent.click(later)
  expect(header.getAttribute("aria-expanded")).toBe("true")
  expect(screen.queryByText(/Started d/)).toBeNull()
  act(() =>
    stores.delegatedTask.set((previous) =>
      previous.map((task) => ({ ...task, status: "completed" })),
    ),
  )
  expect(within(stack(turn.id)).getAllByRole("listitem")).toHaveLength(4)
  fireEvent.click(header)
  expect(later.getAttribute("aria-expanded")).toBe("true")
  expect(within(stack("later")).getAllByRole("listitem")).toHaveLength(4)
  expect(screen.queryByText(/Started d/)).toBeNull()
  expect(screen.queryByText(/Started a/)).toBeNull()
  expect(duplicates).toEqual([])
})

it("keeps only the recent history and preserves a live reply's identity through streaming and canonical settlement", async () => {
  const { stores, show } = setup()
  stores.message.set(() =>
    Array.from({ length: 1000 }, (_, i) =>
      message(i + 1, i % 2 ? "Ada" : "human", `Entry ${i + 1}`),
    ),
  )
  const { container } = show()
  const viewport = screen.getByTestId("stream-viewport")
  Object.defineProperties(viewport, {
    scrollHeight: { value: 1500 },
    clientHeight: { value: 500 },
  })
  const count = () => container.querySelectorAll("[data-entry-key]").length
  expect(count()).toBe(80)
  expect(screen.queryByText("Entry 920")).toBeNull()
  expect(screen.getByText("Entry 921")).toBeTruthy()
  fireEvent.click(screen.getByRole("button", { name: "Load earlier" }))
  expect(count()).toBe(160)
  expect(screen.getByText("Entry 920")).toBeTruthy()
  act(() => {
    stores.message.set((prev) => [
      ...prev,
      message(1001, "human", "Another question"),
    ])
    stores.turn.set(() => [
      {
        ...turn,
        status: "running",
        triggerSequence: 1001,
        triggerMessageId: "m1001",
      },
    ])
  })
  const pill = await screen.findByTestId("jump-to-bottom")
  expect(pill.textContent).toBe("1 new reply")
  act(() =>
    stores.turnEvent.set(() =>
      Array.from({ length: 20 }, (_, i) => ({
        id: `chunk-${i}`,
        turnId: "turn",
        sequence: i,
        kind: "text_delta",
        payload: { text: "." },
        createdAt,
      })),
    ),
  )
  expect(pill.textContent).toBe("1 new reply")
  act(() => {
    stores.message.set((prev) => [...prev, message(1002, "Ada", "Done")])
    stores.turn.set((prev) => prev.map((t) => ({ ...t, status: "completed" })))
  })
  expect(pill.textContent).toBe("1 new reply")
  fireEvent.click(pill)
  expect(count()).toBe(80)
  expect(screen.getByText(".".repeat(20))).toBeTruthy()
})

it("hides only silent manual compaction and leaves the next reply with its own turn", () => {
  const { stores, show } = setup("dm")
  stores.message.set(() => [
    message(1, "human", "/compact"),
    {
      ...message(2, "system", ""),
      rootRequestId: "m1",
      notice: {
        kind: "context_compacted",
        trigger: "manual",
        command: "/compact",
      },
    },
    message(3, "human", "Continue"),
    message(4, "Ada", "Continuing"),
  ])
  stores.turn.set(() => [
    { ...turn, completedReply: "" },
    {
      ...turn,
      id: "next",
      triggerSequence: 3,
      triggerMessageId: "m3",
      completedReply: "Continuing",
    },
  ])
  show()
  expect(
    screen
      .getByTestId("human-msg-m1")
      .querySelector('[data-slash-command="compact"]')?.textContent,
  ).toBe("/compact")
  expect(screen.getByTestId("compaction-notice-m2").textContent).toContain(
    "Context compacted",
  )
  expect(screen.queryByTestId("turn-turn")).toBeNull()
  expect(screen.getByTestId("turn-next").textContent).toContain("Continuing")
  act(() =>
    stores.turnEvent.set(() => [
      {
        id: "tool",
        turnId: "turn",
        sequence: 1,
        kind: "tool_call",
        createdAt,
        payload: { title: "Bash", toolCallId: "tc" },
      },
    ]),
  )
  expect(screen.getByTestId("turn-turn")).toBeTruthy()
  expect(screen.getByTestId("turn-next").textContent).toContain("Continuing")
})

it("preserves a provider reply to /compact and an unrelated empty turn", () => {
  const { stores, show } = setup("dm")
  stores.message.set(() => [
    message(1, "human", "/compact keep tests"),
    { ...message(2, "Ada", "Retained tests"), rootRequestId: "m1" },
    {
      ...message(3, "system", ""),
      rootRequestId: "m1",
      notice: {
        kind: "context_compacted",
        trigger: "manual",
        command: "/compact",
      },
    },
    message(4, "human", "Continue"),
  ])
  stores.turn.set(() => [
    { ...turn, completedReply: "Retained tests" },
    {
      ...turn,
      id: "other",
      triggerSequence: 4,
      triggerMessageId: "m4",
      completedReply: "",
    },
  ])
  show()
  expect(screen.getByTestId("turn-turn").textContent).toContain(
    "Retained tests",
  )
  expect(screen.getByTestId("turn-other")).toBeTruthy()
})

it("replaces running /compact progress with the manual notice without a ghost reply", () => {
  const { stores, show } = setup("dm")
  stores.message.set(() => [message(1, "human", "/compact keep tests")])
  stores.turn.set(() => [{ ...turn, status: "running" }])
  show()
  expect(screen.getByTestId("human-msg-m1").textContent).toContain("/compact")
  expect(screen.getByTestId("compaction-progress").textContent).toBe(
    "Compacting context…",
  )
  expect(screen.queryByTestId("turn-turn")).toBeNull()
  act(() =>
    stores.message.set((prev) => [
      ...prev,
      {
        ...message(2, "system", ""),
        rootRequestId: "m1",
        notice: {
          kind: "context_compacted",
          trigger: "manual",
          command: "/compact",
        },
      },
    ]),
  )
  expect(screen.queryByTestId("compaction-progress")).toBeNull()
  expect(screen.getByTestId("compaction-notice-m2")).toBeTruthy()
  act(() => stores.turn.set(() => [{ ...turn, completedReply: "" }]))
  expect(screen.queryByTestId("turn-turn")).toBeNull()
  expect(screen.getByTestId("compaction-notice-m2")).toBeTruthy()
})

it("styles advertised leading commands and copies the raw prompt", async () => {
  const { stores, show, call } = setup()
  const body = "/compact **retain** @Ada"
  call.mockImplementation(async (method) => {
    if (method === "acp.getSessionMeta")
      return {
        availableCommands: ["/compact", "Users", "etc"].map((name) => ({
          name,
        })),
      }
    if (method === "skills.list") return [{ name: "review" }]
    if (method === "mcp.list") return [{ id: "docs" }]
    return []
  })
  stores.message.set(() =>
    [
      body,
      "/review",
      "/mcp:docs",
      "/Users/foo/bar",
      "/etc/hosts",
      "See /compact",
      "/unknown",
      "/compact/foo",
    ].map((text, index) => message(index + 1, "human", text)),
  )
  const copy = vi.fn()
  const original = Object.getOwnPropertyDescriptor(navigator, "clipboard")
  Object.defineProperty(navigator, "clipboard", {
    value: { writeText: copy },
    configurable: true,
  })
  try {
    const { container } = show(true)
    await screen.findByText("/compact", { selector: "[data-slash-command]" })
    const pills = container.querySelectorAll("[data-slash-command]")
    expect(Array.from(pills, (p) => p.textContent)).toEqual([
      "/compact",
      "/review",
      "/mcp:docs",
    ])
    expect(pills[0].classList.contains("bg-accent-soft")).toBe(true)
    expect(pills[1].classList.contains("bg-status-warn")).toBe(true)
    expect(pills[2].classList.contains("bg-status-done")).toBe(true)
    expect(pills[2].querySelector("svg")).toBeTruthy()
    const row = screen.getByTestId("human-msg-m1")
    expect(row.textContent).toContain("/compact retain Ada")
    await act(async () =>
      fireEvent.click(within(row).getByRole("button", { name: "Copy" })),
    )
    expect(copy).toHaveBeenCalledWith(body)
  } finally {
    if (original) Object.defineProperty(navigator, "clipboard", original)
    else Reflect.deleteProperty(navigator, "clipboard")
  }
})
