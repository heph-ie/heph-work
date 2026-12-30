import type {
  AgentToolSpec,
  HephHostContext,
  RpcMethodSpec,
} from "@heph/plugin-sdk/host"
import { afterEach, expect, it, vi } from "vitest"
import host from "./host.js"

const task = {
  title: "Review",
  prompt: "Read the changes",
  workspaceId: "w",
  agentProfileId: "a",
  isolation: "worktree",
}
type Row = Record<string, unknown> & { id: string }
function turn(threadId: unknown, attemptId: unknown, status: string) {
  return {
    threadId,
    status,
    agentProfileId: "a",
    id: `turn-${attemptId}`,
    triggerMessageId: attemptId,
  }
}
const cleanups = new Set<() => void>()
afterEach(() => {
  for (const close of cleanups) close()
  cleanups.clear()
  vi.useRealTimers()
})

async function setup(
  worktree?: () => Promise<{ id: string }>,
  tasks: Row[] = [],
  outcome: "steered" | "queued" | "dispatched" = "dispatched",
  turns: ReturnType<typeof turn>[] = [],
  deliveries: Record<string, unknown>[] = [],
) {
  const methods = new Map<string, RpcMethodSpec>()
  let count = 0
  const tools = new Map<string, AgentToolSpec>()
  const notes: Record<string, unknown>[] = []
  const dispatch = vi.fn(
    async (method: string, input: Record<string, unknown> = {}) => {
      if (method === "agent.list")
        return [
          { id: "a", name: "Ada", workspaceId: input.workspaceId },
          { id: "b", name: "Ben", workspaceId: input.workspaceId },
        ]
      if (method === "worktree.create" && worktree) return worktree()
      if (method === "workspace.resolveRoot") return { rootPath: process.cwd() }
      if (method === "channels.postHumanMessage")
        return {
          outcome,
          messageId: input.executionAttemptId,
          turnId:
            outcome === "queued"
              ? undefined
              : `turn-${input.executionAttemptId}`,
          dispatchedTurns:
            outcome === "dispatched"
              ? [{ id: `turn-${input.executionAttemptId}` }]
              : [],
        }
      if (method === "delivery.list") return deliveries
      if (method === "turn.listByThread")
        return turns.filter((row) => row.threadId === input.threadId)
      if (!method.includes(".store.")) return { id: String(++count) }
      const rows = tasks
      const index = rows.findIndex((r) => r.id === input.id)
      switch (method.split(".").at(-1)) {
        case "findRunningByThread":
          return rows.find(
            (r) => r.threadId === input.threadId && r.status === "running",
          )
        case "listNotes":
          return notes.filter((n) => n.todoId === input.todoId)
        case "addNote":
          notes.push(input)
          return input
        case "get":
          return rows[index]
        case "list":
          return rows.filter((r) =>
            ["workspaceId", "status", "assigneeKind"].every(
              (k) => !input[k] || r[k] === input[k],
            ),
          )
        case "create": {
          const row = {
            ...input,
            id: String(++count),
            startedAt: new Date().toISOString(),
          }
          rows.push(row)
          return row
        }
        case "update": {
          const row = { ...rows[index], ...(input.patch as object) }
          rows[index] = row
          return row
        }
        case "delete":
          return !!rows.splice(index, 1).length
        default:
          throw new Error(method)
      }
    },
  )
  const listeners = new Set<(id: string) => void>()
  async function notify(threadId: unknown) {
    for (const listener of listeners) listener(String(threadId))
    await vi.advanceTimersByTimeAsync(0)
  }
  const close = await host({
    subscribeExecutionChanges(listener: (id: string) => void) {
      listeners.add(listener)
      return () => listeners.delete(listener)
    },
    rpc: {
      dispatch,
      register: (spec: RpcMethodSpec) => methods.set(spec.method, spec),
    },
    agentTools: {
      register: (spec: AgentToolSpec) => tools.set(spec.name, spec),
    },
    logger: vi.fn(),
  } as unknown as HephHostContext)
  cleanups.add(close)
  const call = async (method: string, input: unknown = {}) => {
    const spec = methods.get(method)
    if (!spec) throw new Error(method)
    return (await spec.handler(
      spec.inputSchema ? spec.inputSchema.parse(input) : input,
    )) as Row
  }
  async function notifyTurn(run: Row, status: string) {
    turns.push(turn(run.threadId, run.executionAttemptId, status))
    await notify(run.threadId)
  }
  const invoke = async (name: string, input: unknown) => {
    const tool = tools.get(name)
    if (!tool?.parseInput) throw new Error(name)
    return (await tool.handler(tool.parseInput(input), {
      workspaceId: "w",
      agentProfileId: "a",
      channelId: "c",
      threadId: "t",
      permissionPolicy: "ask",
      isSubagent: false,
      signal: new AbortController().signal,
    })) as Row
  }
  return {
    call,
    notifyTurn,
    close,
    notify,
    listeners,
    dispatch,
    turns,
    tasks,
    tools,
    invoke,
  }
}

