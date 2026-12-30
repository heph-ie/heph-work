import type {
  AgentToolCallerContext,
  AgentToolSpec,
  HephHostContext,
  RpcMethodSpec,
} from "@heph/plugin-sdk/host"
import { afterEach, expect, it, vi } from "vitest"
import host from "./host.js"
import { precheck } from "./schedule.js"

const automation = {
  name: "Triage",
  prompt: "Find bugs",
  workspaceId: "w",
  agentProfileId: "a",
  isolation: "shared",
  scheduleKind: "cron",
  cronExpr: "* * * * *",
  timezone: "UTC",
  enabled: true,
}
type Row = Record<string, unknown> & { id: string }
const cleanups = new Set<() => void>()
afterEach(() => {
  for (const close of cleanups) close()
  cleanups.clear()
  vi.useRealTimers()
})

async function setup(
  available = true,
  existingRuns: Row[] = [],
  existingTurns: Row[] = [],
  deliveries: Record<string, unknown>[] = [],
  persistedItems?: Row[],
) {
  const createTodo = vi.fn(async () => ({ id: "task" }))
  const methods = new Map<string, RpcMethodSpec>()
  let count = 0
  const runs: Row[] = existingRuns,
    items: Row[] =
      persistedItems ??
      (existingRuns.length
        ? [{ id: "auto", ...automation, enabled: false }]
        : [])
  const turns = new Map<string, string>()
  const agents = [
    { id: "reviewer", workspaceId: "w" },
    { id: "a", workspaceId: "w" },
    { id: "archived", workspaceId: "w", archivedAt: "2026-12-01" },
    { id: "foreign", workspaceId: "other" },
  ]
  const dispatch = vi.fn(
    async (method: string, input: Record<string, unknown> = {}) => {
      if (method === "agent.list") return agents
      if (method === "todos.create") return createTodo()
      if (method === "workspace.resolveRoot") return { rootPath: process.cwd() }
      if (method === "delivery.list") return deliveries
      if (method === "channels.postHumanMessage") {
        turns.set(String(input.threadId), "running")
        return {
          outcome: "dispatched",
          messageId: input.executionAttemptId,
          dispatchedTurns: [{ id: "turn" }],
        }
      }
      if (method === "turn.listByThread")
        return existingTurns.length
          ? existingTurns
          : turns.has(String(input.threadId))
            ? [
                {
                  id: "turn",
                  agentProfileId: "a",
                  triggerMessageId: runs.find(
                    (row) => row.threadId === input.threadId,
                  )?.executionMessageId,
                  status: turns.get(String(input.threadId)),
                },
              ]
            : []
      if (!method.includes(".store.")) return { id: String(++count) }
      const rows = method.includes("Run") ? runs : items
      const index = rows.findIndex((r) => r.id === input.id)
      switch (method.split(".").at(-1)) {
        case "get":
          return rows[index]
        case "list":
          return rows.filter((r) => !input.status || r.status === input.status)
        case "listRuns":
          return runs
            .filter((r) =>
              input.active
                ? r.status === "running" || r.status === "queued"
                : r.automationId === input.automationId,
            )
            .reverse()
            .slice(0, input.limit as number)
        case "findRunningByThread":
          return rows.find(
            (r) =>
              r.threadId === input.threadId &&
              (r.status === "running" || r.status === "queued"),
          )
        case "claimScheduledRun": {
          const item = items.find((r) => r.id === input.automationId)
          if (!item || item.nextRunAt !== input.scheduledFor)
            return { automation: item, run: null }
          item.nextRunAt = input.nextRunAt
          const run = {
            id: String(++count),
            automationId: item.id,
            scheduledFor: input.scheduledFor,
            startedAt: new Date().toISOString(),
            executionAttemptId: crypto.randomUUID(),
            executionAgentId: item.agentProfileId,
            executionPhase: "provisioning",
            status: "queued",
            trigger: "schedule",
          }
          runs.push(run)
          return { automation: item, run }
        }
        case "create":
        case "createRun": {
          const row = {
            ...input,
            id: String(++count),
            startedAt: new Date().toISOString(),
            updatedAt: new Date().toISOString(),
          }
          rows.push(row)
          return row
        }
        case "update":
        case "updateRun": {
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
  const tools = new Map<string, AgentToolSpec>()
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
    agentTools: {
      register: (spec: AgentToolSpec) => tools.set(spec.name, spec),
    },
    rpc: {
      dispatch,
      has: (method: string) => available && method === "todos.create",
      register: (spec: RpcMethodSpec) => methods.set(spec.method, spec),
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
  return {
    agents,
    tools,
    findTool(name: string) {
      const tool = tools.get(name)
      if (!tool) throw new Error(name)
      return tool
    },
    createTodo,
    call,
    close,
    notify,
    listeners,
    dispatch,
    turns,
    methods,
    items,
    runs,
  }
}

it("validates cron and timezone, computes the next occurrence, disarms and cleans up", async () => {
  vi.useFakeTimers()
  vi.setSystemTime(new Date("2026-12-01T01:00:00Z"))
  const { call, close, items, runs } = await setup()
  await expect(
    call("automations.create", { ...automation, cronExpr: "oops" }),
  ).rejects.toThrow(/cron/)
  await expect(
    call("automations.create", { ...automation, timezone: "Bad/Zone" }),
  ).rejects.toThrow(/timezone/)
  const { id, nextRunAt } = await call("automations.create", {
    ...automation,
    cronExpr: "0 9 * * *",
    timezone: "Asia/Tokyo",
  })
  expect(nextRunAt).toBe("2026-12-02T00:00:00.000Z")
  await call("automations.update", {
    id,
    patch: { cronExpr: "* * * * * *", enabled: false },
  })
  expect(items[0].nextRunAt).toBeNull()
  await vi.advanceTimersByTimeAsync(1000)
  expect(runs).toHaveLength(0)
  await call("automations.update", { id, patch: { enabled: true } })
  await vi.advanceTimersByTimeAsync(1000)
  expect(runs).toHaveLength(1)
  await call("automations.delete", { id })
  await vi.advanceTimersByTimeAsync(1000)
  expect(runs).toHaveLength(1)
  close()
  expect(vi.getTimerCount()).toBe(0)
})
it("claims a persisted overdue occurrence before dispatch and never creates a second run", async () => {
  vi.useFakeTimers()
  vi.setSystemTime(new Date("2026-12-01T01:00:15Z"))
  const scheduledFor = "2026-12-01T01:00:00.000Z"
  const { dispatch, runs } = await setup(
    true,
    [],
    [],
    [],
    [{ id: "auto", ...automation, nextRunAt: scheduledFor }],
  )
  await vi.advanceTimersByTimeAsync(2000)
  expect(dispatch).toHaveBeenCalledWith("automations.store.claimScheduledRun", {
    automationId: "auto",
    scheduledFor,
    nextRunAt: "2026-12-01T01:01:00.000Z",
  })
  expect(dispatch).not.toHaveBeenCalledWith(
    "automations.store.createRun",
    expect.anything(),
  )
  expect(runs).toMatchObject([{ scheduledFor, status: "running" }])
  expect(dispatch).toHaveBeenCalledWith(
    "channels.postHumanMessage",
    expect.objectContaining({
      executionAttemptId: runs[0].executionAttemptId,
    }),
  )
})

it.each([0, 9])(
  "checks scheduled precondition exit %i outside storage",
  async (code) => {
    vi.useFakeTimers({ toFake: ["Date", "setInterval", "clearInterval"] })
    vi.setSystemTime(new Date("2026-12-01T01:00:59Z"))
    const { call, items, runs, dispatch } = await setup()
    await call("automations.create", {
      ...automation,
      precheckCmd: `exit ${code}`,
    })
    await vi.advanceTimersByTimeAsync(1000)
    await vi.waitFor(() =>
      expect(items[0].lastStatus).toBe(code ? "skipped_precheck" : "running"),
    )
    expect(items[0].lastRunAt).toBe(runs[0].startedAt)
    expect(
      dispatch.mock.calls.filter(([m]) => m === "channel.create"),
    ).toHaveLength(code ? 0 : 1)
    if (code) expect(runs[0].error).toContain("9")
    else
      for (const method of ["channel.create", "thread.create"])
        expect(dispatch).toHaveBeenCalledWith(
          method,
          expect.objectContaining({
            origin: {
              kind: "automation",
              sourceId: items[0].id,
              attemptId: runs[0].executionAttemptId,
            },
          }),
        )
  },
)
it("blocks the scheduled shell precheck when its agent was archived after scheduling", async () => {
  vi.useFakeTimers({ toFake: ["Date", "setInterval", "clearInterval"] })
  vi.setSystemTime(new Date("2026-12-01T01:00:59Z"))
  const { call, agents, runs, dispatch } = await setup()
  await call("automations.create", { ...automation, precheckCmd: "exit 9" })
  agents[1].archivedAt = "2026-12-01T01:00:59Z"
  await vi.advanceTimersByTimeAsync(1000)
  await vi.waitFor(() => expect(runs[0].finishedAt).toBeDefined())
  expect(runs[0]).toMatchObject({
    status: "failed",
    error: expect.stringMatching(/active agent/),
  })
  expect(dispatch).not.toHaveBeenCalledWith("channel.create", expect.anything())
})

it("times out a stalled precheck", async () => {
  vi.useFakeTimers()
  const result = precheck(
    "sleep 90",
    process.cwd(),
    new AbortController().signal,
  )
  vi.advanceTimersByTime(60000)
  await expect(result).resolves.toContain("timed out")
})
it("manual override bypasses the precheck, persists the launch, and preserves latest status across overlapping runs", async () => {
  vi.useFakeTimers()
  const { call, turns, items, runs, dispatch, notify } = await setup()
  const { id } = await call("automations.create", {
    ...automation,
    enabled: false,
    model: "small",
    configOptions: { effort: "low" },
    precheckCmd: "exit 1",
  })
  const first = await call("automations.runNow", { id })
  expect(dispatch).toHaveBeenCalledWith("channels.postHumanMessage", {
    threadId: first.threadId,
    body: automation.prompt,
    executionAttemptId: first.executionAttemptId,
    executionConfig: { model: "small", configOptions: { effort: "low" } },
    expectedAgentId: automation.agentProfileId,
  })
  expect(first).toMatchObject({
    model: "small",
    trigger: "manual",
    status: "running",
    channelId: expect.any(String),
    executionAttemptId: expect.any(String),
    executionMessageId: first.executionAttemptId,
    executionPhase: "running",
    executionAgentId: "a",
  })
  expect(dispatch).toHaveBeenCalledWith(
    "automations.store.createRun",
    expect.objectContaining({
      executionAttemptId: first.executionAttemptId,
      executionPhase: "provisioning",
    }),
  )
  expect(dispatch).toHaveBeenCalledWith("automations.store.updateRun", {
    id: first.id,
    patch: expect.objectContaining({
      executionPhase: "dispatching",
      executionMessageId: first.executionAttemptId,
      threadId: first.threadId,
    }),
  })
  const second = await call("automations.runNow", { id })
  turns.set(String(second.threadId), "failed")
  await notify(second.threadId)
  turns.set(String(first.threadId), "completed")
  await notify(first.threadId)
  expect(runs[0]).toMatchObject({
    status: "completed",
    finishedAt: expect.any(String),
  })
  expect(items[0].lastStatus).toBe("failed")
})
it("only registers automation methods and previews validated Croner occurrences", async () => {
  vi.useFakeTimers()
  vi.setSystemTime(new Date("2026-12-01T01:00:00Z"))
  const { call, methods, dispatch } = await setup()
  expect(
    [...methods.keys()].every((key) => key.startsWith("automations.")),
  ).toBe(true)
  expect(await call("automations.capabilities")).toEqual({
    canEnqueueTodo: true,
  })
  expect(
    await call("automations.previewNextRun", {
      cronExpr: "0 9 * * *",
      timezone: "Asia/Tokyo",
    }),
  ).toEqual({ valid: true, nextRunAt: "2026-12-02T00:00:00.000Z" })
  for (const input of [
    { cronExpr: "oops" },
    { cronExpr: "0 9 * * *", timezone: "Bad/Zone" },
  ])
    expect(await call("automations.previewNextRun", input)).toMatchObject({
      valid: false,
      error: expect.any(String),
    })
  expect(dispatch.mock.calls.some(([m]) => m.startsWith("todos."))).toBe(false)
})
it("persists enqueue with the schedule and keeps it through sparse edits", async () => {
  vi.useFakeTimers()
  vi.setSystemTime(new Date("2026-12-01T01:00:59Z"))
  const { call, dispatch, runs, items } = await setup()
  const { id } = await call("automations.create", {
    ...automation,
    action: "enqueue_todo",
  })
  expect(items[0]).toMatchObject({ action: "enqueue_todo", enabled: true })
  await call("automations.update", { id, patch: { name: "Review" } })
  expect(await call("automations.list")).toMatchObject([
    { id, action: "enqueue_todo" },
  ])
  await vi.advanceTimersByTimeAsync(1000)
  expect(dispatch).toHaveBeenCalledWith("todos.create", {
    workspaceId: "w",
    title: "Review",
    prompt: automation.prompt,
    agentProfileId: "a",
    isolation: "shared",
    priority: "normal",
    status: "backlog",
    createdByKind: "automation",
    assigneeKind: "agent",
    sourceRef: `automation:${id}`,
  })
  expect(runs).toMatchObject([
    {
      status: "completed",
      trigger: "schedule",
      finishedAt: expect.any(String),
    },
  ])
  expect(items[0].lastStatus).toBe("completed")
  expect(dispatch).not.toHaveBeenCalledWith("channel.create", expect.anything())
  await call("automations.delete", { id })
  expect(items).toHaveLength(0)
})
it("reports missing todos for a saved action and allows switching to thread execution", async () => {
  const { call, dispatch } = await setup(false)
  expect(await call("automations.capabilities")).toEqual({
    canEnqueueTodo: false,
  })
  const { id } = await call("automations.create", {
    ...automation,
    action: "enqueue_todo",
  })
  expect(await call("automations.runNow", { id })).toMatchObject({
    status: "failed",
    error: expect.stringContaining("heph.todos"),
  })
  expect(dispatch).not.toHaveBeenCalledWith("channel.create", expect.anything())
  await call("automations.update", { id, patch: { action: "run_thread" } })
  expect(await call("automations.runNow", { id })).toMatchObject({
    status: "running",
  })
})
it("recovers a missed thread completion on the 60s safety sweep", async () => {
  vi.useFakeTimers()
  const { call, turns, runs } = await setup()
  const { id } = await call("automations.create", {
    ...automation,
    enabled: false,
  })
  const row = await call("automations.runNow", { id })
  await vi.advanceTimersByTimeAsync(0)
  turns.set(String(row.threadId), "completed")
  await vi.advanceTimersByTimeAsync(59_999)
  expect(runs[0].status).toBe("running")
  await vi.advanceTimersByTimeAsync(1)
  expect(runs[0].status).toBe("completed")
})
it("records a failed run if todos becomes unavailable after discovery", async () => {
  const { call, createTodo } = await setup()
  createTodo.mockRejectedValueOnce({ code: -32601 })
  const { id } = await call("automations.create", {
    ...automation,
    action: "enqueue_todo",
  })
  expect(await call("automations.runNow", { id })).toMatchObject({
    status: "failed",
    error: expect.stringContaining("heph.todos"),
  })
})
it.each([
  ["queued", "provisioning", undefined, undefined],
  ["queued", "provisioning", "thread", undefined],
  ["queued", "provisioning", "thread", "tree"],
  ["running", "dispatching", "thread", "tree"],
  ["running", "running", "thread", "tree"],
] as const)(
  "fails interrupted %s / %s with thread %s and tree %s on restart",
  async (status, executionPhase, threadId, worktreeId) => {
    const { runs, dispatch } = await setup(true, [
      {
        id: "run",
        automationId: "auto",
        status,
        executionPhase,
        threadId,
        worktreeId,
        executionAttemptId: "attempt",
        executionMessageId: "attempt",
        executionAgentId: "a",
      },
    ])
    expect(runs[0]).toMatchObject({
      status: "failed",
      finishedAt: expect.any(String),
    })
    expect(dispatch).not.toHaveBeenCalledWith(
      "channels.postHumanMessage",
      expect.anything(),
    )
  },
)

const activeRun = {
  id: "run",
  automationId: "auto",
  status: "running",
  executionPhase: "running",
  threadId: "thread",
  executionAttemptId: "attempt",
  executionMessageId: "attempt",
  executionAgentId: "a",
}

it.each(["running", "dispatching"])(
  "reconciles the exact message and agent after restart while %s",
  async (executionPhase) => {
    const { runs } = await setup(
      true,
      [{ ...activeRun, executionPhase }],
      [
        {
          id: "unrelated",
          agentProfileId: "a",
          triggerMessageId: "other",
          status: "failed",
        },
        {
          id: "wrong-agent",
          agentProfileId: "b",
          triggerMessageId: "attempt",
          status: "failed",
        },
        {
          id: "matched",
          agentProfileId: "a",
          triggerMessageId: "attempt",
          status: "completed",
        },
      ],
    )
    expect(runs[0]).toMatchObject({
      status: "completed",
      executionTurnId: "matched",
    })
  },
)

it.each(["cancelled", "failed"])(
  "keeps paused work queued after restart and settles a later %s delivery",
  async (status) => {
    vi.useFakeTimers()
    const delivery = {
      messageId: "attempt",
      agentProfileId: "a",
      status: "paused",
      errorMessage: "",
    }
    const { runs, items, dispatch, notify } = await setup(
      true,
      [{ ...activeRun, executionPhase: "dispatching" }],
      [],
      [
        { ...delivery, messageId: "other", status: "failed" },
        { ...delivery, agentProfileId: "other", status: "failed" },
        delivery,
      ],
    )
    expect(runs[0].status).toBe("queued")
    expect(items[0].lastStatus).toBe("queued")
    expect(runs[0].finishedAt).toBeUndefined()
    delivery.status = status
    if (status === "failed") delivery.errorMessage = "Agent archived"
    await notify(activeRun.threadId)
    expect(runs[0]).toMatchObject({ status, finishedAt: expect.any(String) })
    if (status === "failed") expect(runs[0].error).toBe("Agent archived")
    expect(items[0].lastStatus).toBe(status)
    expect(dispatch).not.toHaveBeenCalledWith(
      "channels.postHumanMessage",
      expect.anything(),
    )
  },
)

it("follows a resumed queue through a live turn to completion without replay", async () => {
  vi.useFakeTimers()
  const delivery = {
    messageId: "attempt",
    agentProfileId: "a",
    status: "paused",
  }
  const turns: Row[] = []
  const { runs, items, dispatch, notify } = await setup(
    true,
    [{ ...activeRun, status: "queued" }],
    turns,
    [delivery],
  )
  expect(runs[0].status).toBe("queued")
  delivery.status = "claimed"
  await notify(activeRun.threadId)
  expect(runs[0].status).toBe("queued")
  turns.push({
    id: "resumed",
    agentProfileId: "a",
    triggerMessageId: "attempt",
    status: "running",
  })
  delivery.status = "dispatched"
  await notify(activeRun.threadId)
  expect(runs[0]).toMatchObject({
    status: "running",
    executionTurnId: "resumed",
  })
  expect(items[0].lastStatus).toBe("running")
  turns[0].status = "completed"
  await notify(activeRun.threadId)
  expect(runs[0].status).toBe("completed")
  expect(dispatch).not.toHaveBeenCalledWith(
    "channels.postHumanMessage",
    expect.anything(),
  )
})

it.each([0, 3000])(
  "retains committed cancellation when ACP rejects after %i ms",
  async (delay) => {
    vi.useFakeTimers()
    const { call, runs, dispatch, turns } = await setup()
    const { id } = await call("automations.create", {
      ...automation,
      enabled: false,
    })
    const pending = Promise.withResolvers<never>()
    const original = dispatch.getMockImplementation()
    if (!original) throw new Error("Missing dispatch")
    dispatch.mockImplementation((method, input) =>
      method === "channels.postHumanMessage"
        ? pending.promise
        : original(method, input),
    )
    const run = await call("automations.runNow", { id })
    turns.set(String(run.threadId), "cancelled")
    await vi.advanceTimersByTimeAsync(delay)
    pending.reject(new Error("ACP session stopped"))
    await vi.advanceTimersByTimeAsync(0)
    expect(runs[0]).toMatchObject({
      status: "cancelled",
      executionTurnId: "turn",
    })
    expect(runs[0].error).toBeUndefined()
  },
)

const caller: AgentToolCallerContext = {
  workspaceId: "w",
  channelId: "c",
  threadId: "t",
  agentProfileId: "a",
  permissionPolicy: "ask",
  isSubagent: false,
  signal: new AbortController().signal,
}
const request = {
  name: "Triage",
  agentProfileId: "reviewer",
  prompt: "Find bugs",
  isolation: "worktree",
  scheduleKind: "cron",
  cronExpression: "15 2 * * *",
  timezone: "UTC",
  precheckCommand: "echo secret",
}

it("exposes only lead automation tools and previews a scoped cron creation", async () => {
  vi.useFakeTimers()
  vi.setSystemTime(new Date("2026-12-01T01:00:00Z"))
  const { tools, findTool, items, call } = await setup()
  expect(
    [...tools.values()].map(({ name, risk, roleScope }) => [
      name,
      risk,
      roleScope,
    ]),
  ).toEqual([
    ["automation_list", "read", "lead"],
    ["automation_create", "confirm", "lead"],
    ["automation_update", "confirm", "lead"],
    ["automation_toggle", "confirm", "lead"],
    ["automation_run_now", "confirm", "lead"],
  ])
  for (const tool of tools.values()) {
    expect(tool.inputJsonSchema.type).toBe("object")
    expect(() => tool.parseInput?.({ workspaceId: "other" })).toThrow()
  }
  const create = findTool("automation_create")
  expect(() =>
    create.parseInput?.({ ...request, workspaceId: "other" }),
  ).toThrow()
  expect(() =>
    create.parseInput?.({ ...request, cronExpression: undefined }),
  ).toThrow()
  const parsed = create.parseInput?.(request)
  const preview = await create.confirmSummary?.(parsed, caller)
  expect(preview?.title).toContain("Triage")
  for (const field of [
    "15 2 * * *",
    "UTC",
    "2026-12-01T02:15:00.000Z",
    "reviewer",
    "worktree",
    "Action: run_thread",
    "Revision: new",
    "Find bugs",
    "echo secret",
  ])
    expect(preview?.detail).toContain(field)
  expect(items).toHaveLength(0)
  const result = await create.handler(parsed, caller)
  expect(items[0]).toMatchObject({
    workspaceId: "w",
    cronExpr: request.cronExpression,
    precheckCmd: request.precheckCommand,
    enabled: true,
  })
  await call("automations.create", {
    ...automation,
    workspaceId: "other",
    agentProfileId: "foreign",
  })
  const rows = await findTool("automation_list").handler({}, caller)
  expect(rows).toEqual([result])
  expect(rows).toEqual([
    {
      id: items[0].id,
      action: "run_thread",
      model: null,
      configOptions: null,
      updatedAt: "2026-12-01T01:00:00.000Z",
      name: "Triage",
      scheduleKind: "cron",
      cronExpression: request.cronExpression,
      intervalMinutes: null,
      enabled: true,
      lastStatus: null,
      nextRunAt: "2026-12-01T02:15:00.000Z",
      agentProfileId: "reviewer",
      isolation: "worktree",
    },
  ])
})

it("checks workspace for both confirmation and execution even if approval is skipped", async () => {
  const { findTool, call, items, runs } = await setup()
  const { id } = await call("automations.create", {
    ...automation,
    workspaceId: "other",
    agentProfileId: "foreign",
  })
  for (const [name, input] of [
    ["automation_update", { id, patch: { enabled: false } }],
    ["automation_toggle", { id, enabled: false }],
    ["automation_run_now", { id }],
  ] as const) {
    const tool = findTool(name)
    await expect(tool.confirmSummary?.(input, caller)).rejects.toThrow(
      "Automation not found",
    )
    await expect(tool.handler(input, caller)).rejects.toThrow(
      "Automation not found",
    )
  }
  expect(items[0].enabled).toBe(true)
  expect(runs).toHaveLength(0)
})

it("rechecks an agent archived while automation approval was pending", async () => {
  const { findTool, agents, items } = await setup()
  const approval = await findTool("automation_create").prepare?.(
    request,
    caller,
  )
  if (!approval?.execute) throw new Error("Missing approval")
  agents[0].archivedAt = "2026-12-01"
  await expect(approval.execute()).rejects.toThrow(/active agent/)
  expect(items).toHaveLength(0)
})

it("reviews model, options and fast schedules, then lists overrides without secrets", async () => {
  const { findTool } = await setup()
  const create = findTool("automation_create")
  const input = {
    ...request,
    cronExpression: "* * * * *",
    model: " small ",
    configOptions: { effort: "low" },
  }
  const approval = await create.prepare?.(input, caller)
  if (!approval?.execute) throw new Error("Missing approval")
  expect(approval.confirm?.detail).toContain("Runs every 1 min")
  expect(approval.confirm?.detail).toContain("Model: small")
  expect(approval.confirm?.detail).toContain("effort: low")
  input.configOptions.effort = "high"
  await approval.execute()
  const rows = await findTool("automation_list").handler({}, caller)
  expect(rows).toMatchObject([
    { model: "small", configOptions: { effort: "low" } },
  ])
  expect(JSON.stringify(rows)).not.toContain("secret")
  expect(() =>
    create.parseInput?.({
      ...input,
      configOptions: { permissionPolicy: "full_access" },
    }),
  ).toThrow()
  await expect(
    create.handler({ ...input, action: "enqueue_todo" }, caller),
  ).rejects.toThrow(/enqueue_todo/)
})

it("shows only effective changes, binds reviewed options and clears overrides on null", async () => {
  const { findTool, call, items } = await setup()
  const { id } = await call("automations.create", {
    ...automation,
    enabled: false,
    precheckCmd: "echo secret",
  })
  const update = findTool("automation_update")
  const patch = {
    model: "mini",
    configOptions: { effort: "low" },
    prompt: automation.prompt,
    enabled: true,
    scheduleKind: "interval",
    intervalMinutes: 2,
  }
  const prepared = await update.prepare?.({ id, patch }, caller)
  if (!prepared?.execute) throw new Error("Missing approval")
  const detail = prepared.confirm?.detail
  expect(detail).toContain("Model: Default → mini")
  expect(detail).toContain("effort: Default → low")
  expect(detail).toContain("Enabled: false → true")
  expect(detail).toContain("Runs every 2 min")
  expect(detail).not.toMatch(/secret|Find bugs|Isolation|Agent|Action/)
  patch.configOptions.effort = "high"
  expect(await prepared.execute()).toMatchObject({
    id,
    model: "mini",
    configOptions: { effort: "low" },
    intervalMinutes: 2,
    enabled: true,
  })
  expect(
    await update.handler({ id, patch: { name: "Renamed" } }, caller),
  ).toMatchObject({
    name: "Renamed",
    model: "mini",
    configOptions: { effort: "low" },
  })
  await expect(
    update.handler({ id, patch: { action: "enqueue_todo" } }, caller),
  ).rejects.toThrow(/enqueue_todo/)
  expect(
    await update.handler(
      {
        id,
        patch: {
          model: null,
          configOptions: null,
          scheduleKind: "manual",
          precheckCommand: null,
        },
      },
      caller,
    ),
  ).toMatchObject({
    model: null,
    configOptions: null,
    scheduleKind: "manual",
    cronExpression: null,
  })
  expect(items[0]).toMatchObject({ precheckCmd: null })
})

it("rejects invalid updates, foreign or archived agents, and stale revisions", async () => {
  const { findTool, call, items } = await setup()
  const { id } = await call("automations.create", automation)
  const update = findTool("automation_update")
  for (const patch of [
    {},
    { lastStatus: "failed" },
    { updatedAt: "now" },
    { name: automation.name },
    { scheduleKind: "interval" },
    { cronExpression: "invalid" },
    { agentProfileId: "foreign" },
    { agentProfileId: "archived" },
  ]) {
    await expect(update.handler({ id, patch }, caller)).rejects.toThrow()
  }
  for (const patch of [{ updatedAt: "changed" }, { prompt: "edited" }]) {
    const prepared = await update.prepare?.(
      { id, patch: { agentProfileId: "reviewer" } },
      caller,
    )
    if (!prepared?.execute) throw new Error("Missing approval")
    items[0] = { ...items[0], ...patch }
    await expect(prepared.execute()).rejects.toThrow(/changed during approval/)
  }
  expect(items[0].agentProfileId).toBe("a")
})

it("names the target and state before toggling and running manually", async () => {
  const { findTool, call, items, runs } = await setup()
  const { id } = await call("automations.create", automation)
  const toggle = findTool("automation_toggle")
  for (const enabled of [false, true]) {
    const input = { id, enabled }
    expect(await toggle.confirmSummary?.(input, caller)).toMatchObject({
      title: `${enabled ? "Enable" : "Disable"} automation “Triage”`,
    })
    expect(items[0].enabled).toBe(!enabled)
    expect(await toggle.handler(input, caller)).toMatchObject({ id, enabled })
    expect(items[0].enabled).toBe(enabled)
  }
  const run = findTool("automation_run_now")
  expect(await run.confirmSummary?.({ id }, caller)).toMatchObject({
    title: "Run automation “Triage” now",
  })
  expect(runs).toHaveLength(0)
  expect(await run.handler({ id }, caller)).toMatchObject({
    automationId: id,
    trigger: "manual",
    workspaceId: "w",
  })
  expect(runs).toHaveLength(1)
})

it("rejects missing caller scope before reading an automation", async () => {
  const { findTool, call, dispatch } = await setup()
  const { id } = await call("automations.create", automation)
  const run = findTool("automation_run_now")
  dispatch.mockClear()
  const invalid = { ...caller, workspaceId: "" }
  await expect(run.confirmSummary?.({ id }, invalid)).rejects.toThrow()
  await expect(run.handler({ id }, invalid)).rejects.toThrow()
  expect(dispatch).not.toHaveBeenCalled()
})

it("uses exact UTC cron steps for aligned intervals and rejects uneven intervals", async () => {
  const { findTool } = await setup()
  const create = findTool("automation_create")
  const interval = {
    ...request,
    cronExpression: undefined,
    scheduleKind: "interval",
    timezone: undefined,
  }
  for (const minutes of [0, 7, 90, 1500]) {
    expect(() =>
      create.parseInput?.({ ...interval, intervalMinutes: minutes }),
    ).toThrow()
  }
  for (const [intervalMinutes, cronExpression] of [
    [15, "*/15 * * * *"],
    [120, "0 */2 * * *"],
    [1440, "0 0 * * *"],
  ] as const) {
    const input = create.parseInput?.({ ...interval, intervalMinutes })
    const preview = await create.confirmSummary?.(input, caller)
    expect(preview?.detail).toContain(cronExpression)
    expect(preview?.detail).toContain(`every ${intervalMinutes} minutes`)
    expect(await create.handler(input, caller)).toMatchObject({
      intervalMinutes,
      cronExpression,
      scheduleKind: "cron",
    })
  }
})

it("rejects stale approvals for edits including action-only changes", async () => {
  const { findTool, call, items, runs, createTodo } = await setup()
  const { id } = await call("automations.create", automation)
  for (const patch of [{ prompt: "new task" }, { action: "enqueue_todo" }]) {
    const toggle = await findTool("automation_toggle").prepare?.(
      { id, enabled: false },
      caller,
    )
    const run = await findTool("automation_run_now").prepare?.({ id }, caller)
    if (!toggle?.execute || !run?.execute)
      throw new Error("missing prepared tools")
    await call("automations.update", { id, patch })
    await expect(toggle.execute()).rejects.toThrow(/changed during approval/)
    await expect(run.execute()).rejects.toThrow(/changed during approval/)
    expect(items[0].enabled).toBe(true)
    expect(runs).toHaveLength(0)
    expect(createTodo).not.toHaveBeenCalled()
  }
})

it("creates exactly the reviewed automation when the input is mutated", async () => {
  const { findTool, items } = await setup()
  const create = findTool("automation_create")
  const input = create.parseInput?.(request) as typeof request
  const prepared = await create.prepare?.(input, caller)
  if (!prepared?.execute) throw new Error("missing preparation")
  input.prompt = "changed"
  await prepared.execute()
  expect(items[0].prompt).toBe(request.prompt)
})

it("presents enqueue semantics and revision for each agent tool", async () => {
  const { findTool, items } = await setup()
  const create = findTool("automation_create")
  const input = { ...request, action: "enqueue_todo" }
  const parsed = create.parseInput?.(input)
  const preview = await create.confirmSummary?.(parsed, caller)
  await create.handler(parsed, caller)
  const { id, updatedAt } = items[0]
  expect(await findTool("automation_list").handler({}, caller)).toMatchObject([
    {
      action: input.action,
      agentProfileId: input.agentProfileId,
      isolation: input.isolation,
      updatedAt,
    },
  ])
  const toggle = await findTool("automation_toggle").confirmSummary?.(
    { id, enabled: false },
    caller,
  )
  const run = await findTool("automation_run_now").confirmSummary?.(
    { id },
    caller,
  )
  for (const detail of [preview?.detail, toggle?.detail, run?.detail]) {
    expect(detail).toContain("Action: enqueue_todo")
    expect(detail).toContain("Agent: reviewer")
    expect(detail).toContain("Isolation: worktree")
  }
  for (const detail of [toggle?.detail, run?.detail])
    expect(detail).toContain(String(updatedAt))
})

it("cleans up a pending launch on deletion without posting to the new thread", async () => {
  const { call, dispatch } = await setup()
  const { id } = await call("automations.create", automation)
  const created = Promise.withResolvers<{ id: string }>()
  const original = dispatch.getMockImplementation()
  if (!original) throw new Error("Missing mock")
  dispatch.mockImplementation(async (method, input) => {
    if (method === "thread.create") return created.promise
    return original(method, input)
  })
  const pending = call("automations.runNow", { id })
  await vi.waitFor(() =>
    expect(dispatch).toHaveBeenCalledWith("thread.create", expect.anything()),
  )
  await call("automations.delete", { id })
  created.resolve({ id: "pending" })
  await expect(pending).rejects.toThrow()
  expect(dispatch).toHaveBeenCalledWith("thread.delete", {
    threadId: "pending",
  })
  expect(dispatch).toHaveBeenCalledWith("channel.delete", {
    channelId: expect.any(String),
  })
  expect(dispatch).not.toHaveBeenCalledWith(
    "channels.postHumanMessage",
    expect.anything(),
  )
})
