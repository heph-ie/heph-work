/** @vitest-environment jsdom */
import type {
  DelegatedTask,
  ProviderSubagent,
  Turn,
  TurnEvent,
} from "@heph/protocol"
import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from "@testing-library/react"
import { afterEach, expect, it, vi } from "vitest"
import { AppProvider, useApp } from "../app-context.js"
import { createClientKernel } from "../client-kernel.js"
import { en } from "../i18n/en.js"
import { zhCN } from "../i18n/zh-CN.js"
import {
  classifyRunKind,
  resolveRunPresentation,
} from "../lib/delegation-roster.js"
import { Toaster } from "../primitives/Toaster.js"
import type { DaemonRpcClient } from "../rpc-client.js"
import { createWorkbenchStores } from "../stores.js"
import {
  DelegationRoster,
  type RosterInput,
  useDelegationRosters,
} from "./DelegationRoster.js"

afterEach(() => {
  cleanup()
  vi.restoreAllMocks()
  vi.useRealTimers()
})

const createdAt = "2026-12-25T13:00:00Z"
const workspaceId = "ws"
const channelId = "ch"
const parentThreadId = "parent"
function task(
  id: string,
  status: DelegatedTask["status"] = "running",
): DelegatedTask {
  return {
    id,
    childThreadId: `child-${id}`,
    title: `Task ${id}`,
    status,
    parentThreadId,
    workspaceId,
    targetAgentProfileId: "codex",
    prompt: "Private task instructions",
    isolation: "shared",
    mode: "async",
    completionWake: "always",
    permissionPolicy: "ask",
    handoffVersion: 1,
    createdAt,
    updatedAt: "2026-12-25T13:00:05Z",
  }
}
const provider: ProviderSubagent = {
  id: "audit",
  title: "Provider audit",
  parentThreadId,
  parentTurnId: "main",
  startedAt: createdAt,
  updatedAt: createdAt,
  status: "running",
}
const card = {
  threadId: "legacy",
  agentId: "codex",
  agentLabel: "Writer",
  title: "Legacy writer",
  workspaceId,
  channelId,
  status: "running" as const,
}
function Probe() {
  const { inspector, route, toast } = useApp()
  return (
    <>
      <output data-testid="inspector">{JSON.stringify(inspector)}</output>
      <output data-testid="route">{JSON.stringify(route)}</output>
      <Toaster controller={toast} />
    </>
  )
}
function Roster(input: RosterInput) {
  const { rosters } = useDelegationRosters(parentThreadId, input, [], 0)
  const roster = rosters.get(undefined)
  if (!roster) return null
  return (
    <DelegationRoster
      roster={roster}
      workspaceId={workspaceId}
      channelId={channelId}
    />
  )
}

function mount(
  tasks: DelegatedTask[],
  extra: RosterInput = {},
  stores = createWorkbenchStores(),
  call = vi.fn().mockResolvedValue({}),
) {
  const client = { call } as unknown as DaemonRpcClient
  const { ui } = createClientKernel(stores)
  const view = (next: DelegatedTask[], props: RosterInput) => (
    <AppProvider client={client} stores={stores} ui={ui} initialLocale="en">
      <Roster tasks={next} {...props} />
      <Probe />
    </AppProvider>
  )
  const { rerender } = render(view(tasks, extra))
  return {
    call,
    stores,
    ui,
    update: (next: DelegatedTask[], props = extra) =>
      rerender(view(next, props)),
  }
}
const rows = () => screen.queryAllByRole("listitem")
const row = (id: string) => screen.getByTestId(`delegated-task-row-${id}`)
const state = (id: string) =>
  JSON.parse(screen.getByTestId(id).textContent ?? "null")

it("shares one live clock across visible rows and freezes each elapsed duration on settlement", () => {
  vi.useFakeTimers()
  vi.setSystemTime(new Date("2026-12-25T13:01:03Z"))
  const timer = vi.spyOn(globalThis, "setInterval")
  const { update } = mount([task("a"), task("b"), task("c", "completed")])
  expect(timer.mock.calls.filter(([, delay]) => delay === 1000)).toHaveLength(1)
  expect(screen.getAllByText("1m 3s")).toHaveLength(2)
  act(() => vi.advanceTimersByTime(1000))
  expect(screen.getAllByText("1m 4s")).toHaveLength(2)
  expect(within(row("c")).getByText("5s")).toBeTruthy()
  update([task("a", "failed"), task("b", "completed")])
  expect(vi.getTimerCount()).toBe(0)
  expect(screen.getAllByText("5s")).toHaveLength(2)
})