it.each([
  ["backlog", "backlog"],
  ["running", "backlog"],
  ["review", "review"],
  ["done", "done"],
])(
  "creates %s as %s and owns the completion timestamp",
  async (status, expected) => {
    vi.useFakeTimers()
    const { call, tasks, dispatch } = await setup()
    const created = await call("todos.create", {
      ...task,
      status,
      completedAt: "2020-01-01T00:00:00.000Z",
    })
    expect(created.status).toBe(expected)
    expect(created.completedAt).toBe(
      expected === "done" ? new Date().toISOString() : undefined,
    )
    expect(tasks).toEqual([created])
    expect(dispatch.mock.calls.map(([method]) => method)).not.toContain(
      "channel.create",
    )
  },
)

it("requires a launch claim to move into running", async () => {
  const { call, tasks } = await setup()
  const { id } = await call("todos.create", task)
  await expect(
    call("todos.update", { id, patch: { status: "running" } }),
  ).rejects.toThrow("todos.start")
  expect(tasks[0].status).toBe("backlog")
})

it("claims a worktree task once and reconciles missed completion through the daemon", async () => {
  vi.useFakeTimers()
  const { call, dispatch, tasks, notifyTurn } = await setup()
  const { id } = await call("todos.create", task)
  const [first, second] = await Promise.allSettled([
    call("todos.start", { id }),
    call("todos.start", { id }),
  ])
  expect(first.status).toBe("fulfilled")
  expect(second.status).toBe("rejected")
  expect(tasks[0].worktreeId).toBeTruthy()
  expect(dispatch).toHaveBeenCalledWith("worktree.create", {
    threadId: tasks[0].threadId,
    workspaceId: "w",
    repoPath: process.cwd(),
  })
  await notifyTurn(tasks[0], "completed")
  expect(tasks[0].status).toBe("review")
})
it("lists, edits, completes, reopens and deletes tasks", async () => {
  const { call, dispatch } = await setup()
  const created = await call("todos.create", task)
  expect(created).toMatchObject({ priority: "normal", status: "backlog" })
  const filter = { workspaceId: "w", status: "backlog" }
  expect(await call("todos.list", filter)).toEqual([created])
  expect(dispatch).toHaveBeenCalledWith("todos.store.list", filter)
  const { id } = created
  const patch = {
    title: "Edited",
    prompt: "Read tests",
    priority: "high",
    isolation: "shared",
    status: "done",
  }
  expect(await call("todos.update", { id, patch })).toMatchObject({
    ...patch,
    completedAt: expect.any(String),
  })
  expect(
    await call("todos.update", { id, patch: { status: "backlog" } }),
  ).toMatchObject({ completedAt: null })
  await expect(
    call("todos.update", { id, patch: { status: "queued" } }),
  ).rejects.toThrow()
  expect(await call("todos.delete", { id })).toBe(true)
  expect(await call("todos.list")).toEqual([])
})

it("starts a shared thread, handles failures and ignores earlier turns after retry", async () => {
  vi.useFakeTimers()
  const { call, dispatch, notifyTurn, tasks } = await setup()
  const { id } = await call("todos.create", { ...task, isolation: "shared" })
  const run = await call("todos.start", { id })
  expect(dispatch).toHaveBeenCalledWith(
    "channel.create",
    expect.objectContaining({ leadAgentId: "a", memberAgentIds: ["a"] }),
  )
  expect(dispatch).toHaveBeenCalledWith(
    "thread.create",
    expect.objectContaining({
      channelId: run.channelId,
      activeAgentProfileId: "a",
    }),
  )
  expect(dispatch).toHaveBeenCalledWith("channels.postHumanMessage", {
    threadId: run.threadId,
    body: task.prompt,
    expectedAgentId: "a",
    executionAttemptId: run.executionAttemptId,
  })
  expect(dispatch.mock.calls.map(([method]) => method)).not.toContain(
    "worktree.create",
  )
  await notifyTurn(run, "failed")
  expect(tasks[0].status).toBe("failed")
  const retry = await call("todos.start", { id })
  await vi.advanceTimersByTimeAsync(3000)
  expect(tasks[0].status).toBe("running")
  await notifyTurn(retry, "completed")
  expect(tasks[0].status).toBe("review")
})

