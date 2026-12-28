import { fileURLToPath } from "node:url"
import {
  type DelegatedQuestion,
  type DelegatedTaskIsolation,
  type DelegatedTaskStatus,
  type GateOption,
  GateOptionSchema,
  type Message,
  type PermissionPolicy,
} from "@heph/protocol"
import type { HephStore } from "@heph/store"
import type {
  ChannelWorktreeHost,
  SteeringSnapshot,
} from "./channel-service.js"
import { GateCancelledError, type GateService } from "./gate-service.js"

/** The canonical collaboration MCP server id. */
export const COLLAB_MCP_SERVER_ID = "heph-collab"

/**
 * Byte cap applied to every MCP tool result (port of T3 Code's
 * THREAD_RESULT_MAX_BYTES). Protects CJK payloads from tripping
 * Claude Code's 25k-token file dump.
 */
export const MCP_RESULT_MAX_BYTES = 30_000

/** Returned on still-running delegated tasks whose completion wakes the parent. */
export const RUNNING_TASK_NEXT =
  "Completion wakes this thread. Do not poll it. Continue other work, and end your turn when none is left."

const DEFAULT_THREAD_READ_LIMIT = 20
const MAX_THREAD_READ_LIMIT = 100
const DEFAULT_THREAD_READ_MAX_BYTES = 12_000
const THREAD_READ_RESULT_BUDGET_BYTES = Math.min(
  MCP_RESULT_MAX_BYTES - 1024,
  24_000,
)
const MAX_WAIT_TIMEOUT_MS = 45_000

/**
 * Full collaboration MCP whitelist. Both the stdio bridge and the
 * daemon-side `CollabMcpRuntime` enforce this list and the role-scoped
 * subsets below — `gate.resolve` / `gate.cancel` remain human-only RPCs
 * and are unreachable from MCP (Red Line #4).
 */
export const COLLAB_TOOLS = [
  "list_team_agents",
  "delegate_task",
  "task_status",
  "task_send",
  "task_cancel",
  "thread_read",
  "pending_request",
  "ask_parent",
  "ask_human_gate",
  "thread_post_artifact",
  "check_user_feedback",
] as const

export type CollabToolName = (typeof COLLAB_TOOLS)[number]

/** Tools exposed to top-level / Lead agent sessions. */
export const LEAD_COLLAB_TOOLS = [
  "list_team_agents",
  "delegate_task",
  "task_status",
  "task_send",
  "task_cancel",
  "thread_read",
  "pending_request",
  "ask_human_gate",
  "thread_post_artifact",
  "check_user_feedback",
] as const satisfies readonly CollabToolName[]

/** Tools exposed to delegated subagent sessions. */
export const SUBAGENT_COLLAB_TOOLS = [
  "ask_parent",
  "thread_read",
  "ask_human_gate",
  "thread_post_artifact",
  "check_user_feedback",
] as const satisfies readonly CollabToolName[]

export function toolsForRole(isSubagent: boolean): readonly CollabToolName[] {
  return isSubagent ? SUBAGENT_COLLAB_TOOLS : LEAD_COLLAB_TOOLS
}

export const COLLAB_TOOL_DESCRIPTIONS: Record<CollabToolName, string> = {
  list_team_agents:
    "List available non-archived workspace agent profiles (excluding yourself) that can be delegated tasks.",
  delegate_task:
    "Delegate a task to another agent in a child thread. Use isolation 'worktree' for separate writable checkouts. Keep taskId for task_status and task_cancel.",
  task_status:
    "Read the status and result summary of a delegated task you started.",
  task_send:
    "Send a follow-up message to an owned delegated child thread. Refused while the child waits on a pending delegated question.",
  task_cancel: "Cancel a delegated task you started.",
  thread_read:
    "Read messages from the current thread, an ancestor thread, or an owned delegated child thread. Paginate long bodies with textOffset and nextTextOffset.",
  pending_request:
    "Read or respond to a pending delegated question raised by an owned child thread via ask_parent. Never touches human decision gates.",
  ask_parent:
    "Ask the delegating Lead agent a blocking question and wait until the Lead agent or human answers or cancels it.",
  ask_human_gate:
    "Ask the human a structured blocking question; the turn waits in the Needs you queue until the human resolves or cancels it.",
  thread_post_artifact:
    "Attach a structured artifact to the current thread and post a ledger link for it.",
  check_user_feedback:
    "Non-blocking snapshot of mid-turn Live Steering notes submitted by the human, plus the number of queued follow-up messages.",
}

