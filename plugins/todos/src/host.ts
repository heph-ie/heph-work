import {
  defineHostPlugin,
  type GateHook,
  type HephHostContext,
} from "@heph/plugin-sdk/host"
import {
  type Turn,
  type WorkTodo,
  WorkTodoCreateSchema,
  type WorkTodoPatch,
  WorkTodoPatchSchema,
} from "@heph/protocol"
import { z } from "zod"
import { launch } from "./launch.js"

const byId = z.object({ id: z.string().min(1) })
const queueSchema = z.object({
  autoRun: z.boolean(),
  maxConcurrent: z.number().int().positive(),
})
const now = () => new Date().toISOString()
const priority = { high: 0, normal: 1, low: 2 }

export default defineHostPlugin(async (ctx: HephHostContext) => {
  const controller = new AbortController()
  const { signal } = controller
  const report = (err: unknown) => ctx.logger("Tasks", err)
  const call = <T>(method: string, input: unknown = {}) =>
    ctx.rpc.dispatch(method, input) as Promise<T>
  const rpc = (method: string, handler: (input: unknown) => unknown) =>
    ctx.rpc.register({ method, handler })
  const updateTask = (id: string, patch: WorkTodoPatch) =>
    call<WorkTodo>("todos.store.update", { id, patch })
  // Serialize queue claims and state changes. Git setup and agent turns run outside this section.
  let tail = Promise.resolve()
  function serial<T>(fn: () => Promise<T>) {
    const result = tail.then(fn)
    tail = result.then(
      () => {},
      () => {},
    )
    return result
  }
  let config = queueSchema.parse(
    ctx.storage.readJson("queue") ?? { autoRun: false, maxConcurrent: 2 },
  )
  // A user may move or delete a card while Git is creating its worktree.
  // Only the current claim can bind a thread and send the prompt.
  const pending = new Map<string, WorkTodo>()
  const autoStarts = new WeakMap<WorkTodo, Promise<WorkTodo>>()
  async function claim(id: string) {
    const task = await updateTask(id, {
      status: "running",
      threadId: null,
      channelId: null,
      worktreeId: null,
      completedAt: null,
    })
    pending.set(id, task)
    return task
  }
  async function start(claimed: WorkTodo) {
    const { id } = claimed
    let task = claimed
    try {
      const { posted } = await launch(
        ctx,
        task,
        async ({ note, ...ids }) => {
          task = await serial(async () => {
            if (pending.get(id) !== claimed || signal.aborted)
              throw new Error("Task launch superseded")
            return updateTask(id, {
              ...ids,
              ...(note ? { sourceRef: task.sourceRef ?? note } : {}),
            })
          })
        },
        signal,
      )
      monitor(task.threadId, posted)
      return task
    } catch (err) {
      report(err)
      const failed = await serial(async () => {
        if (pending.get(id) !== claimed || signal.aborted) throw err
        return updateTask(id, { status: "failed" })
      })
      void drain().catch(report)
      return failed
    } finally {
      if (pending.get(id) === claimed) pending.delete(id)
    }
  }
  async function drain() {
    if (!config.autoRun || signal.aborted) return
    const tasks = await serial(async () => {
      const all = await call<WorkTodo[]>("todos.store.list")
      const available =
        config.maxConcurrent - all.filter((t) => t.status === "running").length
      if (!config.autoRun || available <= 0 || signal.aborted) return []
      return Promise.all(
        all
          .filter((t) => t.status === "backlog")
          .sort((a, b) => priority[a.priority] - priority[b.priority])
          .slice(0, available)
          .map((t) => claim(t.id).catch(report)),
      )
    })
    for (const task of tasks) {
      if (!task) continue
      const launch = start(task)
      autoStarts.set(task, launch)
      void launch.catch(report)
    }
  }

  type Outcome = "completed" | "cancelled" | "failed"
  async function settle(threadId: string, status: Outcome) {
    if (signal.aborted) return
    await serial(async () => {
      const task = await call<WorkTodo | null>(
        "todos.store.findRunningByThread",
        { threadId },
      )
      if (task)
        await updateTask(task.id, {
          status: status === "completed" ? "review" : status,
        })
    })
    await drain()
  }
  async function inspect(threadId: string) {
    if (signal.aborted) return
    const [turn] = await call<Turn[]>("turn.listByThread", { threadId })
    if (
      turn &&
      (turn.status === "completed" ||
        turn.status === "failed" ||
        turn.status === "cancelled")
    )
      await settle(threadId, turn.status)
  }
  function monitor(threadId: string | undefined, posted: Promise<unknown>) {
    void posted
      .then(
        () => (threadId ? inspect(threadId) : undefined),
        (err) => (threadId ? settle(threadId, "failed") : report(err)),
      )
      .catch(report)
  }
  const onEvent: GateHook = (event) => {
    const type: string = event.type
    if (!["turn.completed", "turn.failed", "turn.cancelled"].includes(type))
      return
    const payload = event.payload as { turn?: Turn; threadId?: string }
    const id = payload.turn?.threadId ?? payload.threadId
    const status =
      type === "turn.completed" ? payload.turn?.status : type.slice(5)
    if (id)
      return settle(
        id,
        status === "failed" || status === "cancelled" ? status : "completed",
      )
  }

  rpc("todos.list", (input) => call("todos.store.list", input))
  rpc("todos.create", async (input) => {
    const fields = z.record(z.unknown()).parse(input)
    // Only a launch claim can enter running and bind a new thread.
    const status =
      fields.status === "review" || fields.status === "done"
        ? fields.status
        : "backlog"
    const data = WorkTodoCreateSchema.parse({
      priority: "normal",
      ...fields,
      status,
      completedAt: status === "done" ? now() : undefined,
    })
    const task = await call<WorkTodo>("todos.store.create", data)
    await drain()
    return task
  })
  rpc("todos.start", async (input) => {
    const { id } = byId.parse(input)
    const result = await serial(async () => {
      const task = await call<WorkTodo | null>("todos.store.get", { id })
      if (task && task.status !== "running") return { claimed: await claim(id) }
      // The queue may have claimed the new card before the editor starts it.
      // Join its launch outside the serial section so it can bind its thread.
      const current = pending.get(id)
      const launching = current && autoStarts.get(current)
      if (launching) return { existing: launching }
      if (task?.threadId) return { existing: task }
      throw new Error("Task is not runnable")
    })
    return result.claimed ? start(result.claimed) : result.existing
  })
  rpc("todos.update", async (input) => {
    const { id, patch } = byId.extend({ patch: z.unknown() }).parse(input)
    const data = WorkTodoPatchSchema.parse(patch)
    if (data.status === "running")
      throw new Error("Use todos.start to run a task")
    if (data.status) data.completedAt = data.status === "done" ? now() : null
    const task = await serial(async () => {
      const updated = await updateTask(id, data)
      if (data.status) pending.delete(id)
      return updated
    })
    await drain()
    return task
  })
  rpc("todos.delete", async (input) => {
    const { id } = byId.parse(input)
    const result = await serial(async () => {
      const deleted = await call("todos.store.delete", { id })
      pending.delete(id)
      return deleted
    })
    await drain()
    return result
  })
  rpc("todos.queueConfig", async (input) => {
    const changes = queueSchema
      .partial()
      .strict()
      .parse(input ?? {})
    if (Object.keys(changes).length) {
      const next = { ...config, ...changes }
      ctx.storage.writeJson("queue", next)
      config = next
      await drain()
    }
    return config
  })

  // The current kernel forwards only gate events. Also recover terminal turns
  // after daemon restarts and when an event was missed.
  async function reconcile() {
    const tasks = await call<WorkTodo[]>("todos.store.list", {
      status: "running",
    })
    for (const item of tasks)
      if (item.threadId) await inspect(item.threadId).catch(report)
  }
  // Core persistence RPCs are registered during synchronous daemon assembly.
  await Promise.resolve()
  for (const task of await call<WorkTodo[]>("todos.store.list", {
    status: "running",
  })) {
    if (!task.threadId) await updateTask(task.id, { status: "failed" })
  }
  await drain()
  const unsubscribe = ctx.gates.registerHook(onEvent)
  let polling = false
  const poll = setInterval(() => {
    if (polling) return
    polling = true
    void reconcile()
      .catch(report)
      .finally(() => {
        polling = false
      })
  }, 3000)
  return () => {
    clearInterval(poll)
    controller.abort()
    pending.clear()
    unsubscribe()
  }
})