it("shows only real controls on mixed rows and never invents a provider thread", () => {
  const stores = createWorkbenchStores()
  stores.agent.set(() => [
    {
      id: "codex",
      kind: "engine",
      name: "Codex",
      providerId: "codex",
      permissionPolicy: "ask",
      createdAt,
    },
  ])
  const { update } = mount([], {}, stores)
  expect(rows()).toHaveLength(0)
  update([task("single")])
  expect(rows()).toHaveLength(1)
  expect(row("single").querySelector("svg title")?.textContent).toBe("Codex")
  update([task("a")], { cards: [card], providers: [provider] })
  expect(rows()).toHaveLength(3)
  expect(screen.queryByRole("button", { name: /Show all/ })).toBeNull()
  expect(screen.getAllByRole("button", { name: /Detach/ })).toHaveLength(1)
  expect(screen.getAllByRole("button", { name: /Stop this/ })).toHaveLength(1)
  const parent = state("route")
  for (const name of ["Task a", en.openSubagent]) {
    fireEvent.click(within(row("a")).getByRole("button", { name }))
    expect(state("inspector")).toMatchObject({
      kind: "subagent",
      taskId: "a",
      childThreadId: "child-a",
      parentThreadId,
    })
    expect(state("route")).toEqual(parent)
  }
  const service = screen.getByTestId("provider-subagent-row-audit")
  fireEvent.click(
    within(service).getByRole("button", { name: en.openSubagent }),
  )
  expect(state("inspector")).toEqual({
    kind: "subagent",
    origin: "provider",
    provider,
    parentThreadId,
    title: provider.title,
    workspaceId,
    channelId,
  })
  fireEvent.click(
    within(screen.getByTestId("child-worktree-card-legacy")).getByRole(
      "button",
      { name: en.openInMain },
    ),
  )
  expect(state("route")).toEqual({
    kind: "channel",
    channelId,
    threadId: card.threadId,
  })
})

it("prioritizes human decisions, failures and running tasks over peer questions, with manual expansion surviving settlement", () => {
  const stores = createWorkbenchStores()
  const deep = { ...task("deep"), parentThreadId: "child-gate" }
  stores.delegatedTask.set(() => [deep])
  stores.gate.set(() => [
    {
      id: "g",
      kind: "permission",
      threadId: deep.childThreadId,
      workspaceId,
      status: "pending",
      title: "Run tests",
      payload: {},
      createdAt,
    },
  ])
  const tasks = [
    task("done", "completed"),
    task("peer", "waiting_question"),
    task("gate"),
  ]
  const props: RosterInput = {
    cards: [card],
    providers: [{ ...provider, status: "failed", summary: "Failed to review" }],
  }
  const { update } = mount(tasks, props, stores)
  const summary = screen.getByRole("button", { name: /5 runs/ })
  expect(summary.textContent).toContain("1 needs approval")
  expect(rows()).toHaveLength(3)
  expect(rows()[0].textContent).toContain("Task gate")
  expect(rows()[1].textContent).toContain("Failed to review")
  expect(rows()[2].textContent).toContain(card.title)
  fireEvent.click(screen.getByRole("button", { name: "Show all 5" }))
  expect(rows()).toHaveLength(5)
  expect(row("peer").textContent).toContain("Waiting for lead")
  act(() => stores.gate.set(() => []))
  expect(summary.textContent).not.toContain("needs approval")
  update(
    tasks.map((t) => ({ ...t, status: "completed" })),
    { ...props, cards: [{ ...card, status: "done" }] },
  )
  expect(rows()).toHaveLength(5)
  fireEvent.click(summary)
  expect(rows()).toHaveLength(0)
  expect(summary.textContent).toContain("1 failed")
})

