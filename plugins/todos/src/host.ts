import {
  type AgentToolCallerContext,
  type AgentToolSpec,
  defineAgentTool,
  defineHostPlugin,
  type ExecutionPost,
  type GateHook,
  type HephHostContext,
  postExecutionMessage,
} from "@heph/plugin-sdk/host"
import {
  type AgentProfile,
  type MessageDelivery,
  type PermissionPolicy,
  PermissionPolicySchema,
  type Turn,
  type WorkTodo,
  WorkTodoAssigneeKindSchema,
  WorkTodoCreateSchema,
  type WorkTodoNote,
  type WorkTodoPatch,
  WorkTodoPatchSchema,
  WorkTodoPrioritySchema,
  WorkTodoStatusSchema,
  workTodoBindingPatch,
} from "@heph/protocol"
import { z } from "zod/v4"
import { launch } from "./launch.js"

const text = z.string().trim().min(1)
const byId = z.strictObject({ id: text })
const byTodo = z.strictObject({ todoId: text })
const note = byTodo.extend({ body: text })
const now = () => new Date().toISOString()
// Only launch and reconciliation can bind a card to execution resources.
const bindingFields = {
  threadId: true,
  channelId: true,
  worktreeId: true,
  executionAttemptId: true,
  executionAgentId: true,
  executionPhase: true,
  executionMessageId: true,
  executionTurnId: true,
} as const
const createInput = WorkTodoCreateSchema.omit(bindingFields)
const patchInput = WorkTodoPatchSchema.omit(bindingFields)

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
  // Serialize launch claims and state changes. Git setup and agent turns run outside this section.
  let tail = Promise.resolve()
  function serial<T>(fn: () => Promise<T>) {
    const result = tail.then(fn)
    tail = result.then(
      () => {},
      () => {},
    )
    return result
  }
  async function getTask(id: string, workspaceId?: string) {
    const task = await call<WorkTodo | null>("todos.store.get", { id })
    if (
      !task ||
      (workspaceId !== undefined && task.workspaceId !== workspaceId)
    )
      throw new Error("Task not found")
    return task
  }
  async function agent(workspaceId: string, id?: string) {
    const active = await call<AgentProfile[]>("agent.list", { workspaceId })
    const profile = active.find((a) => a.id === id && !a.archivedAt)
    if (!profile) throw new Error("Select an active agent in this workspace")
    return profile
  }
  // A user can cancel an in-flight checkout before it binds a thread.
  const pending = new Map<
    string,
    { task: WorkTodo; controller: AbortController }
  >()
  async function start(
    id: string,
    ceiling?: PermissionPolicy,
    caller?: AgentToolCallerContext,
  ) {
    const claimed = await serial(async () => {
      const current = await getTask(id, caller?.workspaceId)
      if (current.assigneeKind !== "agent" || !current.agentProfileId)
        throw new Error("Assign this task to an agent before starting it")
      if (current.status === "running")
        throw new Error("Task is already running")
      await agent(current.workspaceId, current.agentProfileId)
      if (caller) {
        const running = await call<WorkTodo[]>("todos.store.list", {
          status: "running",
          assigneeKind: "agent",
        })
        if (running.length >= 4)
          throw new Error("At most 4 agent tasks may run concurrently")
      }
      caller?.signal.throwIfAborted()
      signal.throwIfAborted()
      const task = await updateTask(id, {
        status: "running",
        executionAttemptId: crypto.randomUUID(),
        executionAgentId: current.agentProfileId,
        executionPhase: "provisioning",
        executionMessageId: null,
        executionTurnId: null,
        threadId: null,
        channelId: null,
        worktreeId: null,
        completedAt: null,
      })
      const attempt = { task, controller: new AbortController() }
      pending.set(id, attempt)
      return attempt
    })
    const signals = [signal, claimed.controller.signal]
    if (caller) signals.push(caller.signal)
    const launchSignal = AbortSignal.any(signals)
    let task = claimed.task
    try {
      const { posted } = await launch(
        ctx,
        task,
        async ({ note, ...ids }) => {
          task = await serial(async () => {
            launchSignal.throwIfAborted()
            return updateTask(id, {
              ...ids,
              executionPhase: "dispatching",
              executionMessageId: task.executionAttemptId,
              ...(note ? { sourceRef: task.sourceRef ?? note } : {}),
            })
          })
        },
        launchSignal,
        caller?.permissionPolicy ?? ceiling,
      )
      return await serial(() => submitted(task, posted))
    } catch (err) {
      report(err)
      const failed = await serial(async () => {
        if (pending.get(id) !== claimed || signal.aborted) throw err
        return updateTask(id, {
          status: "failed",
          executionPhase: null,
          executionAgentId: null,
          channelId: null,
          threadId: null,
          worktreeId: null,
        })
      })
      return failed
    } finally {
      if (pending.get(id) === claimed) pending.delete(id)
    }
  }
  function matches(task: WorkTodo, turn: Turn) {
    return (
      task.executionAgentId === turn.agentProfileId &&
      (task.executionTurnId
        ? task.executionTurnId === turn.id
        : !!task.executionMessageId &&
          task.executionMessageId === turn.triggerMessageId)
    )
  }

  // Every asynchronous completion must still own the persisted attempt.
  function updateAttempt(task: WorkTodo, patch: WorkTodoPatch) {
    return serial(async () => {
      if (signal.aborted) return
      const live = await call<WorkTodo | null>("todos.store.get", {
        id: task.id,
      })
      if (
        live?.status === "running" &&
        live.executionAttemptId === task.executionAttemptId
      )
        return updateTask(task.id, patch)
    })
  }
  function settle(
    task: WorkTodo,
    status: "completed" | "cancelled" | "failed",
  ) {
    return updateAttempt(task, {
      status: status === "completed" ? "review" : status,
      executionPhase: null,
    })
  }
  async function inspect(task: WorkTodo, startup = false) {
    if (signal.aborted) return
    if (
      !task.threadId ||
      (task.executionPhase !== "running" &&
        task.executionPhase !== "dispatching")
    ) {
      if (startup) await settle(task, "failed")
      return
    }
    const turns = await call<Turn[]>("turn.listByThread", {
      threadId: task.threadId,
    })
    const turn = turns.find((candidate) => matches(task, candidate))
    if (!turn || turn.status === "queued") {
      // A paused request can resume after restart. Never post it twice.
      const deliveries = await call<MessageDelivery[]>("delivery.list", {
        threadId: task.threadId,
      })
      const row = deliveries.find(
        (item) =>
          item.messageId === task.executionMessageId &&
          item.agentProfileId === task.executionAgentId,
      )
      if (row?.status === "cancelled" || row?.status === "failed")
        await settle(task, row.status)
      else if (!row && startup) await settle(task, "failed")
      return
    }
    if (
      turn.status === "completed" ||
      turn.status === "failed" ||
      turn.status === "cancelled"
    )
      await settle(task, turn.status)
  }

  // Called inside serial. The post itself may stay open for the full ACP turn.
  function submitted(task: WorkTodo, posted: Promise<ExecutionPost>) {
    void posted
      .then(
        async (result) => {
          const bound = await updateAttempt(task, {
            executionMessageId: result.messageId,
            executionTurnId: result.turnId ?? null,
          })
          if (bound) await inspect(bound)
        },
        (err) => {
          report(err)
          return settle(task, "failed")
        },
      )
      .catch(report)
    return updateTask(task.id, { executionPhase: "running" })
  }

  const onEvent: GateHook = async (event) => {
    if (event.type !== "turn.completed") return
    const { turn } = event.payload
    const task = await call<WorkTodo | null>(
      "todos.store.findRunningByThread",
      { threadId: turn.threadId },
    )
    if (
      task &&
      matches(task, turn) &&
      (turn.status === "completed" ||
        turn.status === "cancelled" ||
        turn.status === "failed")
    )
      await settle(task, turn.status)
  }

  async function create(input: unknown) {
    const fields = z.record(z.string(), z.unknown()).parse(input)
    const assigneeKind =
      fields.assigneeKind ?? (fields.agentProfileId ? "agent" : "unassigned")
    const status =
      fields.status === "review" ||
      fields.status === "done" ||
      (fields.status === "running" && assigneeKind !== "agent")
        ? fields.status
        : "backlog"
    const data = createInput.parse({
      priority: "normal",
      isolation: "worktree",
      ...fields,
      title: text.parse(fields.title),
      assigneeKind,
      agentProfileId:
        assigneeKind === "agent" ? fields.agentProfileId : undefined,
      status,
      completedAt: status === "done" ? now() : undefined,
    })
    if (data.assigneeKind === "agent")
      await agent(data.workspaceId, data.agentProfileId)
    return call<WorkTodo>("todos.store.create", data)
  }

  function update(
    id: string,
    data: WorkTodoPatch,
    caller?: AgentToolCallerContext,
  ) {
    return serial(async () => {
      const task = await getTask(id, caller?.workspaceId)
      if (
        task.assigneeKind === "agent" &&
        task.status === "running" &&
        (caller || !pending.has(id) || task.threadId || !data.status)
      )
        throw new Error("Stop the running agent before changing the task")
      if (data.title !== undefined) data.title = text.parse(data.title)
      if (
        data.agentProfileId !== undefined ||
        data.assigneeKind !== undefined
      ) {
        data.assigneeKind ??= data.agentProfileId ? "agent" : "unassigned"
        if (data.assigneeKind === "agent") {
          await agent(
            task.workspaceId,
            data.agentProfileId === undefined
              ? task.agentProfileId
              : (data.agentProfileId ?? undefined),
          )
          // Manual progress has no executing turn. Make Run available.
          if (task.status === "running" && task.assigneeKind !== "agent")
            data.status ??= "backlog"
        } else data.agentProfileId = null
      }
      if (
        data.status === "running" &&
        (data.assigneeKind ?? task.assigneeKind) === "agent"
      )
        throw new Error("Use todos.start to run an agent task")
      if (data.status) data.completedAt = data.status === "done" ? now() : null
      caller?.signal.throwIfAborted()
      const attempt = pending.get(id)
      if (attempt && data.status) {
        data.executionPhase = null
        data.executionAgentId = null
      }
      const updated = await updateTask(id, workTodoBindingPatch(task, data))
      if (attempt && data.status) {
        pending.delete(id)
        attempt.controller.abort(new Error("Task launch superseded"))
      }
      return updated
    })
  }
  const notes = (todoId: string) =>
    call<WorkTodoNote[]>("todos.store.listNotes", { todoId })
  rpc("todos.list", (input) => call("todos.store.list", input))
  rpc("todos.create", create)
  rpc("todos.listNotes", (input) => notes(byTodo.parse(input).todoId))
  rpc("todos.addNote", (input) =>
    call("todos.store.addNote", {
      ...note.parse(input),
      authorKind: "human",
      authorLabel: "Me",
    }),
  )
  rpc("todos.start", (input) => {
    const { id, permissionPolicyCeiling } = byId
      .extend({
        permissionPolicyCeiling: z
          .enum(PermissionPolicySchema.options)
          .optional(),
      })
      .parse(input)
    return start(id, permissionPolicyCeiling)
  })
  rpc("todos.update", (input) => {
    const { id, patch } = byId.extend({ patch: z.unknown() }).parse(input)
    return update(id, patchInput.parse(patch))
  })
  rpc("todos.delete", (input) => {
    const { id } = byId.parse(input)
    return serial(async () => {
      const task = await getTask(id)
      if (task.assigneeKind === "agent" && task.status === "running")
        throw new Error("Stop the running agent before deleting the task")
      const deleted = await call("todos.store.delete", { id })
      pending.delete(id)
      return deleted
    })
  })
  rpc("todos.requestChanges", (input) => {
    const { id, body } = byId.extend({ body: text }).parse(input)
    return serial(async () => {
      const task = await getTask(id)
      if (
        task.assigneeKind !== "agent" ||
        task.status === "running" ||
        !task.threadId ||
        !task.agentProfileId ||
        task.executionAgentId !== task.agentProfileId
      )
        throw new Error("An idle agent execution thread is required")
      await agent(task.workspaceId, task.agentProfileId)
      const attemptId = crypto.randomUUID()
      const updated = await updateTask(id, {
        status: "running",
        completedAt: null,
        executionAttemptId: attemptId,
        executionMessageId: attemptId,
        executionTurnId: null,
        executionPhase: "dispatching",
      })
      return submitted(
        updated,
        postExecutionMessage(ctx, {
          threadId: task.threadId,
          body,
          agentProfileId: task.agentProfileId,
          signal,
          attemptId,
        }),
      )
    })
  })

  function tool<T extends z.ZodObject>(
    name: string,
    description: string,
    risk: AgentToolSpec["risk"],
    schema: T,
    handler: (input: z.output<T>, caller: AgentToolCallerContext) => unknown,
    roleScope: AgentToolSpec["roleScope"] = "all",
  ) {
    ctx.agentTools.register(
      defineAgentTool({
        name,
        description,
        risk,
        roleScope,
        routing:
          risk === "write"
            ? {
                intent: "todos",
                guidance:
                  "Use todo_* to create and update persistent workspace Kanban tasks; keep native checklists for private single-turn notes.",
              }
            : undefined,
        inputJsonSchema: z.toJSONSchema(schema, { io: "input" }),
        parseInput: (raw) => schema.parse(raw),
        handler,
      }),
    )
  }
  const assignee = z.enum(WorkTodoAssigneeKindSchema.options).optional()
  tool(
    "todo_list",
    "Find tracked tasks on the workspace Kanban board, newest first.",
    "read",
    z.strictObject({
      status: z.enum(WorkTodoStatusSchema.options).optional(),
      assigneeKind: assignee,
      limit: z.number().int().min(1).max(100).optional(),
    }),
    async ({ limit = 30, ...filter }, caller) => {
      const tasks = await call<WorkTodo[]>("todos.store.list", {
        ...filter,
        workspaceId: caller.workspaceId,
      })
      return tasks.slice(-limit).reverse()
    },
  )
  tool(
    "todo_get",
    "Check the status and recent notes of a persistent workspace Kanban task.",
    "read",
    byId,
    async ({ id }, caller) => {
      const task = await getTask(id, caller.workspaceId)
      return { task, notes: (await notes(id)).slice(-30) }
    },
  )
  tool(
    "todo_create",
    "Create a persistent workspace Kanban task for tracked work or backlog items without starting it. Agent ownership requires agentProfileId.",
    "write",
    z.strictObject({
      title: text,
      prompt: z.string().optional(),
      assigneeKind: assignee,
      agentProfileId: text.optional(),
      priority: z.enum(WorkTodoPrioritySchema.options).optional(),
      isolation: z.enum(["worktree", "shared"]).optional(),
      status: z.enum(["backlog", "review", "done"]).optional(),
    }),
    (input, caller) =>
      create({
        ...input,
        workspaceId: caller.workspaceId,
        createdByKind: "agent",
        createdByAgentId: caller.agentProfileId,
        sourceChannelId: caller.channelId,
        sourceThreadId: caller.threadId,
      }),
  )
  tool(
    "todo_start",
    "Start an idle Kanban task when the assigned agent should begin work under your permission ceiling. Maximum four running agent tasks.",
    "write",
    byId,
    ({ id }, caller) => start(id, undefined, caller),
    "lead",
  )
  tool(
    "todo_add_note",
    "Record progress for others on a persistent workspace Kanban task.",
    "write",
    byId.extend({ body: text }),
    async ({ id, body }, caller) => {
      await getTask(id, caller.workspaceId)
      const author = await agent(caller.workspaceId, caller.agentProfileId)
      caller.signal.throwIfAborted()
      return call("todos.store.addNote", {
        todoId: id,
        body,
        authorKind: "agent",
        authorAgentId: caller.agentProfileId,
        authorLabel: author.name,
      })
    },
  )
  tool(
    "todo_update_status",
    "Update the shared Kanban status of an idle workspace task. Only human or unassigned tasks may enter running here.",
    "write",
    byId.extend({ status: z.enum(["backlog", "review", "done", "running"]) }),
    ({ id, status }, caller) => update(id, { status }, caller),
  )

  // The current kernel forwards only gate events. Also recover terminal turns
  // after daemon restarts and when an event was missed.
  async function reconcile(startup = false) {
    const tasks = await call<WorkTodo[]>("todos.store.list", {
      status: "running",
    })
    for (const item of tasks) {
      if (item.assigneeKind !== "agent") continue
      if (startup) await inspect(item, true)
      else await inspect(item).catch(report)
    }
  }
  // Core persistence RPCs are registered during synchronous daemon assembly.
  await Promise.resolve()
  await reconcile(true)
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