/** Loose JSON schemas advertised to CLI agents by the stdio bridge. */
export const COLLAB_TOOL_INPUT_SCHEMAS: Record<CollabToolName, object> = {
  list_team_agents: { type: "object", properties: {} },
  delegate_task: {
    type: "object",
    properties: {
      targetAgent: { type: "string" },
      task: { type: "string" },
      title: { type: "string" },
      isolation: { type: "string", enum: ["shared", "worktree"] },
      mode: { type: "string", enum: ["async", "wait"] },
      timeoutMs: { type: "number" },
      permissionPolicy: {
        type: "string",
        enum: ["readonly", "ask", "accept_edits", "full_access", "inherit"],
      },
      relayNote: { type: "string" },
      includeReferenceContext: { type: "boolean" },
      clientRequestId: { type: "string" },
    },
    required: ["targetAgent", "task"],
  },
  task_status: {
    type: "object",
    properties: {
      taskId: { type: "string" },
    },
    required: ["taskId"],
  },
  task_send: {
    type: "object",
    properties: {
      childThreadId: { type: "string" },
      message: { type: "string" },
      mode: { type: "string", enum: ["steer", "queue", "auto"] },
    },
    required: ["childThreadId", "message"],
  },
  task_cancel: {
    type: "object",
    properties: {
      taskId: { type: "string" },
      reason: { type: "string" },
    },
    required: ["taskId"],
  },
  thread_read: {
    type: "object",
    properties: {
      threadId: { type: "string" },
      messageId: { type: "string" },
      afterSequence: { type: "number" },
      limit: { type: "number" },
      textOffset: { type: "number" },
      maxBytes: { type: "number" },
    },
  },
  pending_request: {
    type: "object",
    properties: {
      action: { type: "string", enum: ["read", "respond"] },
      childThreadId: { type: "string" },
      questionId: { type: "string" },
      answer: { type: "string" },
    },
    required: ["action", "childThreadId", "questionId"],
  },
  ask_parent: {
    type: "object",
    properties: {
      question: { type: "string" },
      options: {
        type: "array",
        items: {
          anyOf: [
            { type: "string" },
            {
              type: "object",
              properties: {
                label: { type: "string" },
                value: { type: "string" },
                description: { type: "string" },
              },
              required: ["label"],
            },
          ],
        },
      },
      context: {},
    },
    required: ["question"],
  },
  ask_human_gate: {
    type: "object",
    properties: {
      question: { type: "string" },
      title: { type: "string" },
      options: {
        type: "array",
        items: {
          type: "object",
          properties: { id: { type: "string" }, label: { type: "string" } },
        },
      },
      context: {},
    },
    required: ["question"],
  },
  thread_post_artifact: {
    type: "object",
    properties: {
      title: { type: "string" },
      kind: { type: "string" },
      uri: { type: "string" },
      body: { type: "string" },
    },
    required: ["title"],
  },
  check_user_feedback: { type: "object", properties: {} },
}

/**
 * Session-scoped collaboration identity resolved server-side from
 * persisted thread/agent rows (`isSubagent` is derived from
 * `thread.relationshipToParent === "subagent"`, never trusted from the
 * bridge). Active `turnId` is resolved dynamically per invocation.
 */
export interface CollabSessionContext {
  workspaceId: string
  threadId: string
  turnId?: string
  agentProfileId: string
  isSubagent: boolean
}

export interface CollabEnginePort {
  appendLedgerMessage(
    input: Parameters<HephStore["messages"]["append"]>[0],
  ): Promise<Message>
  takeSteeringSnapshot(threadId: string, turnId: string): SteeringSnapshot
  delegateTask(input: {
    parentThreadId: string
    parentTurnId?: string
    parentAgentProfileId: string
    targetAgent: string
    task: string
    title?: string
    isolation?: "shared" | "worktree"
    mode?: "async" | "wait"
    timeoutMs?: number
    permissionPolicy?: PermissionPolicy | "inherit"
    relayNote?: string
    includeReferenceContext?: boolean
    clientRequestId?: string
  }): Promise<{
    taskId: string
    childThreadId: string
    status: DelegatedTaskStatus
    isolation: DelegatedTaskIsolation
    permissionPolicy: PermissionPolicy
    worktreePath?: string
    resultSummary?: string
    errorMessage?: string
    pendingQuestionId?: string
    pendingGateId?: string
    waitTimedOut?: boolean
    next?: string
  }>
  getDelegatedTaskView(
    parentThreadId: string,
    taskId: string,
  ): {
    taskId: string
    childThreadId: string
    status: DelegatedTaskStatus
    isolation: DelegatedTaskIsolation
    permissionPolicy: PermissionPolicy
    worktreePath?: string
    resultSummary?: string
    errorMessage?: string
    pendingQuestionId?: string
    pendingGateId?: string
    next?: string
  }
  sendToDelegatedTask(input: {
    parentThreadId: string
    childThreadId: string
    message: string
    mode?: "steer" | "queue" | "auto"
    authorLabel?: string
  }): Promise<{
    status: "steered" | "queued" | "dispatched"
    childThreadId: string
  }>
  cancelDelegatedTask(input: {
    parentThreadId?: string
    taskId: string
    reason?: string
  }): Promise<{
    taskId: string
    childThreadId: string
    status: DelegatedTaskStatus
  }>
  askParentQuestion(input: {
    childThreadId: string
    childTurnId?: string
    question: string
    options?: GateOption[]
    context?: unknown
  }): Promise<{
    status: "answered" | "cancelled"
    questionId: string
    answer?: string
    answeredBy?: "lead_agent" | "human"
  }>
  answerDelegatedQuestion(input: {
    questionId: string
    answer: string
    answeredBy: "lead_agent" | "human"
    expectedParentThreadId?: string
  }): DelegatedQuestion
}

