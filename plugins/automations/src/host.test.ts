import type {
  AgentToolCallerContext,
  AgentToolSpec,
  GateHook,
  HephHostContext,
  RpcMethodSpec,
} from "@heph/plugin-sdk/host"
import type { StoreDomainEvent } from "@heph/protocol"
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

async function setup(available = true, stored: Record<string, string> = {}) {
  const createTodo = vi.fn(async () => ({ id: "task" }))
  const methods = new Map<string, RpcMethodSpec>()
  let hook: GateHook
  let count = 0
  const runs: Row[] = [],
    items: Row[] = []
  const turns = new Map<string, string>()
  const writeJson = vi.fn()
  const dispatch = vi.fn(
    async (method: string, input: Record<string, unknown> = {}) => {
      if (method === "todos.create") return createTodo()
      if (method === "workspace.resolveRoot") return { rootPath: process.cwd() }
      if (method === "channels.postHumanMessage") return {}
      if (method === "turn.listByThread")
        return [{ status: turns.get(String(input.threadId)) }]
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
                ? r.status === "running"
                : r.automationId === input.automationId,
            )
            .reverse()
            .slice(0, input.limit as number)
        case "findRunningByThread":
          return rows.find(
            (r) => r.threadId === input.threadId && r.status === "running",
          )
        case "create":
        case "createRun": {
          const row = {
            ...input,
            id: String(++count),
            startedAt: new Date().toISOString(),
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
  const close = await host({
    agentTools: {
      register: (spec: AgentToolSpec) => tools.set(spec.name, spec),
    },
    rpc: {
      dispatch,
      has: (method: string) => available && method === "todos.create",
      register: (spec: RpcMethodSpec) => methods.set(spec.method, spec),
    },
    gates: {
      registerHook: (fn: GateHook) => {
        hook = fn
        return () => {}
      },
    },
    storage: { readJson: () => stored, writeJson },
    logger: vi.fn(),
  } as unknown as HephHostContext)
  cleanups.add(close)
  const call = async (method: string, input: unknown = {}) =>
    (await methods.get(method)?.handler(input)) as Row
  const emit = (threadId: unknown, type: string, status?: string) =>
    hook({ type, payload: { turn: { threadId, status } } } as StoreDomainEvent)
  return {
    tools,
    findTool(name: string) {
      const tool = tools.get(name)
      if (!tool) throw new Error(name)
      return tool
    },
    createTodo,
    call,
    emit,
    close,
    dispatch,
    turns,
    methods,
    items,
    runs,
    writeJson,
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
  },
)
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
  const { call, emit, items, runs, dispatch } = await setup()
  const { id } = await call("automations.create", {
    ...automation,
    precheckCmd: "exit 1",
  })
  const first = await call("automations.runNow", { id })
  expect(dispatch).toHaveBeenCalledWith("channels.postHumanMessage", {
    threadId: first.threadId,
    body: automation.prompt,
  })
  expect(first).toMatchObject({
    trigger: "manual",
    status: "running",
    channelId: expect.any(String),
  })
  const second = await call("automations.runNow", { id })
  await emit(second.threadId, "turn.failed")
  await emit(first.threadId, "turn.completed", "completed")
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
it("persists enqueue separately, schedules a backlog task and clears the override on deletion", async () => {
  vi.useFakeTimers()
  vi.setSystemTime(new Date("2026-12-01T01:00:59Z"))
  const { call, dispatch, runs, items, writeJson } = await setup()
  const { id } = await call("automations.create", {
    ...automation,
    action: "enqueue_todo",
  })
  expect(items[0]).not.toHaveProperty("action")
  expect(writeJson).toHaveBeenCalledWith("automation-actions", {
    [id]: "enqueue_todo",
  })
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
  expect(writeJson).toHaveBeenLastCalledWith("automation-actions", {})
})
it("reports missing todos for a saved action and allows switching to thread execution", async () => {
  const { call, dispatch } = await setup(false, { "1": "enqueue_todo" })
  expect(await call("automations.capabilities")).toEqual({
    canEnqueueTodo: false,
  })
  const { id } = await call("automations.create", automation)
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
it("reconciles missed thread completion via polling", async () => {
  vi.useFakeTimers()
  const { call, turns, runs } = await setup()
  const { id } = await call("automations.create", automation)
  const row = await call("automations.runNow", { id })
  turns.set(String(row.threadId), "completed")
  await vi.advanceTimersByTimeAsync(3000)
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
it("disarms an enqueue schedule if its action cannot be saved", async () => {
  vi.useFakeTimers()
  const { call, writeJson, runs, items } = await setup()
  writeJson.mockImplementationOnce(() => {
    throw new Error("storage full")
  })
  await expect(
    call("automations.create", {
      ...automation,
      cronExpr: "* * * * * *",
      action: "enqueue_todo",
    }),
  ).rejects.toThrow("storage full")
  await vi.advanceTimersByTimeAsync(1000)
  expect(runs).toHaveLength(0)
  expect(items[0].enabled).toBe(false)
})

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
  await call("automations.create", { ...automation, workspaceId: "other" })
  const rows = await findTool("automation_list").handler({}, caller)
  expect(rows).toEqual([result])
  expect(rows).toEqual([
    {
      id: items[0].id,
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
  })
  for (const [name, input] of [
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
    const input = { ...interval, intervalMinutes }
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
    if (!toggle || !run) throw new Error("missing prepared tools")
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
  const input = { ...request }
  const prepared = await findTool("automation_create").prepare?.(input, caller)
  if (!prepared) throw new Error("missing preparation")
  input.prompt = "changed"
  await prepared.execute()
  expect(items[0].prompt).toBe(request.prompt)
})
