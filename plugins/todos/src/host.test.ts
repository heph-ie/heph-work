import type {
  GateHook,
  HephHostContext,
  RpcMethodSpec,
} from "@heph/plugin-sdk/host"
import type { StoreDomainEvent } from "@heph/protocol"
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
const cleanups = new Set<() => void>()
afterEach(() => {
  for (const close of cleanups) close()
  cleanups.clear()
  vi.useRealTimers()
})

async function setup(worktree?: () => Promise<{ id: string }>) {
  const methods = new Map<string, RpcMethodSpec>()
  let hook: GateHook
  let count = 0
  const tasks: Row[] = []
  const turns = new Map<string, string>()
  const unsubscribe = vi.fn()
  const writeJson = vi.fn()
  const dispatch = vi.fn(
    async (method: string, input: Record<string, unknown> = {}) => {
      if (method === "worktree.create" && worktree) return worktree()
      if (method === "workspace.resolveRoot") return { rootPath: process.cwd() }
      if (method === "channels.postHumanMessage") return {}
      if (method === "turn.listByThread")
        return [{ status: turns.get(String(input.threadId)) }]
      if (!method.includes(".store.")) return { id: String(++count) }
      const rows = tasks
      const index = rows.findIndex((r) => r.id === input.id)
      switch (method.split(".").at(-1)) {
        case "get":
          return rows[index]
        case "list":
          return rows.filter((r) => !input.status || r.status === input.status)
        case "findRunningByThread":
          return rows.find(
            (r) => r.threadId === input.threadId && r.status === "running",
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
  const close = await host({
    rpc: {
      dispatch,
      register: (spec: RpcMethodSpec) => methods.set(spec.method, spec),
    },
    gates: {
      registerHook: (fn: GateHook) => {
        hook = fn
        return unsubscribe
      },
    },
    storage: { readJson: () => undefined, writeJson },
    logger: vi.fn(),
  } as unknown as HephHostContext)
  cleanups.add(close)
  const call = async (method: string, input: unknown = {}) =>
    (await methods.get(method)?.handler(input)) as Row
  const emit = (threadId: unknown, type: string, status?: string) =>
    hook({ type, payload: { turn: { threadId, status } } } as StoreDomainEvent)
  return { call, emit, close, dispatch, turns, tasks, writeJson, unsubscribe }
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

it("joins an auto-run during checkout without launching twice", async () => {
  let release!: (result: { id: string }) => void
  const blocked = new Promise<{ id: string }>((resolve) => {
    release = resolve
  })
  const { call, dispatch } = await setup(() => blocked)
  await call("todos.queueConfig", { autoRun: true })
  const { id } = await call("todos.create", { ...task, status: "backlog" })
  const run = call("todos.start", { id })
  await vi.waitFor(() =>
    expect(dispatch.mock.calls.map(([method]) => method)).toContain(
      "worktree.create",
    ),
  )
  release({ id: "wt" })
  const running = await run
  expect(running).toMatchObject({
    status: "running",
    threadId: expect.any(String),
    worktreeId: "wt",
  })
  expect(await call("todos.start", { id })).toEqual(running)
  expect(
    dispatch.mock.calls.filter(([m]) => m === "channels.postHumanMessage"),
  ).toHaveLength(1)
})

it("claims a worktree task once and reconciles missed completion through the daemon", async () => {
  vi.useFakeTimers()
  const { call, dispatch, tasks, turns } = await setup()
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
  turns.set(String(tasks[0].threadId), "completed")
  await vi.advanceTimersByTimeAsync(3000)
  expect(tasks[0].status).toBe("review")
})
it("caps concurrent auto-runs and refills the queue on terminal events", async () => {
  const { call, tasks, emit, writeJson } = await setup()
  await call("todos.queueConfig", { autoRun: true })
  expect(writeJson).toHaveBeenCalledWith("queue", {
    autoRun: true,
    maxConcurrent: 2,
  })
  await Promise.all(Array.from({ length: 5 }, () => call("todos.create", task)))
  await vi.waitFor(() =>
    expect(tasks.filter((t) => t.threadId)).toHaveLength(2),
  )
  await emit(tasks[0].threadId, "turn.completed", "completed")
  await emit(tasks[1].threadId, "turn.completed", "failed")
  await vi.waitFor(() =>
    expect(tasks.filter((t) => t.threadId)).toHaveLength(4),
  )
  await emit(tasks[2].threadId, "turn.cancelled")
  expect(tasks.map((t) => t.status)).toEqual([
    "review",
    "failed",
    "cancelled",
    "running",
    "running",
  ])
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

it("starts a shared thread, handles failures and ignores late events after retry", async () => {
  const { call, dispatch, emit, tasks } = await setup()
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
  })
  expect(dispatch.mock.calls.map(([method]) => method)).not.toContain(
    "worktree.create",
  )
  await emit(run.threadId, "turn.failed")
  expect(tasks[0].status).toBe("failed")
  const retry = await call("todos.start", { id })
  await emit(run.threadId, "turn.completed")
  expect(tasks[0].status).toBe("running")
  await emit(retry.threadId, "turn.completed")
  expect(tasks[0].status).toBe("review")
})

it("honors priority and a custom limit, validates settings and disposes the hook and poll", async () => {
  vi.useFakeTimers()
  const { call, close, tasks, unsubscribe } = await setup()
  expect(await call("todos.queueConfig")).toEqual({
    autoRun: false,
    maxConcurrent: 2,
  })
  await expect(
    call("todos.queueConfig", { maxConcurrent: 0 }),
  ).rejects.toThrow()
  await call("todos.create", task)
  await call("todos.create", { ...task, priority: "high" })
  await call("todos.queueConfig", { autoRun: true, maxConcurrent: 1 })
  await vi.advanceTimersByTimeAsync(0)
  expect(tasks.map((t) => t.status)).toEqual(["backlog", "running"])
  close()
  cleanups.delete(close)
  expect(unsubscribe).toHaveBeenCalledTimes(1)
  expect(vi.getTimerCount()).toBe(0)
})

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
  expect(dispatch.mock.calls.map(([method]) => method)).not.toContain(
    "channels.postHumanMessage",
  )
})

it("fails closed on checkout errors and gives the queue slot to the next task", async () => {
  const { call, dispatch, tasks } = await setup(async () => {
    throw new Error("checkout failed")
  })
  await call("todos.create", { ...task, priority: "high" })
  await call("todos.create", { ...task, isolation: "shared" })
  await call("todos.queueConfig", { autoRun: true, maxConcurrent: 1 })
  await vi.waitFor(() => expect(tasks[1].threadId).toBeTruthy())
  expect(tasks.map((t) => t.status)).toEqual(["failed", "running"])
  expect(
    dispatch.mock.calls.filter(([m]) => m === "channels.postHumanMessage"),
  ).toHaveLength(1)
})