it("collapses a settled group at the fourth row and keeps failed or cancelled counts visible", () => {
  const tasks = [
    task("a", "failed"),
    task("b", "cancelled"),
    task("c", "completed"),
    task("d"),
  ]
  const { update } = mount(tasks)
  expect(rows()).toHaveLength(3)
  update([...tasks.slice(0, 3), task("d", "completed")])
  expect(rows()).toHaveLength(0)
  const summary = screen.getByRole("button", { name: /4 delegated/ })
  expect(summary.textContent).toMatch(/1 failed/)
  expect(summary.textContent).toMatch(/1 cancelled/)
  fireEvent.click(summary)
  expect(rows()).toHaveLength(4)
})

it("detaches only a started managed child, handles errors and uses the authoritative returned route", async () => {
  const call = vi
    .fn()
    .mockRejectedValueOnce(new Error("Detach denied"))
    .mockResolvedValueOnce({
      id: "new-root",
      channelId: "new-channel",
      workspaceId,
      createdAt,
    })
    .mockResolvedValueOnce([{ id: "new-channel", workspaceId }])
  const { update, stores } = mount(
    [task("a"), task("q", "queued"), task("b", "starting")],
    {},
    createWorkbenchStores(),
    call,
  )
  fireEvent.click(
    within(row("a")).getByRole("button", { name: en.openSubagent }),
  )
  const detach = screen.getByRole("button", { name: /Detach/ })
  fireEvent.click(detach)
  expect(await screen.findByText("Detach denied")).toBeTruthy()
  expect(state("inspector")?.taskId).toBe("a")
  expect(state("route")).toBeNull()
  fireEvent.click(detach)
  await waitFor(() =>
    expect(state("route")).toEqual({
      kind: "channel",
      threadId: "new-root",
      channelId: "new-channel",
    }),
  )
  expect(state("inspector")).toBeNull()
  expect(call).toHaveBeenCalledWith("channel.list", { workspaceId })
  expect(stores.channel.getSnapshot()).toContainEqual({
    id: "new-channel",
    workspaceId,
  })
  expect(stores.thread.getSnapshot()).toContainEqual(
    expect.objectContaining({ id: "new-root", channelId: "new-channel" }),
  )
  expect(
    call.mock.calls.filter(([name]) => name === "thread.detachSubagent"),
  ).toEqual([
    ["thread.detachSubagent", { threadId: "child-a" }],
    ["thread.detachSubagent", { threadId: "child-a" }],
  ])
  update([{ ...task("a"), detachedAt: createdAt }])
  expect(rows()).toHaveLength(0)
})

it("confirms a cancelled child deletion and links retained worktrees for review", async () => {
  const tasks = [task("a", "cancelled"), task("b")]
  const stores = createWorkbenchStores()
  stores.delegatedTask.set(() => tasks)
  stores.thread.set(() => [
    { id: "child-a", parentThreadId, workspaceId, channelId, createdAt },
  ])
  const call = vi.fn().mockResolvedValue({
    deletedThreadId: "child-a",
    deletedChildThreadIds: [],
    worktreeIds: ["dirty"],
    retainedWorktreeIds: ["dirty"],
  })
  mount(tasks, {}, stores, call)
  expect(screen.queryByTestId("delegated-task-delete-b")).toBeNull()
  fireEvent.click(
    within(row("a")).getByRole("button", { name: en.openSubagent }),
  )
  const remove = screen.getByTestId("delegated-task-delete-a")
  fireEvent.click(remove)
  fireEvent.click(
    within(screen.getByRole("dialog")).getByRole("button", { name: en.cancel }),
  )
  expect(call).not.toHaveBeenCalledWith("thread.delete", expect.anything())
  fireEvent.click(remove)
  fireEvent.click(
    within(screen.getByRole("dialog")).getByRole("button", {
      name: en.deleteThread,
    }),
  )
  expect(await screen.findByText(`${en.worktreesKept} · 1`)).toBeTruthy()
  expect(call).toHaveBeenCalledWith("thread.delete", { threadId: "child-a" })
  expect(state("inspector")).toBeNull()
  expect(stores.delegatedTask.getSnapshot()).toEqual([tasks[1]])
  fireEvent.click(screen.getByRole("button", { name: en.workspaces }))
  expect(state("route")).toEqual({ kind: "settings-workspaces" })
})