export interface CollabMcpDeps {
  store: HephStore
  engine: CollabEnginePort
  gates: GateService
  getWorktree: () => ChannelWorktreeHost | undefined
}

export type CollabToolHandler = (
  ctx: CollabSessionContext,
  params: unknown,
) => Promise<unknown>

function asRecord(params: unknown): Record<string, unknown> {
  if (typeof params !== "object" || params === null) {
    throw new Error("tool params must be an object")
  }
  return params as Record<string, unknown>
}

function requireString(params: Record<string, unknown>, key: string): string {
  const value = params[key]
  if (typeof value !== "string" || value.trim() === "") {
    throw new Error(`tool param "${key}" must be a non-empty string`)
  }
  return value
}

function optionalString(
  params: Record<string, unknown>,
  key: string,
): string | undefined {
  const value = params[key]
  if (value === undefined) return undefined
  if (typeof value !== "string" || value.trim() === "") {
    throw new Error(`tool param "${key}" must be a non-empty string`)
  }
  return value
}

function optionalRawString(
  params: Record<string, unknown>,
  key: string,
): string | undefined {
  const value = params[key]
  if (value === undefined) return undefined
  if (typeof value !== "string") {
    throw new Error(`tool param "${key}" must be a string`)
  }
  return value
}

function optionalEnum<const T extends string>(
  params: Record<string, unknown>,
  key: string,
  allowed: readonly T[],
): T | undefined {
  const value = params[key]
  if (value === undefined) return undefined
  if (typeof value !== "string" || !allowed.includes(value as T)) {
    throw new Error(`tool param "${key}" must be one of: ${allowed.join(", ")}`)
  }
  return value as T
}

function optionalFiniteNumber(
  params: Record<string, unknown>,
  key: string,
): number | undefined {
  const value = params[key]
  if (value === undefined) return undefined
  if (typeof value !== "number" || !Number.isFinite(value)) {
    throw new Error(`tool param "${key}" must be a finite number`)
  }
  return value
}

function requireLead(ctx: CollabSessionContext, tool: CollabToolName): void {
  if (ctx.isSubagent) {
    throw new Error(`collab tool "${tool}" is not allowed for subagent role`)
  }
}

function requireSubagent(
  ctx: CollabSessionContext,
  tool: CollabToolName,
): void {
  if (!ctx.isSubagent) {
    throw new Error(`collab tool "${tool}" is only allowed for subagent role`)
  }
}

function requireActiveTurnId(
  ctx: CollabSessionContext,
  tool: CollabToolName,
): string {
  if (!ctx.turnId) {
    throw new Error(`collab tool "${tool}" requires an active turn`)
  }
  return ctx.turnId
}

function requireOwnedChildTask(
  deps: CollabMcpDeps,
  parentThreadId: string,
  childThreadId: string,
) {
  const task = deps.store.delegatedTasks.getByChildThread(childThreadId)
  if (!task || task.parentThreadId !== parentThreadId) {
    throw new Error(
      `child thread ${childThreadId} is not a delegated task owned by thread ${parentThreadId}`,
    )
  }
  return task
}

function sliceUtf8ByBytes(
  text: string,
  byteOffset: number,
  maxBytes: number,
): {
  text: string
  nextOffset: number | null
  truncated: boolean
  totalBytes: number
} {
  const totalBytes = Buffer.byteLength(text, "utf8")
  const start = Math.max(0, Math.trunc(byteOffset))
  const budget = Math.max(
    1,
    Math.min(Math.trunc(maxBytes), MCP_RESULT_MAX_BYTES),
  )
  if (start >= totalBytes) {
    return { text: "", nextOffset: null, truncated: false, totalBytes }
  }
  let pos = 0
  let used = 0
  let out = ""
  for (const char of text) {
    const charBytes = Buffer.byteLength(char, "utf8")
    if (pos < start) {
      pos += charBytes
      continue
    }
    if (out !== "" && used + charBytes > budget) {
      return { text: out, nextOffset: pos, truncated: true, totalBytes }
    }
    out += char
    pos += charBytes
    used += charBytes
    if (used >= budget && pos < totalBytes) {
      return { text: out, nextOffset: pos, truncated: true, totalBytes }
    }
  }
  return { text: out, nextOffset: null, truncated: false, totalBytes }
}

