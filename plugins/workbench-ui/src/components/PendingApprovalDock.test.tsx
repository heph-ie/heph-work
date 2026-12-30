/** @vitest-environment jsdom */

import type {
  DecisionGate,
  DelegatedQuestion,
  DelegatedTask,
} from "@heph/protocol"
import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
  within,
} from "@testing-library/react"
import { afterEach, expect, it, vi } from "vitest"
import { AppProvider } from "../app-context.js"
import type { DaemonRpcClient } from "../rpc-client.js"
import { createWorkbenchStores } from "../stores.js"
import { PendingApprovalDock } from "./PendingApprovalDock.js"

afterEach(() => {
  cleanup()
  window.localStorage.clear()
})

const createdAt = "2026-12-25T01:00:00.000Z"
const workspaceId = "ws"
const channelId = "room"
const task: DelegatedTask = {
  workspaceId,
  createdAt,
  updatedAt: createdAt,
  id: "job",
  parentThreadId: "parent",
  childThreadId: "child",
  targetAgentProfileId: "worker",
  title: "Child",
  prompt: "Run tests",
  isolation: "shared",
  mode: "async",
  status: "running",
  completionWake: "always",
  permissionPolicy: "ask",
  handoffVersion: 1,
}
const command = "printf 'two  spaces'\npnpm test -- --reporter verbose"
const permission: DecisionGate = {
  workspaceId,
  createdAt,
  id: "perm",
  threadId: "grandchild",
  turnId: "turn",
  kind: "permission",
  status: "pending",
  title: "Agent permission: Run tests",
  payload: {
    request: {
      intent: "execute",
      title: "Run tests",
      options: [
        { kind: "allow_once", optionId: "run", name: "Run" },
        { kind: "reject_once", optionId: "skip", name: "Skip" },
      ],
      raw: {
        toolCall: {
          locations: [{ path: "test/setup.ts" }, { path: "test/worktree.ts" }],
          rawInput: {
            env: "node",
            shell: "zsh",
            a: 1,
            b: 2,
            c: 3,
            d: 4,
            command,
            cwd: "/wt/checks/test",
          },
        },
      },
    },
  },
}
const decision: DecisionGate = {
  workspaceId,
  createdAt: "2026-12-25T01:01:00.000Z",
  id: "human",
  threadId: "parent",
  kind: "question",
  status: "pending",
  title: "Choose a target",
  payload: {
    question: "Where should we deploy?",
    options: [{ label: "Staging", value: "stage" }],
    context: { region: "eu" },
  },
}
const question: DelegatedQuestion = {
  workspaceId,
  createdAt,
  id: "peer",
  childThreadId: "child",
  taskId: "job",
  parentThreadId: "parent",
  status: "pending",
  question: "Which test setup?",
  options: [{ label: "Use timers", value: "timers" }],
}