it("deduplicates scoped stop, surfaces a failed request and retries only this assignment", async () => {
  const call = vi
    .fn()
    .mockRejectedValueOnce(new Error("Stop denied"))
    .mockResolvedValue({ status: "cancelled" })
  mount([task("a"), task("b")], {}, createWorkbenchStores(), call)
  const stop = within(row("b")).getByRole("button", { name: /Stop this/ })
  fireEvent.click(stop)
  fireEvent.click(stop)
  expect(stop.hasAttribute("disabled")).toBe(true)
  expect(await screen.findByText("Stop denied")).toBeTruthy()
  expect(stop.hasAttribute("disabled")).toBe(false)
  fireEvent.click(screen.getByRole("button", { name: en.retry }))
  await waitFor(() => expect(stop.hasAttribute("disabled")).toBe(false))
  expect(
    call.mock.calls.filter(([name]) => name === "delegation.cancel"),
  ).toEqual([
    ["delegation.cancel", { taskId: "b" }],
    ["delegation.cancel", { taskId: "b" }],
  ])
})

const turn: Turn = {
  id: "turn",
  threadId: "child-a",
  memberSessionId: "session",
  agentProfileId: "codex",
  triggerSequence: 1,
  handedOff: false,
  status: "running",
  createdAt,
}

it("surfaces a follow-up gate in a settled group and stops only the new child thread work", async () => {
  const tasks = ["a", "b", "c", "d"].map((id) => ({
    ...task(id, "completed"),
    resultSummary: "Initial review finished",
  }))
  const { stores, call } = mount(tasks)
  expect(rows()).toHaveLength(0)
  const followUp = { ...turn, createdAt: "2026-12-25T13:00:10Z" }
  act(() => stores.turn.set(() => [followUp]))
  expect(screen.queryByTestId("delegated-task-delete-a")).toBeNull()
  expect(row("a").textContent).toContain(en.running)
  expect(row("a").textContent).not.toContain("Initial review")
  act(() =>
    stores.gate.set(() => [
      {
        id: "gate",
        turnId: followUp.id,
        threadId: followUp.threadId,
        workspaceId,
        status: "pending",
        kind: "permission",
        title: "Publish report?",
        payload: {},
        createdAt: followUp.createdAt,
      },
    ]),
  )
  expect(rows()[0].textContent).toContain("Publish report?")
  expect(row("a").textContent).toContain(en.awaitingApproval)
  await act(async () =>
    fireEvent.click(screen.getByTestId("delegated-task-cancel-a")),
  )
  expect(call).toHaveBeenCalledWith("channels.stopThread", {
    threadId: "child-a",
  })
  expect(call).not.toHaveBeenCalledWith("delegation.cancel", expect.anything())
  act(() => {
    stores.gate.set(() => [])
    stores.turn.set(() => [
      {
        ...followUp,
        status: "completed",
        completedReply: "Rechecked the report",
        completedAt: "2026-12-25T13:00:12Z",
      },
    ])
  })
  expect(rows()).toHaveLength(0)
  fireEvent.click(screen.getByTestId("delegation-roster-summary"))
  expect(row("a").textContent).toContain("Rechecked the report")
  expect(within(row("a")).getByText("2s")).toBeTruthy()
})

