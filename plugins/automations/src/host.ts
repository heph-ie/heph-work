import { isDeepStrictEqual } from "node:util"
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
} from "@heph/protocol"
import { z } from "zod"
import {
  type AutomationTarget,
  registerAutomationTools,
} from "./agent-tools.js"
import { launch, workspaceRoot } from "./launch.js"
import { nextRun, precheck } from "./schedule.js"

const byId = z.object({ id: z.string().min(1) })
const actionSchema = z.enum(["run_thread", "enqueue_todo"])
type Action = z.infer<typeof actionSchema>
const withAction = z.object({ action: actionSchema.optional() }).passthrough()
const preview = z.object({
  cronExpr: z.string(),
  timezone: z.string().optional(),
})
const now = () => new Date().toISOString()
const reason = (e: unknown) => (e instanceof Error ? e.message : String(e))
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
  const hasTodos = () =>
    "has" in ctx.rpc && typeof ctx.rpc.has === "function"
      ? Boolean(ctx.rpc.has("todos.create"))
      : undefined
  const key = "automation-actions"
  let actions = z.record(actionSchema).parse(ctx.storage.readJson(key) ?? {})
  const actionFor = (id: string) => actions[id] ?? "run_thread"
  function saveAction(id: string, action: Action) {
    if (actionFor(id) === action) return
    const next = { ...actions }
    if (action === "run_thread") delete next[id]
    else next[id] = action
    ctx.storage.writeJson(key, next)
    actions = next
  }
  async function get(id: string, workspaceId?: string) {
    const item = await call<Automation | null>("automations.store.get", { id })
    if (
      !item ||
      (workspaceId !== undefined && item.workspaceId !== workspaceId)
    )
      throw new Error("Automation not found")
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
  async function run(
    item: Automation,
    trigger: "schedule" | "manual",
    action = actionFor(item.id),
  ) {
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
      if (action === "enqueue_todo") {
        signal.throwIfAborted()
        const unavailable = "Enable heph.todos to enqueue tasks"
        if (hasTodos() === false) throw new Error(unavailable)
        try {
          await call("todos.create", {
            workspaceId: item.workspaceId,
            title: item.name,
            prompt: item.prompt,
            agentProfileId: item.agentProfileId,
            isolation: item.isolation,
            priority: "normal",
            status: "backlog",
            createdByKind: "automation",
            assigneeKind: "agent",
            sourceRef: `automation:${item.id}`,
          })
        } catch (error) {
          if ((error as { code?: number } | null)?.code === -32601)
            throw new Error(unavailable)
          throw error
        }
        return finishRun(row, "completed")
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

  let tail = Promise.resolve()
  function serial<T>(fn: () => Promise<T>) {
    const result = tail.then(fn)
    tail = result.then(
      () => {},
      () => {},
    )
    return result
  }
  type Outcome = "completed" | "cancelled" | "failed"
  async function settle(threadId: string, status: Outcome, error?: string) {
    if (signal.aborted) return
    await serial(async () => {
      const row = await call<AutomationRun | null>(
        "automations.store.findRunningByThread",
        { threadId },
      )
      if (row) await finishRun(row, status, error)
    })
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

  rpc("automations.capabilities", () => ({
    canEnqueueTodo: hasTodos() ?? false,
  }))
  rpc("automations.previewNextRun", (input) => {
    const data = preview.parse(input)
    try {
      return {
        valid: true,
        nextRunAt: nextRun({ ...data, scheduleKind: "cron", enabled: true }),
      }
    } catch (error) {
      return { valid: false, error: reason(error) }
    }
  })
  rpc("automations.list", async (input) => {
    const items = await call<Automation[]>("automations.store.list", input)
    return items.map((item) => ({ ...item, action: actionFor(item.id) }))
  })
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
  // A failed storage write must never launch a thread for an enqueue-only rule.
  async function save(item: Automation, action?: Action) {
    try {
      if (action) saveAction(item.id, action)
    } catch (error) {
      schedules.delete(item.id)
      await update(item.id, { enabled: false, nextRunAt: null })
      throw error
    }
    return { ...arm(item), action: actionFor(item.id) }
  }
  async function create(input: unknown) {
    const { action, ...fields } = withAction.parse(input)
    const data = AutomationCreateSchema.parse(fields)
    return save(
      await call<Automation>("automations.store.create", {
        ...data,
        nextRunAt: nextRun(data),
      }),
      action,
    )
  }
  rpc("automations.create", create)
  async function target(id: string, workspaceId: string) {
    return { ...(await get(id, workspaceId)), action: actionFor(id) }
  }

  // Compare all fields, including the action sidecar and same-millisecond edits.
  async function verify(expected: AutomationTarget) {
    const current = await target(expected.id, expected.workspaceId)
    if (!isDeepStrictEqual(current, expected))
      throw new Error(
        "Automation changed during approval. Request fresh approval.",
      )
  }

  const edit = (input: unknown, expected?: AutomationTarget) =>
    serial(async () => {
      const { id, patch } = byId.extend({ patch: withAction }).parse(input)
      const { action, ...fields } = patch
      const data = AutomationPatchSchema.parse(fields)
      if (expected) await verify(expected)
      const nextRunAt = nextRun({ ...(expected ?? (await get(id))), ...data })
      return save(
        await update(id, { ...data, nextRunAt: nextRunAt ?? null }),
        action,
      )
    })
  rpc("automations.update", (input) => edit(input))
  rpc("automations.delete", (input) =>
    serial(async () => {
      const { id } = byId.parse(input)
      const deleted = await call("automations.store.delete", { id })
      schedules.delete(id)
      saveAction(id, "run_thread")
      return deleted
    }),
  )
  const runNow = async (id: string, workspaceId?: string) =>
    run(await get(id, workspaceId), "manual")
  rpc("automations.runNow", (input) => runNow(byId.parse(input).id))
  registerAutomationTools(ctx, {
    list: (workspaceId) =>
      call<Automation[]>("automations.store.list", { workspaceId }),
    get: (id, workspaceId) => serial(() => target(id, workspaceId)),
    create,
    toggle: (item, enabled) => edit({ id: item.id, patch: { enabled } }, item),
    async runNow(item) {
      // Admit against the reviewed revision under the edit lock. Launch outside it.
      await serial(() => verify(item))
      return run(item, "manual", item.action)
    },
  })
  // The current kernel forwards only gate events. Also recover terminal turns
  // after daemon restarts and when an event was missed.
  async function reconcile() {
    const active = await call<AutomationRun[]>("automations.store.listRuns", {
      active: true,
    })
    for (const item of active)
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