function formatReadMessage(
  msg: Message,
  textOffset: number,
  maxBytes: number,
): Record<string, unknown> {
  const sliced = sliceUtf8ByBytes(msg.body, textOffset, maxBytes)
  return {
    id: msg.id,
    sequence: msg.sequence,
    authorType: msg.authorType,
    authorLabel: msg.authorLabel,
    ...(msg.agentProfileId !== undefined
      ? { agentProfileId: msg.agentProfileId }
      : {}),
    body: sliced.text,
    textTruncated: sliced.truncated,
    nextTextOffset: sliced.nextOffset,
    totalBytes: sliced.totalBytes,
    ...(msg.artifactIds !== undefined ? { artifactIds: msg.artifactIds } : {}),
    createdAt: msg.createdAt,
  }
}

function formatReadMessageWithinBudget(
  msg: Message,
  textOffset: number,
  maxBodyBytes: number,
  maxSerializedBytes: number,
): Record<string, unknown> {
  const initial = formatReadMessage(msg, textOffset, maxBodyBytes)
  if (
    Buffer.byteLength(JSON.stringify(initial), "utf8") <= maxSerializedBytes
  ) {
    return initial
  }
  const start = Math.max(0, Math.trunc(textOffset))
  const totalBytes = Buffer.byteLength(msg.body, "utf8")
  const remainingBytes = Math.max(1, totalBytes - start)
  let lo = 1
  let hi = Math.min(Math.max(1, Math.trunc(maxBodyBytes)), remainingBytes)
  let best = formatReadMessage(msg, textOffset, 1)
  while (lo <= hi) {
    const mid = Math.floor((lo + hi) / 2)
    const candidate = formatReadMessage(msg, textOffset, mid)
    if (
      Buffer.byteLength(JSON.stringify(candidate), "utf8") <= maxSerializedBytes
    ) {
      best = candidate
      lo = mid + 1
    } else {
      hi = mid - 1
    }
  }
  return best
}

async function listTeamAgents(
  deps: CollabMcpDeps,
  ctx: CollabSessionContext,
): Promise<unknown> {
  requireLead(ctx, "list_team_agents")
  const agents = deps.store.agents
    .listByWorkspace(ctx.workspaceId, { includeArchived: false })
    .filter((agent) => agent.id !== ctx.agentProfileId)
    .map((agent) => ({
      id: agent.id,
      name: agent.name,
      ...(agent.description !== undefined
        ? { description: agent.description }
        : {}),
      providerId: agent.providerId,
      permissionPolicy: agent.permissionPolicy,
    }))
  return { agents }
}

async function delegateTask(
  deps: CollabMcpDeps,
  ctx: CollabSessionContext,
  params: unknown,
): Promise<unknown> {
  requireLead(ctx, "delegate_task")
  const turnId = requireActiveTurnId(ctx, "delegate_task")
  const record = asRecord(params)
  const targetAgent = requireString(record, "targetAgent")
  const task = requireString(record, "task")
  const title = optionalString(record, "title")
  const isolation = optionalEnum(record, "isolation", ["shared", "worktree"])
  const mode = optionalEnum(record, "mode", ["async", "wait"])
  const rawTimeout = optionalFiniteNumber(record, "timeoutMs")
  const timeoutMs =
    rawTimeout !== undefined
      ? Math.max(0, Math.min(Math.trunc(rawTimeout), MAX_WAIT_TIMEOUT_MS))
      : undefined
  const permissionPolicy = optionalEnum(record, "permissionPolicy", [
    "readonly",
    "ask",
    "accept_edits",
    "full_access",
    "inherit",
  ])
  const relayNote = optionalRawString(record, "relayNote")
  const includeReferenceContext = record.includeReferenceContext
  if (
    includeReferenceContext !== undefined &&
    typeof includeReferenceContext !== "boolean"
  ) {
    throw new Error('tool param "includeReferenceContext" must be a boolean')
  }
  const clientRequestId = optionalString(record, "clientRequestId")

  return deps.engine.delegateTask({
    parentThreadId: ctx.threadId,
    parentTurnId: turnId,
    parentAgentProfileId: ctx.agentProfileId,
    targetAgent,
    task,
    ...(title !== undefined ? { title } : {}),
    ...(isolation !== undefined ? { isolation } : {}),
    ...(mode !== undefined ? { mode } : {}),
    ...(timeoutMs !== undefined ? { timeoutMs } : {}),
    ...(permissionPolicy !== undefined ? { permissionPolicy } : {}),
    ...(relayNote !== undefined ? { relayNote } : {}),
    ...(includeReferenceContext !== undefined
      ? { includeReferenceContext }
      : {}),
    ...(clientRequestId !== undefined ? { clientRequestId } : {}),
  })
}