function setup(
  gates: DecisionGate[],
  questions: DelegatedQuestion[] = [],
  locale: "en" | "zh-CN" = "en",
  threadId = "parent",
) {
  const stores = createWorkbenchStores()
  const call = vi.fn().mockResolvedValue({})
  stores.thread.set(() => [
    {
      workspaceId,
      channelId,
      createdAt,
      id: "parent",
      title: "Parent",
      activeAgentProfileId: "worker",
      repoPath: "/repo",
    },
    // The child task can arrive before its thread snapshot.
    {
      workspaceId,
      channelId,
      createdAt,
      id: "grandchild",
      parentThreadId: "child",
      title: "Grandchild",
      worktreeId: "tree",
    },
  ])
  stores.delegatedTask.set(() => [
    task,
    {
      ...task,
      id: "nested",
      parentThreadId: "child",
      childThreadId: "grandchild",
      title: "Grandchild",
      isolation: "worktree",
      worktreeId: "tree",
    },
  ])
  stores.worktree.set(() => [
    {
      id: "tree",
      workspaceId,
      createdAt,
      status: "active",
      repoPath: "/repo",
      path: "/wt/checks",
      branch: "wt/checks",
    },
  ])
  stores.turn.set(() => [
    {
      id: "turn",
      createdAt,
      threadId: "grandchild",
      agentProfileId: "runner",
      memberSessionId: "session",
      triggerSequence: 1,
      handedOff: false,
      status: "waiting_gate",
    },
  ])
  stores.agent.set(() => [
    {
      id: "runner",
      kind: "role",
      workspaceId,
      createdAt,
      providerId: "codex",
      name: "Tester",
      permissionPolicy: "ask",
    },
    {
      id: "worker",
      kind: "role",
      workspaceId,
      createdAt,
      providerId: "claude-code",
      name: "Writer",
      permissionPolicy: "ask",
    },
  ])
  stores.gate.set(() => gates)
  stores.delegatedQuestion.set(() => questions)
  render(
    <AppProvider
      client={{ call } as unknown as DaemonRpcClient}
      stores={stores}
      initialLocale={locale}
    >
      <PendingApprovalDock
        threadId={threadId}
        channelId={channelId}
        compact={threadId !== "parent"}
        includeDescendants={threadId === "parent"}
      />
    </AppProvider>,
  )
  return { stores, call }
}

it("focuses the oldest decision across descendants and identifies the requesting turn, resources and worktree", () => {
  setup([decision, permission], [question])
  expect(screen.getAllByTestId(/^approval-card-/)).toHaveLength(1)
  expect(screen.getByText("Parent → Child → Grandchild")).toBeTruthy()
  const source = within(screen.getByTestId("bubbled-gate-pill-perm"))
  expect(source.getByAltText("Tester")).toBeTruthy()
  const card = within(screen.getByTestId("approval-card-perm"))
  expect(card.getByText(command, { normalizer: (text) => text })).toBeTruthy()
  for (const value of [
    "test/setup.ts",
    "test/worktree.ts",
    "/wt/checks/test",
    "/wt/checks",
    "wt/checks",
    "This request only",
  ]) {
    expect(card.getByText(value)).toBeTruthy()
  }
  expect(screen.getByText("2 remaining")).toBeTruthy()
  expect(screen.getByText("Lead handling · you can reply")).toBeTruthy()
})

it("cycles by gate ID without resolving or counting peer questions, then drops settled gates on updates", async () => {
  const { stores, call } = setup([decision, permission], [question])
  const next = () =>
    fireEvent.click(screen.getByRole("button", { name: "Next" }))
  next()
  expect(screen.queryByTestId("approval-card-perm")).toBeNull()
  expect(screen.getByTestId("approval-card-human")).toBeTruthy()
  act(() => stores.gate.set(() => [permission, decision]))
  expect(screen.getByTestId("approval-card-human")).toBeTruthy()
  next()
  expect(screen.getByTestId("approval-card-perm")).toBeTruthy()
  expect(call).not.toHaveBeenCalled()
  act(() =>
    stores.gate.set(() => [{ ...permission, status: "cancelled" }, decision]),
  )
  expect(screen.getByText("1 remaining")).toBeTruthy()
  expect(screen.queryByRole("button", { name: "Next" })).toBeNull()
  act(() => stores.gate.set(() => [{ ...decision, status: "resolved" }]))
  expect(screen.queryByText(/remaining/)).toBeNull()
  expect(screen.queryByText("Needs you")).toBeNull()
  expect(screen.getByText("Questions")).toBeTruthy()
  await act(async () => fireEvent.click(screen.getByText("Use timers")))
  expect(call.mock.calls).toEqual([
    ["delegatedQuestion.resolve", { questionId: "peer", answer: "timers" }],
  ])
  act(() => stores.delegatedQuestion.set(() => []))
  expect(screen.queryByTestId("pending-approval-dock")).toBeNull()
})