it("coalesces changes for a thread while its ACP post is still pending", async () => {
  vi.useFakeTimers()
  const { call, tasks, dispatch, turns, listeners } = await setup()
  const { id } = await call("todos.create", task)
  const posted = Promise.withResolvers<never>()
  const original = dispatch.getMockImplementation()
  if (!original) throw new Error("Missing dispatch")
  dispatch.mockImplementation((method, input) =>
    method === "channels.postHumanMessage"
      ? posted.promise
      : original(method, input),
  )
  const run = await call("todos.start", { id })
  dispatch.mockClear()
  turns.push(turn(run.threadId, run.executionAttemptId, "completed"))
  for (const notify of listeners) {
    notify(String(run.threadId))
    notify(String(run.threadId))
  }
  await vi.advanceTimersByTimeAsync(0)
  expect(tasks[0].status).toBe("review")
  expect(
    dispatch.mock.calls.filter(
      ([method]) => method === "todos.store.findRunningByThread",
    ),
  ).toHaveLength(1)
  posted.reject(new Error("Late disconnect"))
  await vi.advanceTimersByTimeAsync(0)
  expect(tasks[0].status).toBe("review")
})

it("removes the execution listener and recovery sweep on disposal", async () => {
  vi.useFakeTimers()
  const { close, listeners } = await setup()
  expect(listeners.size).toBe(1)
  close()
  expect(listeners.size).toBe(0)
  cleanups.delete(close)
  expect(vi.getTimerCount()).toBe(0)
})

it.each([0, 3000])(
  "retains committed cancellation when ACP rejects after %i ms",
  async (delay) => {
    vi.useFakeTimers()
    const { call, tasks, dispatch, turns } = await setup()
    const { id } = await call("todos.create", task)
    const pending = Promise.withResolvers<never>()
    const original = dispatch.getMockImplementation()
    if (!original) throw new Error("Missing dispatch")
    dispatch.mockImplementation((method, input) =>
      method === "channels.postHumanMessage"
        ? pending.promise
        : original(method, input),
    )
    const run = await call("todos.start", { id })
    turns.push(turn(run.threadId, run.executionAttemptId, "cancelled"))
    await vi.advanceTimersByTimeAsync(delay)
    pending.reject(new Error("ACP session stopped"))
    await vi.advanceTimersByTimeAsync(0)
    expect(tasks[0]).toMatchObject({
      status: "cancelled",
      executionPhase: null,
    })
  },
)

it("does not send a prompt or overwrite a card moved during Git setup", async () => {
  let release!: (result: { id: string }) => void
  const blocked = new Promise<{ id: string }>((resolve) => {
    release = resolve
  })
  const { call, dispatch, tasks } = await setup(() => blocked)
  const { id } = await call("todos.create", task)
  const run = call("todos.start", { id })
  await vi.waitFor(() =>
    expect(dispatch.mock.calls.map(([method]) => method)).toContain(
      "worktree.create",
    ),
  )
  await call("todos.update", { id, patch: { status: "done" } })
  release({ id: "wt" })
  await expect(run).rejects.toThrow("superseded")
  expect(tasks[0].status).toBe("done")
  expect(dispatch).toHaveBeenCalledWith("worktree.remove", { worktreeId: "wt" })
  expect(dispatch.mock.calls.slice(-3).map(([method]) => method)).toEqual([
    "worktree.remove",
    "thread.delete",
    "channel.delete",
  ])
  expect(dispatch.mock.calls.map(([method]) => method)).not.toContain(
    "channels.postHumanMessage",
  )
})