async function taskStatus(
  deps: CollabMcpDeps,
  ctx: CollabSessionContext,
  params: unknown,
): Promise<unknown> {
  requireLead(ctx, "task_status")
  const record = asRecord(params)
  const taskId = requireString(record, "taskId")
  return deps.engine.getDelegatedTaskView(ctx.threadId, taskId)
}

async function taskSend(
  deps: CollabMcpDeps,
  ctx: CollabSessionContext,
  params: unknown,
): Promise<unknown> {
  requireLead(ctx, "task_send")
  requireActiveTurnId(ctx, "task_send")
  const record = asRecord(params)
  const childThreadId = requireString(record, "childThreadId")
  const message = requireString(record, "message")
  const mode = optionalEnum(record, "mode", ["steer", "queue", "auto"])

  requireOwnedChildTask(deps, ctx.threadId, childThreadId)

  const pendingQuestions =
    deps.store.delegatedQuestions.listPendingByChild(childThreadId)
  if (pendingQuestions.length > 0) {
    const ids = pendingQuestions.map((q) => q.id).join(" or ")
    throw new Error(
      `Nothing was sent: thread ${childThreadId} is waiting on a question, and a message cannot reach it. Read the question with pending_request action "read", childThreadId ${childThreadId}, and questionId ${ids}. Answer it with action "respond" only when the answer follows from the user's instructions; otherwise ask the user. Never guess an answer.`,
    )
  }

  const actor = deps.store.agents.get(ctx.agentProfileId)
  return deps.engine.sendToDelegatedTask({
    parentThreadId: ctx.threadId,
    childThreadId,
    message,
    ...(mode !== undefined ? { mode } : {}),
    ...(actor?.name !== undefined ? { authorLabel: actor.name } : {}),
  })
}

async function taskCancel(
  deps: CollabMcpDeps,
  ctx: CollabSessionContext,
  params: unknown,
): Promise<unknown> {
  requireLead(ctx, "task_cancel")
  requireActiveTurnId(ctx, "task_cancel")
  const record = asRecord(params)
  const taskId = requireString(record, "taskId")
  const reason = optionalRawString(record, "reason")
  return deps.engine.cancelDelegatedTask({
    parentThreadId: ctx.threadId,
    taskId,
    ...(reason !== undefined ? { reason } : {}),
  })
}