it("answers human choices through gate.resolve and never presents approve/deny for a question", async () => {
  const { call } = setup([decision], [question])
  const card = within(screen.getByTestId("approval-card-human"))
  expect(card.getByText("Where should we deploy?")).toBeTruthy()
  expect(card.getByText(/region.*eu/s)).toBeTruthy()
  expect(card.queryByTestId("approval-approve")).toBeNull()
  expect(card.queryByTestId("approval-deny")).toBeNull()
  await act(async () =>
    fireEvent.click(card.getByRole("button", { name: "Staging" })),
  )
  expect(call.mock.calls).toEqual([
    [
      "gate.resolve",
      {
        gateId: "human",
        resolution: { outcome: "answered", optionIndex: 0, value: "stage" },
      },
    ],
  ])
})

it("keeps human and lead replies separate through IME confirmation and retries", async () => {
  const { call } = setup([decision], [question], "zh-CN")
  expect(screen.getByText("协同提问")).toBeTruthy()
  expect(screen.getByText("Lead 处理中（人类可介入）")).toBeTruthy()
  expect(screen.getByText("剩余 1 项")).toBeTruthy()
  const input = within(screen.getByTestId("approval-card-human")).getByRole(
    "textbox",
  )
  fireEvent.change(input, { target: { value: "  欧洲  " } })
  fireEvent.keyDown(input, { key: "Enter", isComposing: true })
  fireEvent.keyDown(input, { key: "Enter", keyCode: 229 })
  fireEvent.keyDown(input, { key: "Process" })
  expect(call).not.toHaveBeenCalled()
  call.mockRejectedValueOnce(new Error("offline"))
  await act(async () => fireEvent.keyDown(input, { key: "Enter" }))
  expect(screen.getByRole("alert").textContent).toContain("offline")
  expect((input as HTMLInputElement).value).toBe("  欧洲  ")
  await act(async () => fireEvent.keyDown(input, { key: "Enter" }))
  expect(call).toHaveBeenCalledTimes(2)
  expect(call).toHaveBeenLastCalledWith("gate.resolve", {
    gateId: "human",
    resolution: { outcome: "answered", value: "欧洲", note: "欧洲" },
  })
})

it("unlocks a still-pending gate after each RPC and keeps the reply available for retry", async () => {
  const { call } = setup([decision])
  const input = screen.getByRole("textbox") as HTMLInputElement
  fireEvent.change(input, { target: { value: "Europe" } })
  const rpc = Promise.withResolvers<DecisionGate>()
  call.mockReturnValueOnce(rpc.promise)
  fireEvent.keyDown(input, { key: "Enter" })
  expect(input.disabled).toBe(true)
  await act(async () => rpc.resolve(decision))
  expect(input.disabled).toBe(false)
  call.mockRejectedValueOnce(new Error("offline"))
  await act(async () => fireEvent.keyDown(input, { key: "Enter" }))
  expect(screen.getByRole("alert").textContent).toBe("offline")
  expect(input.disabled).toBe(false)
  expect(input.value).toBe("Europe")
  call.mockResolvedValueOnce({ ...decision, status: "resolved" })
  await act(async () => fireEvent.keyDown(input, { key: "Enter" }))
  expect(screen.queryByTestId("pending-approval-dock")).toBeNull()
})

it("ignores a late rejection after switching to the next pending gate", async () => {
  const { stores, call } = setup([decision, permission])
  const rpc = Promise.withResolvers<DecisionGate>()
  call.mockReturnValueOnce(rpc.promise)
  fireEvent.click(screen.getByTestId("approval-deny"))
  act(() => stores.gate.set(() => [decision]))
  const input = screen.getByRole("textbox") as HTMLInputElement
  fireEvent.change(input, { target: { value: "Europe" } })
  await act(async () => rpc.reject(new Error("stale error")))
  expect(screen.queryByRole("alert")).toBeNull()
  expect(input.disabled).toBe(false)
  expect(input.value).toBe("Europe")
})