it("fails closed on checkout errors without launching another task", async () => {
  const { call, dispatch, tasks } = await setup(async () => {
    throw new Error("checkout failed")
  })
  const { id } = await call("todos.create", task)
  await call("todos.create", { ...task, isolation: "shared" })
  await call("todos.start", { id })
  expect(tasks.map((t) => t.status)).toEqual(["failed", "backlog"])
  expect(dispatch).not.toHaveBeenCalledWith(
    "channels.postHumanMessage",
    expect.anything(),
  )
})

it.each(["human", "unassigned"])(
  "moves %s cards without launching and hands off explicitly",
  async (assigneeKind) => {
    vi.useFakeTimers()
    const { call, dispatch, notifyTurn, invoke, tasks } = await setup()
    const { id } = await call("todos.create", { ...task, assigneeKind })
    expect(tasks[0].agentProfileId).toBeUndefined()
    await expect(call("todos.start", { id })).rejects.toThrow(/agent/)
    await expect(invoke("todo_start", { id })).rejects.toThrow(/agent/)
    await invoke("todo_update_status", { id, status: "running" })
    expect(tasks[0].status).toBe("running")
    expect(dispatch).not.toHaveBeenCalledWith(
      "channel.create",
      expect.anything(),
    )
    await call("todos.update", {
      id,
      patch: { assigneeKind: "agent", agentProfileId: "a" },
    })
    expect(tasks[0].status).toBe("backlog")
    const run = await call("todos.start", { id })
    const transfer = { id, patch: { assigneeKind: "human" } }
    await expect(call("todos.update", transfer)).rejects.toThrow(/Stop/)
    await expect(call("todos.delete", { id })).rejects.toThrow(/Stop/)
    await expect(
      invoke("todo_update_status", { id, status: "done" }),
    ).rejects.toThrow(/Stop/)
    await notifyTurn(run, "completed")
    expect(await call("todos.update", transfer)).toMatchObject({
      agentProfileId: null,
      threadId: null,
      worktreeId: null,
      executionAgentId: null,
    })
    await call("todos.update", { id, patch: { status: "running" } })
    await vi.advanceTimersByTimeAsync(3000)
    expect(tasks[0].status).toBe("running")
  },
)

it("registers only six JSON tools and scopes agent actions to the caller workspace", async () => {
  const { invoke, tools, call } = await setup()
  expect([...tools.values()].map((t) => [t.name, t.risk, t.roleScope])).toEqual(
    [
      ["todo_list", "read", "all"],
      ["todo_get", "read", "all"],
      ["todo_create", "write", "all"],
      ["todo_start", "write", "lead"],
      ["todo_add_note", "write", "all"],
      ["todo_update_status", "write", "all"],
    ],
  )
  for (const tool of tools.values())
    expect(JSON.parse(JSON.stringify(tool.inputJsonSchema))).toMatchObject({
      type: "object",
      additionalProperties: false,
    })
  const { id } = await call("todos.create", { ...task, workspaceId: "other" })
  for (const [name, input] of Object.entries({
    todo_get: { id },
    todo_add_note: { id, body: "text" },
    todo_start: { id },
    todo_update_status: { id, status: "done" },
  }))
    await expect(invoke(name, input)).rejects.toThrow(/not found/)
  await expect(
    invoke("todo_create", { title: "Bad", status: "running" }),
  ).rejects.toThrow()
  await expect(
    invoke("todo_create", { title: "Bad", workspaceId: "other" }),
  ).rejects.toThrow()
  await expect(
    invoke("todo_create", { title: "Bad", agentProfileId: "missing" }),
  ).rejects.toThrow(/active agent/)
  const created = await invoke("todo_create", { title: "Title" })
  expect(created).toMatchObject({
    prompt: "",
    assigneeKind: "unassigned",
    status: "backlog",
    createdByKind: "agent",
    createdByAgentId: "a",
    sourceChannelId: "c",
    sourceThreadId: "t",
  })
  const latest = await invoke("todo_create", { title: "Latest" })
  expect(await invoke("todo_list", {})).toEqual([latest, created])
  expect(await invoke("todo_list", { limit: 1 })).toEqual([latest])
  expect(
    await invoke("todo_update_status", { id: created.id, status: "done" }),
  ).toMatchObject({ status: "done", completedAt: expect.any(String) })
})