async function threadRead(
  deps: CollabMcpDeps,
  ctx: CollabSessionContext,
  params: unknown,
): Promise<unknown> {
  const record = asRecord(params)
  const targetThreadId = optionalString(record, "threadId") ?? ctx.threadId
  const messageId = optionalString(record, "messageId")
  const rawAfterSequence = optionalFiniteNumber(record, "afterSequence")
  const afterSequence =
    rawAfterSequence !== undefined
      ? Math.max(0, Math.trunc(rawAfterSequence))
      : 0
  const rawLimit = optionalFiniteNumber(record, "limit")
  const limit =
    rawLimit !== undefined
      ? Math.max(1, Math.min(Math.trunc(rawLimit), MAX_THREAD_READ_LIMIT))
      : DEFAULT_THREAD_READ_LIMIT
  const rawTextOffset = optionalFiniteNumber(record, "textOffset")
  const textOffset =
    rawTextOffset !== undefined ? Math.max(0, Math.trunc(rawTextOffset)) : 0
  const rawMaxBytes = optionalFiniteNumber(record, "maxBytes")
  const maxBytes =
    rawMaxBytes !== undefined
      ? Math.max(1, Math.min(Math.trunc(rawMaxBytes), MCP_RESULT_MAX_BYTES))
      : DEFAULT_THREAD_READ_MAX_BYTES

  const target = deps.store.threads.get(targetThreadId)
  if (!target || target.workspaceId !== ctx.workspaceId) {
    throw new Error(`thread ${targetThreadId} is not accessible`)
  }
  const isSelf = target.id === ctx.threadId
  const isAncestor =
    !isSelf &&
    deps.store.threads
      .getAncestorChain(ctx.threadId)
      .some((ancestor) => ancestor.id === target.id)
  const isOwnedChild =
    !isSelf &&
    !isAncestor &&
    deps.store.delegatedTasks.getByChildThread(target.id)?.parentThreadId ===
      ctx.threadId
  if (!isSelf && !isAncestor && !isOwnedChild) {
    throw new Error(
      `access denied: thread ${target.id} is not the current thread, an ancestor, or an owned delegated child`,
    )
  }

  if (messageId !== undefined) {
    const msg = deps.store.messages.get(messageId)
    if (!msg || msg.threadId !== target.id) {
      throw new Error(`message ${messageId} not found in thread ${target.id}`)
    }
    return {
      threadId: target.id,
      message: formatReadMessageWithinBudget(
        msg,
        textOffset,
        maxBytes,
        THREAD_READ_RESULT_BUDGET_BYTES,
      ),
    }
  }

  const page = deps.store.messages.listPageByThread(target.id, {
    afterSequence,
    limit,
  })
  const messages: Record<string, unknown>[] = []
  let usedBytes = 0
  let stoppedEarly = false

  for (const msg of page.messages) {
    if (messages.length === 0) {
      const entry = formatReadMessageWithinBudget(
        msg,
        textOffset,
        maxBytes,
        THREAD_READ_RESULT_BUDGET_BYTES,
      )
      messages.push(entry)
      usedBytes += Buffer.byteLength(JSON.stringify(entry), "utf8")
      continue
    }
    const remainingBudget = THREAD_READ_RESULT_BUDGET_BYTES - usedBytes - 1
    if (remainingBudget <= 0) {
      stoppedEarly = true
      break
    }
    const entry = formatReadMessage(msg, textOffset, maxBytes)
    const entryBytes = Buffer.byteLength(JSON.stringify(entry), "utf8")
    if (entryBytes > remainingBudget) {
      stoppedEarly = true
      break
    }
    messages.push(entry)
    usedBytes += entryBytes + 1
  }

  const hasMore =
    stoppedEarly || page.hasMore || page.messages.length > messages.length
  const nextSequence = hasMore ? (messages.at(-1)?.sequence ?? null) : null
  return {
    threadId: target.id,
    messages,
    hasMore,
    nextSequence,
  }
}

async function pendingRequest(
  deps: CollabMcpDeps,
  ctx: CollabSessionContext,
  params: unknown,
): Promise<unknown> {
  requireLead(ctx, "pending_request")
  const record = asRecord(params)
  const action = optionalEnum(record, "action", ["read", "respond"])
  if (!action) {
    throw new Error('tool param "action" must be "read" or "respond"')
  }
  const childThreadId = requireString(record, "childThreadId")
  const questionId = requireString(record, "questionId")

  requireOwnedChildTask(deps, ctx.threadId, childThreadId)

  const question = deps.store.delegatedQuestions.get(questionId)
  if (
    !question ||
    question.childThreadId !== childThreadId ||
    question.parentThreadId !== ctx.threadId
  ) {
    throw new Error(
      `delegated question ${questionId} not found for child thread ${childThreadId} (pending_request only handles subagent ask_parent questions, never human decision gates)`,
    )
  }

  if (action === "read") {
    return {
      questionId: question.id,
      taskId: question.taskId,
      childThreadId: question.childThreadId,
      status: question.status,
      question: question.question,
      ...(question.options !== undefined ? { options: question.options } : {}),
      ...(question.context !== undefined ? { context: question.context } : {}),
      ...(question.answer !== undefined ? { answer: question.answer } : {}),
      ...(question.answeredBy !== undefined
        ? { answeredBy: question.answeredBy }
        : {}),
      createdAt: question.createdAt,
      ...(question.answeredAt !== undefined
        ? { answeredAt: question.answeredAt }
        : {}),
    }
  }

  requireActiveTurnId(ctx, "pending_request")
  const answer = requireString(record, "answer")
  const answered = deps.engine.answerDelegatedQuestion({
    questionId,
    answer,
    answeredBy: "lead_agent",
    expectedParentThreadId: ctx.threadId,
  })
  return {
    status: answered.status,
    questionId: answered.id,
    childThreadId: answered.childThreadId,
    answer: answered.answer,
    answeredBy: answered.answeredBy,
  }
}

async function askParent(
  deps: CollabMcpDeps,
  ctx: CollabSessionContext,
  params: unknown,
): Promise<unknown> {
  requireSubagent(ctx, "ask_parent")
  const turnId = requireActiveTurnId(ctx, "ask_parent")
  const record = asRecord(params)
  const question = requireString(record, "question")
  let options: GateOption[] | undefined
  if (record.options !== undefined) {
    if (!Array.isArray(record.options)) {
      throw new Error('tool param "options" must be an array')
    }
    options = record.options.map((item) => GateOptionSchema.parse(item))
  }
  return deps.engine.askParentQuestion({
    childThreadId: ctx.threadId,
    childTurnId: turnId,
    question,
    ...(options !== undefined ? { options } : {}),
    ...(record.context !== undefined ? { context: record.context } : {}),
  })
}