function event(
  sequence: number,
  kind: TurnEvent["kind"],
  payload: unknown,
): TurnEvent {
  return {
    id: `ev-${sequence}`,
    turnId: turn.id,
    sequence,
    kind,
    payload,
    createdAt,
  }
}
it("keeps visible assignments stable when the task list is refreshed and drops removed rows", () => {
  const tasks = [task("a"), task("b"), task("c"), task("d")]
  const { update } = mount(tasks)
  const first = row("a")
  expect(screen.queryByTestId("delegated-task-row-d")).toBeNull()
  update([...tasks])
  expect(row("a")).toBe(first)
  fireEvent.click(screen.getByRole("button", { name: "Show all 4" }))
  expect(row("d")).toBeTruthy()
  update([])
  expect(screen.queryByTestId("delegated-task-stack")).toBeNull()
})
it("shows a sanitized current step, prioritizes a foreign lock and drops stale progress on settlement", async () => {
  const stores = createWorkbenchStores()
  stores.turn.set(() => [turn])
  stores.memberSession.set(() => [
    {
      id: "session",
      threadId: turn.threadId,
      agentProfileId: "codex",
      status: "idle",
      lastSeenSequence: 0,
      stoppedThroughSequence: 0,
      createdAt,
      updatedAt: createdAt,
    },
  ])
  stores.turnEvent.set(() => [
    event(1, "tool_call", { title: "Older task" }),
    event(2, "tool_call", {
      rawInput: {
        command: "pnpm test API_TOKEN=hidden-value\nsecond line",
        env: { SECRET: "also-hidden" },
      },
    }),
    event(3, "thinking", { text: "private thought" }),
  ])
  const call = vi.fn().mockResolvedValue({
    isGit: false,
    locked: true,
    activeWriterThreadId: "other",
  })
  const { update } = mount([task("a")], {}, stores, call)
  expect(await screen.findByText("Waiting for workspace lock")).toBeTruthy()
  expect(call).toHaveBeenCalledWith("worktree.inspect", {
    workspaceId,
    threadId: turn.threadId,
  })
  act(() =>
    stores.memberSession.set((list) =>
      list.map((s) => ({ ...s, status: "running" })),
    ),
  )
  expect(await screen.findByText(/pnpm test/)).toBeTruthy()
  expect(row("a").textContent).not.toMatch(
    /hidden|second line|Older task|private thought/,
  )
  act(() =>
    stores.turnEvent.set((list) => [
      ...list,
      event(4, "plan_step", {
        entries: [{ status: "in_progress", content: "Check snapshots" }],
      }),
    ]),
  )
  expect(screen.getByText("Check snapshots")).toBeTruthy()
  act(() =>
    stores.turnEvent.set((list) => [
      ...list,
      event(5, "tool_call", {
        title: "Read",
        rawInput: { file_path: "/repo/src/index.ts" },
      }),
    ]),
  )
  expect(row("a").textContent).toContain("Read · src/index.ts")
  act(() =>
    stores.turnEvent.set((list) => [
      ...list,
      event(6, "tool_call", {
        title: "Bash",
        rawInput: { command: ["/bin/zsh", "-lc", "pnpm test --token hidden"] },
      }),
    ]),
  )
  expect(row("a").textContent).toContain("pnpm test")
  expect(row("a").textContent).not.toMatch(/hidden|zsh|index.ts/)
  update([
    { ...task("a", "failed"), errorMessage: "Build failed\nstack trace" },
  ])
  expect(row("a").textContent).toContain("Build failed")
  expect(row("a").textContent).not.toMatch(/snapshots|trace/)
})
it("keeps Git counts during refresh, opens the exact child diff, then drops removed tree actions", async () => {
  vi.useFakeTimers()
  const stores = createWorkbenchStores()
  stores.turn.set(() => [turn])
  const tree = {
    id: "wt",
    workspaceId,
    repoPath: "/repo",
    path: "/repo/wt/random",
    branch: "heph/recorded",
    status: "active" as const,
    createdAt,
  }
  stores.worktree.set(() => [tree])
  const call = vi
    .fn()
    .mockResolvedValueOnce({
      isGit: true,
      branch: "fix/live",
      additions: 9,
      deletions: 4,
    })
    .mockResolvedValue({
      isGit: true,
      branch: null,
      additions: 0,
      deletions: 0,
    })
  const { ui } = mount(
    [{ ...task("a"), isolation: "worktree", worktreeId: "wt" }],
    {},
    stores,
    call,
  )
  ui.register("inspectorTab", {
    id: "test/diff",
    patterns: ["heph://diff/**"],
    kind: "diff",
    priority: "builtin",
    order: 10,
    title: "Changes",
    mount() {},
  })
  expect(row("a").textContent).toContain("heph/recorded")
  expect(row("a").textContent).not.toContain("wt/random")
  await act(() => vi.advanceTimersByTimeAsync(350))
  expect(call).toHaveBeenCalledWith("worktree.inspect", { worktreeId: "wt" })
  expect(row("a").textContent).toContain("fix/live")
  const diff = within(row("a")).getByRole("button", { name: en.diff })
  expect(diff.textContent).toMatch(/\+9\s*-4/)
  fireEvent.click(diff)
  expect(ui.inspector.getState()?.params).toMatchObject({
    threadId: turn.threadId,
    workspaceId,
    channelId,
    worktreePath: tree.path,
  })
  act(() => stores.turnEvent.set(() => [event(1, "diff", { path: "new" })]))
  expect(row("a").textContent).toContain("+9")
  await act(() => vi.advanceTimersByTimeAsync(350))
  expect(row("a").textContent).not.toMatch(
    /\+9|-4|\+0|-0|heph\/recorded|fix\/live/,
  )
  act(() => stores.worktree.set(() => [{ ...tree, status: "removed" }]))
  expect(screen.queryByRole("button", { name: en.diff })).toBeNull()
})