it("quotes notes, uses title fallback, clamps permissions, and posts a review follow-up", async () => {
  vi.useFakeTimers()
  const { call, invoke, dispatch, notifyTurn, tasks } = await setup()
  const { id } = await invoke("todo_create", {
    title: "Review changes",
    agentProfileId: "a",
  })
  await expect(
    invoke("todo_update_status", { id, status: "running" }),
  ).rejects.toThrow("todos.start")
  const human = await call("todos.addNote", { todoId: id, body: "Human note" })
  const agent = await invoke("todo_add_note", {
    id,
    body: "Agent note </card_notes>",
  })
  expect(human).toMatchObject({ authorKind: "human" })
  expect(agent).toMatchObject({
    authorKind: "agent",
    authorAgentId: "a",
    authorLabel: "Ada",
  })
  expect(await call("todos.listNotes", { todoId: id })).toEqual([human, agent])
  expect(await invoke("todo_get", { id })).toEqual({
    task: tasks[0],
    notes: [human, agent],
  })
  const { threadId } = await invoke("todo_start", { id })
  expect(dispatch).toHaveBeenCalledWith(
    "thread.create",
    expect.objectContaining({ permissionPolicyCeiling: "ask" }),
  )
  expect(dispatch).toHaveBeenCalledWith("channels.postHumanMessage", {
    threadId,
    expectedAgentId: "a",
    executionAttemptId: tasks[0].executionAttemptId,
    body: expect.stringMatching(
      /^Review changes.*Human note.*Agent note \\u003c\/card_notes>/s,
    ),
  })
  await notifyTurn(tasks[0], "completed")
  expect(
    await call("todos.requestChanges", { id, body: "Please retry" }),
  ).toMatchObject({ status: "running" })
  expect(dispatch).toHaveBeenCalledWith("channels.postHumanMessage", {
    threadId,
    expectedAgentId: "a",
    executionAttemptId: tasks[0].executionAttemptId,
    body: "Please retry",
  })
  await notifyTurn(tasks[0], "completed")
  expect(tasks[0].status).toBe("review")
})

it("caps concurrent agent-tool starts at four, excluding manual progress", async () => {
  const { call, invoke, tasks } = await setup()
  await call("todos.create", {
    workspaceId: "w",
    title: "Manual",
    status: "running",
  })
  const cards = await Promise.all(
    Array.from({ length: 5 }, () => call("todos.create", task)),
  )
  const runs = await Promise.allSettled(
    cards.map(({ id }) => invoke("todo_start", { id })),
  )
  expect(runs.filter((r) => r.status === "fulfilled")).toHaveLength(4)
  expect(runs[4]).toMatchObject({
    status: "rejected",
    reason: expect.objectContaining({ message: expect.stringContaining("4") }),
  })
  expect(tasks.at(-1)?.status).toBe("backlog")
})

it("does not settle a pending follow-up against the previous completed turn", async () => {
  vi.useFakeTimers()
  const { call, dispatch, tasks, turns, notifyTurn } = await setup()
  const { id } = await call("todos.create", task)
  const run = await call("todos.start", { id })
  await notifyTurn(run, "completed")
  const posted = Promise.withResolvers<{
    outcome: string
    messageId: unknown
    turnId: string
  }>()
  const original = dispatch.getMockImplementation()
  if (!original) throw new Error("Missing dispatch mock")
  dispatch.mockImplementation((method, input) =>
    method === "channels.postHumanMessage"
      ? posted.promise
      : original(method, input),
  )
  await call("todos.requestChanges", { id, body: "Try again" })
  await vi.advanceTimersByTimeAsync(3000)
  expect(tasks[0].status).toBe("running")
  turns.push(turn(run.threadId, tasks[0].executionAttemptId, "failed"))
  posted.resolve({
    outcome: "dispatched",
    messageId: tasks[0].executionAttemptId,
    turnId: `turn-${tasks[0].executionAttemptId}`,
  })
  await vi.advanceTimersByTimeAsync(0)
  expect(tasks[0].status).toBe("failed")
})

function reviewed() {
  return {
    ...task,
    id: "card",
    status: "review",
    assigneeKind: "agent",
    executionAgentId: "a",
    executionAttemptId: "old",
    threadId: "previous",
    worktreeId: "tree",
    channelId: "dm",
    sourceThreadId: "source",
  }
}