async function askHumanGate(
  deps: CollabMcpDeps,
  ctx: CollabSessionContext,
  params: unknown,
): Promise<unknown> {
  const turnId = requireActiveTurnId(ctx, "ask_human_gate")
  const record = asRecord(params)
  const question = requireString(record, "question")
  const title =
    typeof record.title === "string" && record.title.trim() !== ""
      ? record.title
      : question.length > 60
        ? `${question.slice(0, 59)}…`
        : question
  const gate = deps.gates.raiseQuestionGate({
    workspaceId: ctx.workspaceId,
    threadId: ctx.threadId,
    turnId,
    title,
    payload: {
      question,
      ...(Array.isArray(record.options) ? { options: record.options } : {}),
      ...(record.context !== undefined ? { context: record.context } : {}),
    },
  })
  try {
    const resolution = await deps.gates.awaitResolution(gate.id)
    return { status: "resolved", gateId: gate.id, resolution }
  } catch (error) {
    if (error instanceof GateCancelledError) {
      return { status: "cancelled", gateId: gate.id }
    }
    throw error
  }
}

async function postArtifact(
  deps: CollabMcpDeps,
  ctx: CollabSessionContext,
  params: unknown,
): Promise<unknown> {
  const turnId = requireActiveTurnId(ctx, "thread_post_artifact")
  const record = asRecord(params)
  const title = requireString(record, "title")
  const body = typeof record.body === "string" ? record.body : undefined
  let uri: string
  if (typeof record.uri === "string" && record.uri !== "") {
    uri = record.uri
  } else if (body !== undefined) {
    uri = `memo:${title}`
  } else {
    throw new Error('tool param "uri" is required when "body" is absent')
  }
  const thread = deps.store.threads.get(ctx.threadId)
  if (!thread) throw new Error(`thread ${ctx.threadId} not found`)
  const actor = deps.store.agents.get(ctx.agentProfileId)
  if (!actor) throw new Error("calling agent profile not found")
  const turn = deps.store.turns.get(turnId)
  const trigger =
    turn?.triggerMessageId !== undefined
      ? deps.store.messages.get(turn.triggerMessageId)
      : undefined

  const artifact = deps.store.artifacts.attach({
    workspaceId: thread.workspaceId,
    threadId: thread.id,
    turnId,
    kind: typeof record.kind === "string" ? record.kind : "artifact",
    label: title,
    uri,
    ...(body !== undefined ? { metadata: { body } } : {}),
  })
  await deps.engine.appendLedgerMessage({
    threadId: thread.id,
    authorType: "agent",
    authorLabel: actor.name,
    agentProfileId: actor.id,
    body: body ?? title,
    artifactIds: [artifact.id],
    ...(trigger !== undefined
      ? {
          rootRequestId: trigger.rootRequestId ?? trigger.id,
          hopCount: trigger.hopCount,
        }
      : {}),
  })
  return { status: "attached", artifactId: artifact.id }
}

function checkUserFeedback(
  deps: CollabMcpDeps,
  ctx: CollabSessionContext,
): SteeringSnapshot {
  const turnId = requireActiveTurnId(ctx, "check_user_feedback")
  return deps.engine.takeSteeringSnapshot(ctx.threadId, turnId)
}

/**
 * The collab tool handlers. Every handler checks role access and resolves
 * workspace/thread/agent identity server-side from `ctx`, never from tool
 * params.
 */
export function createCollabMcpHandlers(
  deps: CollabMcpDeps,
): Record<CollabToolName, CollabToolHandler> {
  return {
    list_team_agents: (ctx) => listTeamAgents(deps, ctx),
    delegate_task: (ctx, params) => delegateTask(deps, ctx, params),
    task_status: (ctx, params) => taskStatus(deps, ctx, params),
    task_send: (ctx, params) => taskSend(deps, ctx, params),
    task_cancel: (ctx, params) => taskCancel(deps, ctx, params),
    thread_read: (ctx, params) => threadRead(deps, ctx, params),
    pending_request: (ctx, params) => pendingRequest(deps, ctx, params),
    ask_parent: (ctx, params) => askParent(deps, ctx, params),
    ask_human_gate: (ctx, params) => askHumanGate(deps, ctx, params),
    thread_post_artifact: (ctx, params) => postArtifact(deps, ctx, params),
    check_user_feedback: (ctx) => Promise.resolve(checkUserFeedback(deps, ctx)),
  }
}

/**
 * Daemon-side dispatch for the `collab.invoke` RPC. Always derives
 * `isSubagent` from the persisted thread row (never trusts client input),
 * enforces the role-scoped tool whitelist, and resolves the active turn
 * dynamically from persisted turns.
 */
