import { randomUUID } from "node:crypto"
import { isDeepStrictEqual } from "node:util"
import { KeyedSerialExecutor } from "@heph/node-kit"
import {
  defineHostPlugin,
  type ExecutionPost,
  type GateHook,
  type HephHostContext,
  workspaceRoot,
} from "@heph/plugin-sdk/host"
import {
  type Automation,
  AutomationCreateSchema,
  type AutomationPatch,
  AutomationPatchSchema,
  type AutomationRun,
  type AutomationRunPatch,
  assertAutomationExecution,
  type Turn,
} from "@heph/protocol"
import { z } from "zod"
import { registerAutomationTools } from "./agent-tools.js"
import { launch } from "./launch.js"
import { nextRun, precheck } from "./schedule.js"

const byId = z.object({ id: z.string().min(1) })
const preview = z.object({
  cronExpr: z.string(),
  timezone: z.string().optional(),
})
const now = () => new Date().toISOString()
const reason = (e: unknown) => (e instanceof Error ? e.message : String(e))
export default defineHostPlugin(async (ctx: HephHostContext) => {
  const controller = new AbortController()
  const { signal } = controller
  const launching = new Map<
    string,
    { automationId: string; controller: AbortController }
  >()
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
        executionTurnId: run.executionTurnId,
        model: run.model,
        ...(error ? { error } : {}),
      }),
    )
  }
  async function run(item: Automation, trigger: "schedule" | "manual") {
    const attemptId = randomUUID()
    const attempt = new AbortController()
    const launchSignal = AbortSignal.any([signal, attempt.signal])
    launching.set(attemptId, { automationId: item.id, controller: attempt })
    try {
      return await execute(item, trigger, attemptId, launchSignal)
    } finally {
      launching.delete(attemptId)
    }
  }
  async function execute(
    item: Automation,
    trigger: "schedule" | "manual",
    attemptId: string,
    launchSignal: AbortSignal,
  ) {
    let row = await call<AutomationRun>("automations.store.createRun", {
      automationId: item.id,
      workspaceId: item.workspaceId,
      trigger,
      status: "queued",
      executionAttemptId: attemptId,
      executionPhase: "provisioning",
      executionAgentId: item.agentProfileId,
    })
    try {
      if (trigger === "schedule" && item.precheckCmd?.trim()) {
        const error = await precheck(
          item.precheckCmd,
          await workspaceRoot(ctx, item.workspaceId),
          launchSignal,
        )
        if (error) return finishRun(row, "skipped_precheck", error)
      }
      if (item.action === "enqueue_todo") {
        launchSignal.throwIfAborted()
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
        async ({ channelId, threadId, worktreeId, note }) => {
          row = await updateRun(row.id, {
            channelId,
            threadId,
            model: item.model,
            worktreeId,
            executionPhase: "dispatching",
            executionMessageId: attemptId,
            status: "running",
            error: note,
          })
          await summary(row)
        },
        launchSignal,
        attemptId,
      )
      // The channel RPC may stay open until the entire ACP turn finishes.
      const running = serial(() =>
        updateRun(row.id, { executionPhase: "running" }),
      )
      monitor(row, posted)
      return await running
    } catch (err) {
      launchSignal.throwIfAborted()
      return finishRun(row, "failed", reason(err))
    }
  }

  const mutations = new KeyedSerialExecutor<"schedules">()
  function serial<T>(fn: () => Promise<T>) {
    return mutations.run("schedules", fn)
  }
  async function inspect(
    threadId: string,
    options: {
      attemptId?: string
      post?: ExecutionPost
      error?: string
      failedTurn?: { id: string; error: string }
      startup?: boolean
    } = {},
  ) {
    await serial(async () => {
      if (signal.aborted) return
      const row = await call<AutomationRun | null>(
        "automations.store.findRunningByThread",
        { threadId },
      )
      if (
        row?.executionPhase !== "running" ||
        (options.attemptId && row.executionAttemptId !== options.attemptId)
      )
        return
      if (options.error !== undefined)
        return finishRun(row, "failed", options.error)
      const { post } = options
      const turns = await call<Turn[]>("turn.listByThread", { threadId })
      // Steering binds an existing turn whose trigger predates this message.
      const turnId = post?.turnId ?? row.executionTurnId
      const turn = turns.find(
        (t) =>
          t.agentProfileId === row.executionAgentId &&
          (turnId
            ? t.id === turnId
            : t.triggerMessageId === row.executionMessageId),
      )
      if (
        turn?.status === "completed" ||
        turn?.status === "failed" ||
        turn?.status === "cancelled"
      ) {
        return finishRun(
          {
            ...row,
            executionTurnId: turn.id,
            model: turn.tokenUsage?.modelId ?? row.model,
          },
          turn.status,
          options.failedTurn?.id === turn.id
            ? options.failedTurn.error
            : undefined,
        )
      }
      if (options.startup)
        return finishRun(row, "failed", "Daemon stopped during execution")
      if (post?.outcome === "dispatched" && !turn)
        return finishRun(
          row,
          "failed",
          "No matching turn for dispatched message",
        )
      if (turn && !row.executionTurnId)
        await updateRun(row.id, { executionTurnId: turn.id })
    })
  }
  function monitor(row: AutomationRun, posted: Promise<ExecutionPost>) {
    const { threadId, executionAttemptId: attemptId } = row
    if (!threadId) throw new Error("Missing execution thread")
    void posted
      .then(
        (post) => inspect(threadId, { attemptId, post }),
        (err) => inspect(threadId, { attemptId, error: reason(err) }),
      )
      .catch(report)
  }
  const onEvent: GateHook = (event) => {
    const type: string = event.type
    if (!["turn.completed", "turn.failed", "turn.cancelled"].includes(type))
      return
    const payload = event.payload as {
      turn?: Turn
      threadId?: string
      error?: string
    }
    const id = payload.turn?.threadId ?? payload.threadId
    if (id)
      return inspect(id, {
        failedTurn:
          payload.turn && payload.error
            ? { id: payload.turn.id, error: payload.error }
            : undefined,
      })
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
  async function create(input: unknown) {
    const data = AutomationCreateSchema.parse(input)
    assertAutomationExecution(data)
    return arm(
      await call<Automation>("automations.store.create", {
        ...data,
        nextRunAt: nextRun(data),
      }),
    )
  }
  rpc("automations.create", create)

  // Compare every reviewed field, even across same-millisecond edits.
  async function verify(expected: Automation) {
    const current = await get(expected.id, expected.workspaceId)
    if (!isDeepStrictEqual(current, expected))
      throw new Error(
        "Automation changed during approval. Request fresh approval.",
      )
  }

  const edit = (input: unknown, expected?: Automation) =>
    serial(async () => {
      const { id, patch } = byId.extend({ patch: z.unknown() }).parse(input)
      const data = AutomationPatchSchema.parse(patch)
      if (expected) await verify(expected)
      const item = expected ?? (await get(id))
      const merged = { ...item, ...data }
      assertAutomationExecution({
        action: merged.action,
        model: merged.model ?? undefined,
        configOptions: merged.configOptions ?? undefined,
      })
      const nextRunAt =
        item.enabled === merged.enabled &&
        item.scheduleKind === merged.scheduleKind &&
        item.cronExpr === merged.cronExpr &&
        item.timezone === merged.timezone
          ? item.nextRunAt
          : nextRun(merged)
      return arm(await update(id, { ...data, nextRunAt: nextRunAt ?? null }))
    })
  rpc("automations.update", (input) => edit(input))
  rpc("automations.delete", (input) =>
    serial(async () => {
      const { id } = byId.parse(input)
      const deleted = await call("automations.store.delete", { id })
      schedules.delete(id)
      for (const pending of launching.values())
        if (pending.automationId === id) pending.controller.abort()
      return deleted
    }),
  )
  const runNow = async (id: string, workspaceId?: string) =>
    run(await get(id, workspaceId), "manual")
  rpc("automations.runNow", (input) => runNow(byId.parse(input).id))
  registerAutomationTools(ctx, {
    list: (workspaceId) =>
      call<Automation[]>("automations.store.list", { workspaceId }),
    get: (id, workspaceId) => serial(() => get(id, workspaceId)),
    create,
    update: (item, patch) => edit({ id: item.id, patch }, item),
    async runNow(item) {
      // Admit against the reviewed revision under the edit lock. Launch outside it.
      await serial(() => verify(item))
      return run(item, "manual")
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
    if (
      !row.threadId ||
      !row.executionAttemptId ||
      !row.executionMessageId ||
      !row.executionAgentId ||
      row.executionPhase !== "running" ||
      row.status !== "running"
    )
      await finishRun(row, "failed", "Daemon stopped before launch")
    else
      await inspect(row.threadId, {
        attemptId: row.executionAttemptId,
        startup: true,
      })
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