it.each(["removed", "resolved", "cancelled"] as const)(
  "discards a %s gate's draft while retaining other pending replies",
  (status) => {
    const other = { ...decision, id: "other" }
    const { stores } = setup([decision, other])
    const input = () => screen.getByRole("textbox") as HTMLInputElement
    fireEvent.change(input(), { target: { value: "First reply" } })
    fireEvent.click(screen.getByTestId("approval-next"))
    fireEvent.change(input(), { target: { value: "Second reply" } })
    act(() =>
      stores.gate.set(() =>
        status === "removed" ? [other] : [{ ...decision, status }, other],
      ),
    )
    act(() => stores.gate.set(() => [decision, other]))
    expect(input().value).toBe("Second reply")
    fireEvent.click(screen.getByTestId("approval-next"))
    expect(input().value).toBe("")
  },
)

it("skips blank command fields and preserves the full shell input in the dock", () => {
  const script = "  echo 'x  y'\nprintf done\n"
  setup([
    {
      ...permission,
      payload: {
        command: " ",
        request: {
          raw: { toolCall: { rawInput: { cmd: script, cwd: "/repo" } } },
        },
      },
    },
  ])
  expect(screen.getByText(script, { normalizer: (text) => text })).toBeTruthy()
  expect(screen.getByText("Working directory")).toBeTruthy()
})

it("shows plugin identity and only the scope actually offered by the service", () => {
  const plugin = {
    ...permission,
    payload: {
      source: "plugin_tool",
      pluginId: "notes",
      toolName: "add_note",
      detail: "Save note",
      allowSessionOption: true,
    },
  }
  const { stores } = setup([plugin])
  expect(screen.getByText("notes · add_note")).toBeTruthy()
  expect(screen.getByText(/Once or for this session/)).toBeTruthy()
  expect(screen.getByTestId("approval-approve-session")).toBeTruthy()
  act(() =>
    stores.gate.set(() => [
      { ...plugin, payload: { ...plugin.payload, allowSessionOption: false } },
    ]),
  )
  expect(screen.getByText("This request only")).toBeTruthy()
  expect(screen.queryByTestId("approval-approve-session")).toBeNull()
})

it("labels persistent ACP permissions locally and submits only the exact offer", async () => {
  const options = [
    { kind: "allow_always", optionId: "save", name: "Allow once" },
    { kind: "reject_always", optionId: "block", name: "Reject once" },
  ]
  const { call } = setup([{ ...permission, payload: { request: { options } } }])
  expect(screen.queryByText("This request only")).toBeNull()
  expect(screen.queryByTestId("approval-approve")).toBeNull()
  expect(screen.queryByTestId("approval-deny")).toBeNull()
  expect(screen.getByRole("button", { name: "Always deny" })).toBeTruthy()
  await act(async () =>
    fireEvent.click(screen.getByRole("button", { name: "Always allow" })),
  )
  expect(call.mock.calls).toEqual([
    [
      "gate.resolve",
      {
        gateId: "perm",
        resolution: { outcome: "allow_always", optionId: "save" },
      },
    ],
  ])
})

it("offers only dismissal when ACP options are malformed", async () => {
  const { call } = setup([{ ...permission, payload: { request: {} } }])
  const card = within(screen.getByTestId("approval-card-perm"))
  expect(card.getAllByRole("button")).toHaveLength(1)
  call.mockResolvedValueOnce(true)
  await act(async () =>
    fireEvent.click(card.getByRole("button", { name: "Dismiss" })),
  )
  expect(call.mock.calls).toEqual([["gate.cancel", { gateId: "perm" }]])
})