export class CollabMcpRuntime {
  private readonly handlers: Record<CollabToolName, CollabToolHandler>

  constructor(private readonly deps: CollabMcpDeps) {
    this.handlers = createCollabMcpHandlers(deps)
  }

  async invokeTool(
    tool: string,
    identity: {
      threadId: string
      agentProfileId: string
      isSubagent?: boolean
    },
    params: unknown,
  ): Promise<unknown> {
    if (!COLLAB_TOOLS.includes(tool as CollabToolName)) {
      throw new Error(
        `unknown collab tool "${tool}" — allowed: ${COLLAB_TOOLS.join(", ")}`,
      )
    }
    const thread = this.deps.store.threads.get(identity.threadId)
    if (!thread) {
      throw new Error(`thread ${identity.threadId} not found`)
    }
    const isSubagent = thread.relationshipToParent === "subagent"
    const allowedTools = toolsForRole(isSubagent)
    if (!allowedTools.includes(tool as CollabToolName)) {
      throw new Error(
        `collab tool "${tool}" is not allowed for ${isSubagent ? "subagent" : "lead"} role`,
      )
    }
    const actor = this.deps.store.agents.get(identity.agentProfileId)
    if (!actor || actor.workspaceId !== thread.workspaceId) {
      throw new Error(
        `collab identity mismatch: agent ${identity.agentProfileId} does not belong to workspace ${thread.workspaceId}`,
      )
    }
    if (isSubagent) {
      const delegatedTask = this.deps.store.delegatedTasks.getByChildThread(
        thread.id,
      )
      if (!delegatedTask || actor.id !== delegatedTask.targetAgentProfileId) {
        throw new Error(
          `collab identity mismatch: agent ${actor.id} is not the assigned subagent for thread ${thread.id}`,
        )
      }
    } else {
      const activeAgent = thread.activeAgentProfileId
        ? this.deps.store.agents.get(thread.activeAgentProfileId)
        : undefined
      const channel = this.deps.store.channels.get(thread.channelId)
      const resolvedLeadId =
        activeAgent && !activeAgent.archivedAt
          ? activeAgent.id
          : channel?.leadAgentId
      if (!resolvedLeadId || actor.id !== resolvedLeadId) {
        throw new Error("collab caller is not the active Lead of this thread")
      }
    }
    const activeTurn = this.deps.store.turns
      .listByThread(thread.id)
      .findLast(
        (turn) =>
          turn.agentProfileId === actor.id &&
          (turn.status === "running" || turn.status === "waiting_gate"),
      )
    const ctx: CollabSessionContext = {
      workspaceId: thread.workspaceId,
      threadId: thread.id,
      ...(activeTurn !== undefined ? { turnId: activeTurn.id } : {}),
      agentProfileId: actor.id,
      isSubagent,
    }
    return this.handlers[tool as CollabToolName](ctx, params ?? {})
  }
}

type BridgeSession = Pick<
  CollabSessionContext,
  "threadId" | "agentProfileId" | "isSubagent"
>

export interface CollabBridgeEnv {
  daemonUrl: string
  daemonToken?: string
  collabToken?: string
  mintCollabToken?: (session: BridgeSession) => string
}

/** Absolute path of the compiled stdio bridge entry (same dist dir). */
export function collabBridgeEntryPath(): string {
  return fileURLToPath(new URL("./collab-bridge.js", import.meta.url))
}

/**
 * Session-scoped MCP server spec injected into `openSessionOpts`.
 * Omits `HEPH_TURN_ID` so the MCP server fingerprint remains stable
 * across turns on the same thread/agent session.
 */
export function collabMcpServerSpec(
  session: BridgeSession,
  bridge: CollabBridgeEnv,
): {
  id: string
  command: string
  args: string[]
  env: Record<string, string>
} {
  const scopedToken = bridge.collabToken ?? bridge.mintCollabToken?.(session)
  return {
    id: COLLAB_MCP_SERVER_ID,
    command: process.execPath,
    args: [collabBridgeEntryPath()],
    env: {
      HEPH_THREAD_ID: session.threadId,
      HEPH_AGENT_PROFILE_ID: session.agentProfileId,
      HEPH_IS_SUBAGENT: session.isSubagent ? "1" : "0",
      HEPH_DAEMON_URL: bridge.daemonUrl,
      ...(scopedToken === undefined
        ? { HEPH_TOKEN: bridge.daemonToken ?? "" }
        : {
            HEPH_COLLAB_ENDPOINT: `${bridge.daemonUrl}/api/collab`,
            HEPH_COLLAB_TOKEN: scopedToken,
          }),
    },
  }
}