it("summarizes all six children, including a sanitized real pending decision", () => {
  const stores = createWorkbenchStores()
  stores.gate.set(() => [
    {
      id: "g",
      kind: "permission",
      threadId: "child-approval",
      workspaceId,
      status: "pending",
      title: "Run deploy --token secret-text",
      payload: {},
      createdAt,
    },
  ])
  mount(
    [
      task("approval"),
      task("one"),
      task("two"),
      task("ok", "completed"),
      task("more", "completed"),
      task("done", "completed"),
    ],
    {},
    stores,
  )
  expect(
    screen.getByRole("button", {
      name: "6 delegated · 1 needs approval · 2 running · 3 done",
    }),
  ).toBeTruthy()
  expect(row("approval").textContent).toContain("Run deploy")
  expect(row("approval").textContent).not.toContain("secret-text")
  expect(screen.getByRole("button", { name: "Show all 6" })).toBeTruthy()
})

it("reports a known foreign lock even before session hydration and never claims own or read-only locks", async () => {
  vi.useFakeTimers()
  const stores = createWorkbenchStores()
  stores.turn.set(() => [turn])
  const call = vi
    .fn()
    .mockResolvedValueOnce({
      isGit: false,
      locked: true,
      activeWriterThreadId: "other",
    })
    .mockResolvedValue({
      isGit: false,
      locked: true,
      activeWriterThreadId: turn.threadId,
    })
  const { update } = mount([task("a")], {}, stores, call)
  await act(() => vi.advanceTimersByTimeAsync(350))
  expect(row("a").textContent).toContain("Waiting for workspace lock")
  update([{ ...task("a"), permissionPolicy: "readonly" }])
  expect(row("a").textContent).not.toContain("Waiting for workspace lock")
  update([{ ...task("a"), updatedAt: "2026-12-25T13:01:00Z" }])
  await act(() => vi.advanceTimersByTimeAsync(350))
  expect(row("a").textContent).not.toContain("Waiting for workspace lock")
})

it("ignores late stale inspections while a newer revision is in flight", async () => {
  vi.useFakeTimers()
  const stores = createWorkbenchStores()
  stores.turn.set(() => [turn])
  const older = Promise.withResolvers<{ isGit: boolean; branch: string }>()
  const call = vi
    .fn()
    .mockReturnValueOnce(older.promise)
    .mockResolvedValue({ isGit: true, branch: "newer" })
  mount([task("a")], {}, stores, call)
  await act(() => vi.advanceTimersByTimeAsync(350))
  act(() => stores.turnEvent.set(() => [event(7, "tool_result", {})]))
  await act(() => vi.advanceTimersByTimeAsync(350))
  await act(async () => older.resolve({ isGit: true, branch: "stale" }))
  expect(row("a").textContent).not.toContain("stale")
  expect(row("a").textContent).toContain("newer")
})