it("keeps compact child scope interactive without leaking ancestor or descendant decisions", async () => {
  const { call } = setup([permission, decision], [question], "en", "child")
  expect(screen.queryByTestId(/^approval-card-/)).toBeNull()
  expect(screen.queryByText(/remaining/)).toBeNull()
  expect(screen.getByText("Lead handling · you can reply")).toBeTruthy()
  const input = screen.getByTestId("delegated-question-input-peer")
  fireEvent.change(input, { target: { value: " Real time " } })
  await act(async () => fireEvent.keyDown(input, { key: "Enter" }))
  expect(call.mock.calls).toEqual([
    ["delegatedQuestion.resolve", { questionId: "peer", answer: "Real time" }],
  ])
})

it("preserves unsent replies while stepping and submits the MCP option ID with its original index", async () => {
  const other = {
    ...decision,
    id: "next",
    payload: {
      question: "Which plan?",
      options: [{}, { id: "plan-b", label: "Plan B" }],
    },
  }
  const { call } = setup([decision, other])
  fireEvent.change(screen.getByRole("textbox"), { target: { value: "Draft" } })
  fireEvent.click(screen.getByTestId("approval-next"))
  expect((screen.getByRole("textbox") as HTMLInputElement).value).toBe("")
  call.mockResolvedValueOnce({ ...other, status: "resolved" })
  await act(async () =>
    fireEvent.click(screen.getByRole("button", { name: "Plan B" })),
  )
  expect(call.mock.calls).toEqual([
    [
      "gate.resolve",
      {
        gateId: "next",
        resolution: { outcome: "answered", value: "plan-b", optionIndex: 1 },
      },
    ],
  ])
  expect((screen.getByRole("textbox") as HTMLInputElement).value).toBe("Draft")
  expect(screen.getByText("1 remaining")).toBeTruthy()
})

it("ignores a late RPC response when the gate was cancelled in another window", async () => {
  const { call, stores } = setup([decision, permission])
  const rpc = Promise.withResolvers<DecisionGate>()
  call.mockReturnValueOnce(rpc.promise)
  fireEvent.click(screen.getByTestId("approval-deny"))
  expect(
    (screen.getByTestId("approval-next") as HTMLButtonElement).disabled,
  ).toBe(true)
  act(() =>
    stores.gate.set(() => [decision, { ...permission, status: "cancelled" }]),
  )
  fireEvent.change(screen.getByRole("textbox"), {
    target: { value: "Pending reply" },
  })
  await act(async () => rpc.resolve({ ...permission, status: "resolved" }))
  expect(
    stores.gate.getSnapshot().find((gate) => gate.id === "perm")?.status,
  ).toBe("cancelled")
  expect((screen.getByRole("textbox") as HTMLInputElement).value).toBe(
    "Pending reply",
  )
  call.mockResolvedValueOnce(true)
  await act(async () => fireEvent.click(screen.getByTestId("approval-cancel")))
  expect(call.mock.calls).toEqual([
    [
      "gate.resolve",
      {
        gateId: "perm",
        resolution: { outcome: "reject_once", optionId: "skip" },
      },
    ],
    ["gate.cancel", { gateId: "human" }],
  ])
  expect(screen.queryByTestId("pending-approval-dock")).toBeNull()
})

it("represents argv unambiguously and never claims a removed worktree is the writable root", () => {
  const { stores } = setup([
    {
      ...permission,
      payload: {
        cmd: ["bash", "-c", "echo 'foo bar'"],
        file_path: "file with spaces.ts",
      },
    },
  ])
  act(() => {
    stores.worktree.set((trees) =>
      trees.map((tree) => ({ ...tree, status: "removed" })),
    )
    stores.thread.set((threads) =>
      threads.map((thread) => ({ ...thread, repoPath: "/shared" })),
    )
  })
  expect(screen.getByText(`["bash","-c","echo 'foo bar'"]`)).toBeTruthy()
  expect(screen.getByText("file with spaces.ts")).toBeTruthy()
  expect(screen.queryByText("/wt/checks")).toBeNull()
  expect(screen.getByText("/shared")).toBeTruthy()
})
