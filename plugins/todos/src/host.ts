import {
  type AgentToolCallerContext,
  type AgentToolSpec,
  defineHostPlugin,
  type GateHook,
  type HephHostContext,
} from "@heph/plugin-sdk/host"
import {
  type AgentProfile,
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
} from "@heph/protocol"
import { z } from "zod/v4"
import { launch, postMessage } from "./launch.js"

const text = z.string().trim().min(1)
const byId = z.strictObject({ id: text })
const byTodo = z.strictObject({ todoId: text })
const note = byTodo.extend({ body: text })
const now = () => new Date().toISOString()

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
  const pending = new Map<string, WorkTodo>()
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
        threadId: null,
        channelId: null,
        worktreeId: null,
        completedAt: null,
      })
      pending.set(id, task)
      return task
    })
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
        caller ? AbortSignal.any([signal, caller.signal]) : signal,
        caller?.permissionPolicy ?? ceiling,
      )
      monitor(task.threadId, posted)
      return task
    } catch (err) {
      report(err)
      const failed = await serial(async () => {
        if (pending.get(id) !== claimed || signal.aborted) throw err
        return updateTask(id, { status: "failed" })
      })
      return failed
    } finally {
      if (pending.get(id) === claimed) pending.delete(id)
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
      if (task?.assigneeKind === "agent")
        await updateTask(task.id, {
          status: status === "completed" ? "review" : status,
        })
    })
  }
  // While the channel bus queues a follow-up, its latest turn may still
  // belong to the previous review. Inspect again once the post resolves.
  const posting = new Set<string>()
  async function inspect(threadId: string) {
    if (signal.aborted || posting.has(threadId)) return
    const turn = (await call<Turn[]>("turn.listByThread", { threadId })).at(-1)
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
    const data = WorkTodoCreateSchema.parse({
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
      const updated = await updateTask(id, data)
      if (data.status) pending.delete(id)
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
    return update(id, WorkTodoPatchSchema.parse(patch))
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
        !task.threadId
      )
        throw new Error("An idle agent execution thread is required")
      const updated = await updateTask(id, {
        status: "running",
        completedAt: null,
      })
      const { threadId } = task
      posting.add(threadId)
      monitor(
        threadId,
        postMessage(ctx, threadId, body).finally(() =>
          posting.delete(threadId),
        ),
      )
      return updated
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
    ctx.agentTools.register({
      name,
      description,
      risk,
      roleScope,
      inputJsonSchema: z.toJSONSchema(schema),
      parseInput: (raw) => schema.parse(raw),
      handler: (input, caller) => handler(schema.parse(input), caller),
    })
  }
  const assignee = z.enum(WorkTodoAssigneeKindSchema.options).optional()
  tool(
    "todo_list",
    "List tasks in this workspace, newest first.",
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
    "Read a workspace task and its recent notes.",
    "read",
    byId,
    async ({ id }, caller) => {
      const task = await getTask(id, caller.workspaceId)
      return { task, notes: (await notes(id)).slice(-30) }
    },
  )
  tool(
    "todo_create",
    "Create a task without starting it. Agent ownership requires agentProfileId.",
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
    "Start an idle agent task under your permission ceiling. Maximum four running agent tasks.",
    "write",
    byId,
    ({ id }, caller) => start(id, undefined, caller),
    "lead",
  )
  tool(
    "todo_add_note",
    "Append an activity note to a workspace task.",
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
    "Move an idle task. Only human or unassigned tasks may enter running here.",
    "write",
    byId.extend({ status: z.enum(["backlog", "review", "done", "running"]) }),
    ({ id, status }, caller) => update(id, { status }, caller),
  )

  // The current kernel forwards only gate events. Also recover terminal turns
  // after daemon restarts and when an event was missed.
  async function reconcile() {
    const tasks = await call<WorkTodo[]>("todos.store.list", {
      status: "running",
    })
    for (const item of tasks)
      if (item.assigneeKind === "agent" && item.threadId)
        await inspect(item.threadId).catch(report)
  }
  // Core persistence RPCs are registered during synchronous daemon assembly.
  await Promise.resolve()
  for (const task of await call<WorkTodo[]>("todos.store.list", {
    status: "running",
  })) {
    if (task.assigneeKind === "agent" && !task.threadId)
      await updateTask(task.id, { status: "failed" })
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
  return () => {
    clearInterval(poll)
    controller.abort()
    pending.clear()
    unsubscribe()
  }
})