it("uses the original turn owner after a lead switch, even for same-CLI roles", () => {
  const parent = { ...turn, threadId: parentThreadId, id: "main" }
  const self = { ...task("clone"), parentTurnId: parent.id }
  const role = { ...self, id: "review", targetAgentProfileId: "reviewer" }
  const labels = new Map([
    [
      "reviewer",
      {
        id: "reviewer",
        name: "Reviewer",
        kind: "role" as const,
        providerId: "codex",
        permissionPolicy: "ask" as const,
        createdAt,
      },
    ],
  ])
  expect(classifyRunKind(provider, "codex")).toBe("subagent")
  expect(classifyRunKind(self, "codex")).toBe("subagent")
  expect(classifyRunKind(role, "codex")).toBe("delegation")
  const resolve = (run: DelegatedTask | ProviderSubagent) =>
    resolveRunPresentation(run, [parent], "reviewer", labels, zhCN)
  expect(resolve(self)).toMatchObject({ label: "子代理", readOnly: false })
  expect(resolve(role)).toMatchObject({
    label: "委派 · Reviewer",
    isEngineTarget: false,
    readOnly: false,
  })
  expect(resolve(provider)).toMatchObject({
    label: "子代理 · 原生",
    origin: "provider",
    readOnly: true,
  })
})

it("renders a branded target beside the delegated badge and respects the channel lead fallback", () => {
  const stores = createWorkbenchStores()
  const id = "engine-ws-claude-code.readonly"
  stores.agent.set(() => [
    {
      id,
      name: "Claude Code",
      kind: "engine",
      providerId: "claude-code",
      permissionPolicy: "readonly",
      createdAt,
    },
  ])
  mount(
    [task("self"), { ...task("other"), targetAgentProfileId: id }],
    { channelLeadId: "codex", providers: [provider] },
    stores,
  )
  expect(row("self").dataset.runKind).toBe("subagent")
  expect(row("other").dataset.runKind).toBe("delegation")
  expect(within(row("other")).getByText("Delegated · Claude Code")).toBeTruthy()
  expect(
    row("other").querySelector('[data-avatar-kind="engine"] svg'),
  ).toBeTruthy()
  expect(screen.getByText("Subagent · Native")).toBeTruthy()
})

it("keeps run, target and checkout badges readable beside long outcomes", () => {
  const resultSummary = "Reviewed the complete dependency graph "
    .repeat(3)
    .trim()
  const delegated = {
    ...task("a", "completed"),
    resultSummary,
    targetWorkspaceId: "project",
  }
  const { stores, update } = mount([delegated])
  const project = {
    kind: "project" as const,
    id: "project",
    name: "Workbench",
    rootPath: "/repo",
    createdAt,
  }
  act(() =>
    stores.workspace.set(() => [
      project,
      { ...project, id: workspaceId, name: "Local" },
    ]),
  )
  const content = within(row("a"))
  for (const name of [en.delegatedRun, project.name, en.sharedCheckout])
    expect(content.getByText(name).classList.contains("shrink-0")).toBe(true)
  expect(content.getByText(resultSummary).className).toContain(
    "min-w-0 flex-1 truncate",
  )
  update([{ ...delegated, targetWorkspaceId: workspaceId }])
  expect(content.queryByText("Local")).toBeNull()
  expect(content.queryByText(project.name)).toBeNull()
  update([{ ...delegated, targetWorkspaceId: "deleted" }])
  expect(content.queryByText("deleted")).toBeNull()
})

it("loads a failed child's error when the task has no saved outcome", async () => {
  const stores = createWorkbenchStores()
  const child = { ...turn, status: "failed" as const }
  stores.turn.set(() => [child])
  const call = vi.fn().mockResolvedValue({
    daemonInstanceId: "daemon",
    snapshotSeq: 5,
    events: [event(1, "error", { message: "Archived failure" })],
    hasMore: false,
    nextAfterSequence: 1,
  })
  stores.turnHistory.seed({ call } as unknown as DaemonRpcClient, {
    daemonInstanceId: "daemon",
    snapshotSeq: 5,
    turns: [child],
    turnEventSummaries: [
      { turnId: child.id, eventCount: 1, kinds: ["error"], toolCount: 0 },
    ],
  })
  mount([task("a", "failed")], {}, stores, call)
  await waitFor(() =>
    expect(row("a").textContent).toContain("Archived failure"),
  )
})
