import {
  defineHostPlugin,
  type GateHook,
  type HephHostContext,
} from "@heph/plugin-sdk/host"
import {
  type Automation,
  AutomationCreateSchema,
  type AutomationPatch,
  AutomationPatchSchema,
  type AutomationRun,
  type AutomationRunPatch,
  type Turn,
  type WorkTodo,
  WorkTodoCreateSchema,
  type WorkTodoPatch,
  WorkTodoPatchSchema,
} from "@heph/protocol"
import { z } from "zod"
import { launch, workspaceRoot } from "./launch.js"
import { nextRun, precheck } from "./schedule.js"

const byId = z.object({ id: z.string().min(1) })
const queueSchema = z.object({
  autoRun: z.boolean(),
  maxConcurrent: z.number().int().positive(),
})
const now = () => new Date().toISOString()
const reason = (e: unknown) => (e instanceof Error ? e.message : String(e))
const priority = { high: 0, normal: 1, low: 2 }

export default defineHostPlugin(async (ctx: HephHostContext) => {
  const controller = new AbortController()
  const { signal } = controller
  const schedules = new Map<string, Automation>()
  const report = (err: unknown) => ctx.logger("Automations", err)
  const call = <T>(method: string, input: unknown = {}) =>
    ctx.rpc.dispatch(method, input) as Promise<T>
  const rpc = (method: string, handler: (input: unknown) => unknown) =>
    ctx.rpc.register({ method, handler })
  const update = (id: string, patch: AutomationPatch) =>
    call<Automation>("automations.store.update", { id, patch })
  const updateRun = (id: string, patch: AutomationRunPatch) =>
    call<AutomationRun>("automations.store.updateRun", { id, patch })
  const updateTask = (id: string, patch: WorkTodoPatch) =>
    call<WorkTodo>("todos.store.update", { id, patch })
  async function get(id: string) {
    const item = await call<Automation | null>("automations.store.get", { id })
    if (!item) throw new Error("Automation not found")
    return item
  }
  function arm(item: Automation) {
    if (
      !signal.aborted &&
      item.enabled &&
      item.scheduleKind === "cron" &&
      item.nextRunAt
    )
      schedules.set(item.id, item)
    else schedules.delete(item.id)
    return item
  }
  async function summary(run: AutomationRun) {
    const [latest] = await call<AutomationRun[]>("automations.store.listRuns", {
      automationId: run.automationId,
      limit: 1,
    })
    if (latest?.id === run.id)
      await update(run.automationId, {
        lastRunAt: run.startedAt,
        lastStatus: latest.status,
      })
    return run
  }
  async function finishRun(
    run: AutomationRun,
    status: AutomationRun["status"],
    error?: string,
  ) {
    return summary(
      await updateRun(run.id, {
        status,
        finishedAt: now(),
        ...(error ? { error } : {}),
      }),
    )
  }
  async function run(item: Automation, trigger: "schedule" | "manual") {
    let row = await call<AutomationRun>("automations.store.createRun", {
      automationId: item.id,
      workspaceId: item.workspaceId,
      trigger,
      status: "queued",
    })
    try {
      if (trigger === "schedule" && item.precheckCmd?.trim()) {
        const error = await precheck(
          item.precheckCmd,
          await workspaceRoot(ctx, item.workspaceId),
          signal,
        )
        if (error) return finishRun(row, "skipped_precheck", error)
      }
      const { posted } = await launch(
        ctx,
        item,
        async ({ channelId, threadId, note }) => {
          row = await updateRun(row.id, {
            channelId,
            threadId,
            status: "running",
            error: note,
          })
          await summary(row)
        },
        signal,
      )
      monitor(row.threadId, posted)
      return row
    } catch (err) {
      return finishRun(row, "failed", reason(err))
    }
  }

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
  function claim(id: string) {
    return updateTask(id, {
      status: "running",
      threadId: null,
      channelId: null,
      worktreeId: null,
      completedAt: null,
    })
  }
  async function start(task: WorkTodo) {
    try {
      const { posted } = await launch(
        ctx,
        task,
        async ({ note, ...ids }) => {
          task = await updateTask(task.id, {
            ...ids,
            ...(note ? { sourceRef: task.sourceRef ?? note } : {}),
          })
        },
        signal,
      )
      monitor(task.threadId, posted)
      return task
    } catch (err) {
      report(err)
      const failed = await updateTask(task.id, { status: "failed" })
      void drain().catch(report)
      return failed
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
          .map((t) => claim(t.id)),
      )
    })
    for (const task of tasks) void start(task).catch(report)
  }

  type Outcome = "completed" | "cancelled" | "failed"
  async function settle(threadId: string, status: Outcome, error?: string) {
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
      const row = await call<AutomationRun | null>(
        "automations.store.findRunningByThread",
        { threadId },
      )
      if (row) await finishRun(row, status, error)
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
        (err) =>
          threadId ? settle(threadId, "failed", reason(err)) : report(err),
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

  rpc("automations.list", (input) => call("automations.store.list", input))
  rpc("automations.listRuns", (input) =>
    call(
      "automations.store.listRuns",
      z
        .object({
          automationId: z.string().min(1),
          limit: z.number().int().positive().optional(),
        })
        .strict()
        .parse(input),
    ),
  )
  rpc("automations.create", async (input) => {
    const data = AutomationCreateSchema.parse(input)
    return arm(
      await call<Automation>("automations.store.create", {
        ...data,
        nextRunAt: nextRun(data),
      }),
    )
  })
  rpc("automations.update", (input) =>
    serial(async () => {
      const { id, patch } = byId.extend({ patch: z.unknown() }).parse(input)
      const data = AutomationPatchSchema.parse(patch)
      const nextRunAt = nextRun({ ...(await get(id)), ...data })
      return arm(await update(id, { ...data, nextRunAt: nextRunAt ?? null }))
    }),
  )
  rpc("automations.delete", (input) =>
    serial(async () => {
      const { id } = byId.parse(input)
      const deleted = await call("automations.store.delete", { id })
      schedules.delete(id)
      return deleted
    }),
  )
  rpc("automations.runNow", async (input) =>
    run(await get(byId.parse(input).id), "manual"),
  )
  rpc("todos.list", (input) => call("todos.store.list", input))
  rpc("todos.create", async (input) => {
    const data = WorkTodoCreateSchema.parse({
      priority: "normal",
      ...z.record(z.unknown()).parse(input),
      status: "backlog",
    })
    const task = await call<WorkTodo>("todos.store.create", data)
    await drain()
    return task
  })
  rpc("todos.start", async (input) => {
    const { id } = byId.parse(input)
    return start(
      await serial(async () => {
        const task = await call<WorkTodo>("todos.store.get", { id })
        if (!task || !["backlog", "failed"].includes(task.status))
          throw new Error("Task is not runnable")
        return claim(id)
      }),
    )
  })
  rpc("todos.update", async (input) => {
    const { id, patch } = byId.extend({ patch: z.unknown() }).parse(input)
    const data = WorkTodoPatchSchema.parse(patch)
    if (data.status === "done") data.completedAt = now()
    const task = await serial(() => updateTask(id, data))
    await drain()
    return task
  })
  rpc("todos.delete", async (input) => {
    const result = await serial(() =>
      call("todos.store.delete", byId.parse(input)),
    )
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
    const active = await call<AutomationRun[]>("automations.store.listRuns", {
      active: true,
    })
    const tasks = await call<WorkTodo[]>("todos.store.list", {
      status: "running",
    })
    for (const item of [...active, ...tasks])
      if (item.threadId) await inspect(item.threadId).catch(report)
  }
  async function tick() {
    for (const item of schedules.values()) {
      if (!item.nextRunAt || Date.parse(item.nextRunAt) > Date.now()) continue
      await serial(async () => {
        if (signal.aborted || schedules.get(item.id) !== item) return
        const updated = await update(item.id, {
          nextRunAt: nextRun(item) ?? null,
        })
        arm(updated)
        void run(item, "schedule").catch(report)
      }).catch(report)
    }
  }
  // Core persistence RPCs are registered during synchronous daemon assembly.
  await Promise.resolve()
  for (const item of await call<Automation[]>("automations.store.list")) {
    try {
      const next = nextRun(item)
      arm(
        next === item.nextRunAt
          ? item
          : await update(item.id, { nextRunAt: next ?? null }),
      )
    } catch (err) {
      report(err)
    }
  }
  // A daemon exit during setup leaves no turn to finish these claims.
  // Release their slots without replaying potentially non-idempotent work.
  for (const row of await call<AutomationRun[]>("automations.store.listRuns", {
    active: true,
  })) {
    if (!row.threadId)
      await finishRun(row, "failed", "Daemon stopped before launch")
  }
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
  const timer = setInterval(() => void tick().catch(report), 1000)
  return () => {
    clearInterval(timer)
    clearInterval(poll)
    controller.abort()
    schedules.clear()
    unsubscribe()
  }
})