it.each(["provisioning", "dispatching", "running", undefined])(
  "fails an interrupted %s claim on restart without replay",
  async (executionPhase) => {
    const { tasks, dispatch } = await setup(undefined, [
      { ...reviewed(), executionPhase, status: "running" },
    ])
    expect(tasks[0].status).toBe("failed")
    expect(dispatch).not.toHaveBeenCalledWith(
      "channels.postHumanMessage",
      expect.anything(),
    )
  },
)

it.each([{ agentProfileId: "b" }, { isolation: "shared" }])(
  "invalidates a reviewed thread on %o",
  async (patch) => {
    const { call, tasks, dispatch } = await setup(undefined, [reviewed()])
    await call("todos.update", { id: "card", patch })
    expect(tasks[0]).toMatchObject({
      threadId: null,
      channelId: null,
      worktreeId: null,
      executionAgentId: null,
      sourceThreadId: "source",
    })
    await expect(
      call("todos.requestChanges", { id: "card", body: "retry" }),
    ).rejects.toThrow("execution thread")
    expect(dispatch).not.toHaveBeenCalledWith(
      "channels.postHumanMessage",
      expect.anything(),
    )
  },
)

it("rejects a mismatched execution agent even if a stale thread is present", async () => {
  const { call, dispatch } = await setup(undefined, [
    { ...reviewed(), agentProfileId: "b" },
  ])
  await expect(
    call("todos.requestChanges", { id: "card", body: "retry" }),
  ).rejects.toThrow("execution thread")
  expect(dispatch).not.toHaveBeenCalledWith(
    "channels.postHumanMessage",
    expect.anything(),
  )
})

it.each(["steered", "queued"] as const)(
  "follows the actual %s execution and ignores older turns",
  async (outcome) => {
    vi.useFakeTimers()
    const { call, tasks, dispatch, notifyTurn } = await setup(
      undefined,
      [reviewed()],
      outcome,
    )
    const run = await call("todos.requestChanges", {
      id: "card",
      body: "retry",
    })
    await vi.advanceTimersByTimeAsync(3000)
    expect(dispatch).toHaveBeenCalledWith("channels.postHumanMessage", {
      threadId: "previous",
      body: "retry",
      expectedAgentId: "a",
      executionAttemptId: run.executionAttemptId,
    })
    expect(tasks[0]).toMatchObject({
      status: "running",
      executionPhase: "running",
      executionMessageId: run.executionAttemptId,
      executionTurnId:
        outcome === "steered" ? `turn-${run.executionAttemptId}` : null,
    })
    await notifyTurn(reviewed(), "completed")
    expect(tasks[0].status).toBe("running")
    await notifyTurn(run, "completed")
    expect(tasks[0].status).toBe("review")
  },
)

it.each([
  ["queued", "failed"],
  ["completed", "review"],
  ["cancelled", "cancelled"],
])(
  "recovers a persisted %s turn by message without redispatch",
  async (status, expected) => {
    const { tasks, dispatch } = await setup(
      undefined,
      [
        {
          ...reviewed(),
          executionPhase: "running",
          executionMessageId: "old",
          status: "running",
        },
      ],
      "dispatched",
      [turn("previous", "old", status)],
    )
    expect(tasks[0].status).toBe(expected)
    expect(dispatch).not.toHaveBeenCalledWith(
      "channels.postHumanMessage",
      expect.anything(),
    )
  },
)

it("recovers steering by the active turn ID even when another message triggered the turn", async () => {
  const { tasks } = await setup(
    undefined,
    [
      {
        ...reviewed(),
        executionPhase: "running",
        executionMessageId: "steering",
        executionTurnId: "turn-old",
        status: "running",
      },
    ],
    "steered",
    [turn("previous", "old", "completed")],
  )
  expect(tasks[0].status).toBe("review")
})

it("keeps paused attempts through restart and observes a later discard", async () => {
  vi.useFakeTimers()
  const delivery = { messageId: "old", agentProfileId: "a", status: "paused" }
  const { tasks, dispatch, notify } = await setup(
    undefined,
    [
      {
        ...reviewed(),
        status: "running",
        executionPhase: "running",
        executionMessageId: "old",
      },
    ],
    "queued",
    [],
    [delivery],
  )
  expect(tasks[0].status).toBe("running")
  expect(dispatch).not.toHaveBeenCalledWith(
    "channels.postHumanMessage",
    expect.anything(),
  )
  delivery.status = "cancelled"
  await notify("previous")
  expect(tasks[0].status).toBe("cancelled")
})
