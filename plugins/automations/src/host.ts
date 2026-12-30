import { randomUUID } from "node:crypto"
import { isDeepStrictEqual } from "node:util"
import { KeyedSerialExecutor } from "@heph/node-kit"
import {
  defineHostPlugin,
  type ExecutionPost,
  type HephHostContext,
  inspectExecution,
  registerTypedRpc,
  requireExecutionAgent,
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
  async function run(item: Automation, claimed?: AutomationRun) {
    const attemptId = claimed ? claimed.executionAttemptId : randomUUID()
    if (!attemptId) throw new Error("Missing scheduled execution attempt")
    const attempt = new AbortController()
    const launchSignal = AbortSignal.any([signal, attempt.signal])
    launching.set(attemptId, { automationId: item.id, controller: attempt })
    try {
      return await execute(item, claimed, attemptId, launchSignal)
    } finally {
      launching.delete(attemptId)
    }
  }
  async function execute(
    item: Automation,
    claimed: AutomationRun | undefined,
    attemptId: string,
    launchSignal: AbortSignal,
  ) {
    let row =
      claimed ??
      (await call<AutomationRun>("automations.store.createRun", {
        automationId: item.id,
        workspaceId: item.workspaceId,
        trigger: "manual",
        status: "queued",
        executionAttemptId: attemptId,
        executionPhase: "provisioning",
        executionAgentId: item.agentProfileId,
      }))
    try {
      if (claimed && item.precheckCmd?.trim()) {
        const cwd = await workspaceRoot(ctx, item.workspaceId)
        await requireExecutionAgent(ctx, item.workspaceId, item.agentProfileId)
        const error = await precheck(item.precheckCmd, cwd, launchSignal)
        if (error) return finishRun(row, "skipped_precheck", error)
      }
      await requireExecutionAgent(ctx, item.workspaceId, item.agentProfileId)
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
        !row ||
        (row.executionPhase !== "running" &&
          row.executionPhase !== "dispatching") ||
        (options.attemptId && row.executionAttemptId !== options.attemptId)
      )
        return
      const state = await inspectExecution(ctx, row, options.post?.turnId)
      if (!state) {
        if (options.error !== undefined)
          return finishRun(row, "failed", options.error)
        if (options.startup)
          return finishRun(row, "failed", "Daemon stopped during execution")
        if (options.post?.outcome === "dispatched")
          return finishRun(
            row,
            "failed",
            "No matching turn for dispatched message",
          )
        return
      }
      const { status, turn } = state
      const executionTurnId = turn?.id ?? row.executionTurnId
      if (
        status === "completed" ||
        status === "failed" ||
        status === "cancelled"
      ) {
        return finishRun(
          {
            ...row,
            executionTurnId,
            model: turn?.tokenUsage?.modelId ?? row.model,
          },
          status,
          status === "failed" ? (state.error ?? options.error) : undefined,
        )
      }
      // A paused delivery can still be resumed or discarded by the user.
      const next = status === "queued" ? "queued" : "running"
      const executionPhase = next === "queued" ? "dispatching" : "running"
      if (
        row.status !== next ||
        row.executionPhase !== executionPhase ||
        row.executionTurnId !== executionTurnId
      ) {
        const updated = await updateRun(row.id, {
          status: next,
          executionPhase,
          executionTurnId,
        })
        if (row.status !== next) await summary(updated)
      }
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

  registerTypedRpc(ctx, "automations.capabilities", z.unknown(), () => ({
    canEnqueueTodo: hasTodos() ?? false,
  }))
  registerTypedRpc(ctx, "automations.previewNextRun", preview, (data) => {
    try {
      return {
        valid: true,
        nextRunAt: nextRun({ ...data, scheduleKind: "cron", enabled: true }),
      }
    } catch (error) {
      return { valid: false, error: reason(error) }
    }
  })
  registerTypedRpc(
    ctx,
    "automations.list",
    z
      .strictObject({ workspaceId: z.string().trim().min(1).optional() })
      .default({}),
    (input) => call("automations.store.list", input),
  )
  registerTypedRpc(
    ctx,
    "automations.listRuns",
    z.strictObject({
      automationId: z.string().min(1),
      limit: z.number().int().positive().optional(),
    }),
    (input) => call("automations.store.listRuns", input),
  )
  async function create(data: z.output<typeof AutomationCreateSchema>) {
    assertAutomationExecution(data)
    await requireExecutionAgent(ctx, data.workspaceId, data.agentProfileId)
    return arm(
      await call<Automation>("automations.store.create", {
        ...data,
        nextRunAt: nextRun(data),
      }),
    )
  }
  registerTypedRpc(ctx, "automations.create", AutomationCreateSchema, create)

  // Compare every reviewed field, even across same-millisecond edits.
  async function verify(expected: Automation) {
    const current = await get(expected.id, expected.workspaceId)
    if (!isDeepStrictEqual(current, expected))
      throw new Error(
        "Automation changed during approval. Request fresh approval.",
      )
  }

  const editInput = byId.extend({ patch: AutomationPatchSchema })
  const edit = (
    { id, patch: data }: z.output<typeof editInput>,
    expected?: Automation,
  ) =>
    serial(async () => {
      if (expected) await verify(expected)
      const item = expected ?? (await get(id))
      const merged = { ...item, ...data }
      if (data.agentProfileId || data.enabled)
        await requireExecutionAgent(
          ctx,
          item.workspaceId,
          merged.agentProfileId,
        )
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
  registerTypedRpc(ctx, "automations.update", editInput, (input) => edit(input))
  registerTypedRpc(ctx, "automations.delete", byId, ({ id }) =>
    serial(async () => {
      const deleted = await call("automations.store.delete", { id })
      schedules.delete(id)
      for (const pending of launching.values())
        if (pending.automationId === id) pending.controller.abort()
      return deleted
    }),
  )
  const runNow = async (id: string, workspaceId?: string) =>
    run(await get(id, workspaceId))
  registerTypedRpc(ctx, "automations.runNow", byId, ({ id }) => runNow(id))
  registerAutomationTools(ctx, {
    list: (workspaceId) =>
      call<Automation[]>("automations.store.list", { workspaceId }),
    get: (id, workspaceId) => serial(() => get(id, workspaceId)),
    create: (data) => create(AutomationCreateSchema.parse(data)),
    update: (item, patch) =>
      edit(editInput.parse({ id: item.id, patch }), item),
    async runNow(item) {
      // Admit against the reviewed revision under the edit lock. Launch outside it.
      await serial(() => verify(item))
      return run(item)
    },
  })
  async function reconcile() {
    const active = await call<AutomationRun[]>("automations.store.listRuns", {
      active: true,
    })
    for (const item of active)
      if (item.threadId && !launching.has(item.executionAttemptId ?? ""))
        await inspect(item.threadId, {
          attemptId: item.executionAttemptId,
        }).catch(report)
  }
  async function tick() {
    for (const item of schedules.values()) {
      if (!item.nextRunAt || Date.parse(item.nextRunAt) > Date.now()) continue
      await serial(async () => {
        if (signal.aborted || schedules.get(item.id) !== item) return
        const claim = await call<{
          automation: Automation | null
          run: AutomationRun | null
        }>("automations.store.claimScheduledRun", {
          automationId: item.id,
          scheduledFor: item.nextRunAt,
          nextRunAt: nextRun(item),
        })
        if (!claim.automation) {
          schedules.delete(item.id)
          return
        }
        arm(claim.automation)
        if (claim.run && !signal.aborted)
          void run(claim.automation, claim.run).catch(report)
      }).catch(report)
    }
  }
  // Core persistence RPCs are registered during synchronous daemon assembly.
  await Promise.resolve()
  for (const item of await call<Automation[]>("automations.store.list")) {
    try {
      // Preserve a persisted due occurrence until it is atomically claimed.
      const next =
        item.enabled && item.scheduleKind === "cron" && item.nextRunAt
          ? item.nextRunAt
          : nextRun(item)
      arm(
        next === item.nextRunAt
          ? item
          : await update(item.id, { nextRunAt: next ?? null }),
      )
    } catch (err) {
      report(err)
    }
  }
  // Recovery never replays a launch. Dispatch may already have committed.
  for (const row of await call<AutomationRun[]>("automations.store.listRuns", {
    active: true,
  })) {
    if (
      !row.threadId ||
      !row.executionAttemptId ||
      !row.executionMessageId ||
      !row.executionAgentId ||
      (row.executionPhase !== "running" && row.executionPhase !== "dispatching")
    )
      await finishRun(row, "failed", "Daemon stopped before launch")
    else
      await inspect(row.threadId, {
        attemptId: row.executionAttemptId,
        startup: true,
      })
  }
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
  }
})
