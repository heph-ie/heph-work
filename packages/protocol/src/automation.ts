import { z } from "zod"
import type { MessageDelivery } from "./delivery.js"
import type { Turn } from "./entities.js"

export const AutomationIsolationSchema = z.enum(["shared", "worktree"])
export type AutomationIsolation = z.infer<typeof AutomationIsolationSchema>
export const AutomationScheduleKindSchema = z.enum(["manual", "cron"])
export type AutomationScheduleKind = z.infer<
  typeof AutomationScheduleKindSchema
>
export const AutomationRunStatusSchema = z.enum([
  "queued",
  "running",
  "completed",
  "failed",
  "skipped_precheck",
  "cancelled",
])
export type AutomationRunStatus = z.infer<typeof AutomationRunStatusSchema>
export const AutomationTriggerSchema = z.enum(["schedule", "manual"])
export type AutomationTrigger = z.infer<typeof AutomationTriggerSchema>

const text = z.string().min(1)
const timestamp = z.iso.datetime({ offset: true })
const generated = { id: text, createdAt: timestamp, updatedAt: timestamp }

export function isReasoningOptionId(id: string) {
  return /^(?:effort|thought[-_]?level|reasoning|(?:model[-_]?)?reasoning[-_]?effort|thinking(?:[-_]?(?:level|effort))?)$/i.test(
    id,
  )
}

const model = z.string().trim().min(1).max(256)
const configOptions = z
  .record(
    z
      .string()
      .refine(isReasoningOptionId, "Only reasoning options are allowed"),
    z.string().trim().min(1).max(128),
  )
  .refine(
    (options) => Object.keys(options).length <= 8,
    "Too many execution options",
  )
export const ExecutionConfigSchema = z.strictObject({
  model: model.optional(),
  configOptions: configOptions.optional(),
})
export type ExecutionConfig = z.infer<typeof ExecutionConfigSchema>

export const AutomationActionSchema = z.enum(["run_thread", "enqueue_todo"])
export const AutomationCreateSchema = z.strictObject({
  ...ExecutionConfigSchema.shape,
  action: AutomationActionSchema.default("run_thread"),
  workspaceId: text,
  name: text,
  prompt: text,
  agentProfileId: text,
  isolation: AutomationIsolationSchema,
  scheduleKind: AutomationScheduleKindSchema,
  cronExpr: text.optional(),
  timezone: text.optional(),
  precheckCmd: text.optional(),
  enabled: z.boolean(),
  nextRunAt: timestamp.optional(),
  lastRunAt: timestamp.optional(),
  lastStatus: AutomationRunStatusSchema.optional(),
})
export type AutomationCreate = z.input<typeof AutomationCreateSchema>
export function assertAutomationExecution(
  input: Pick<AutomationCreate, "action" | "model" | "configOptions">,
) {
  if (input.action === "enqueue_todo" && (input.model || input.configOptions))
    throw new Error("enqueue_todo does not support model or configOptions")
}
export const AutomationSchema = AutomationCreateSchema.extend(generated)
export type Automation = z.infer<typeof AutomationSchema>
// Agent-facing projection excludes prompts and executable prechecks.
export type AutomationSummary = Pick<
  Automation,
  | "id"
  | "name"
  | "action"
  | "isolation"
  | "agentProfileId"
  | "updatedAt"
  | "scheduleKind"
  | "enabled"
> & {
  model: string | null
  configOptions: Record<string, string> | null
  cronExpression: string | null
  intervalMinutes: number | null
  lastStatus: AutomationRunStatus | null
  nextRunAt: string | null
}
export const AutomationPatchSchema = AutomationCreateSchema.omit({
  workspaceId: true,
})
  .partial()
  .extend({
    model: model.nullish(),
    configOptions: configOptions.nullish(),
    action: AutomationActionSchema.optional(),
    cronExpr: text.nullish(),
    timezone: text.nullish(),
    precheckCmd: text.nullish(),
    nextRunAt: timestamp.nullish(),
    lastRunAt: timestamp.nullish(),
    lastStatus: AutomationRunStatusSchema.nullish(),
  })
export type AutomationPatch = z.infer<typeof AutomationPatchSchema>

export const ExecutionPhaseSchema = z.enum([
  "provisioning",
  "dispatching",
  "running",
])
const executionFields = {
  executionAttemptId: text.optional(),
  executionPhase: ExecutionPhaseSchema.optional(),
  executionAgentId: text.optional(),
  executionMessageId: text.optional(),
  executionTurnId: text.optional(),
}

export const AutomationRunCreateSchema = z.strictObject({
  ...executionFields,
  worktreeId: text.optional(),
  model: model.optional(),
  automationId: text,
  workspaceId: text,
  channelId: text.optional(),
  threadId: text.optional(),
  status: AutomationRunStatusSchema,
  trigger: AutomationTriggerSchema,
  error: z.string().optional(),
  startedAt: timestamp.optional(),
  finishedAt: timestamp.optional(),
})
export type AutomationRunCreate = z.infer<typeof AutomationRunCreateSchema>
export const AutomationRunSchema = AutomationRunCreateSchema.extend({
  scheduledFor: timestamp.optional(),
  id: text,
  startedAt: timestamp,
})
export type AutomationRun = z.infer<typeof AutomationRunSchema>
export const AutomationRunPatchSchema = AutomationRunCreateSchema.omit({
  automationId: true,
  workspaceId: true,
  startedAt: true,
})
  .partial()
  .extend({
    channelId: text.nullish(),
    threadId: text.nullish(),
    error: z.string().nullish(),
    finishedAt: timestamp.nullish(),
  })
export type AutomationRunPatch = z.infer<typeof AutomationRunPatchSchema>

export const WorkTodoStatusSchema = z.enum([
  "backlog",
  "running",
  "review",
  "done",
  "failed",
  "cancelled",
])
export type WorkTodoStatus = z.infer<typeof WorkTodoStatusSchema>
export const WorkTodoPrioritySchema = z.enum(["low", "normal", "high"])
export type WorkTodoPriority = z.infer<typeof WorkTodoPrioritySchema>
export const WorkTodoAssigneeKindSchema = z.enum([
  "human",
  "unassigned",
  "agent",
])
export type WorkTodoAssigneeKind = z.infer<typeof WorkTodoAssigneeKindSchema>

/** Patches omit untouched fields and use null to clear a previous agent. */
export function normalizeWorkTodoAssignee<T>(
  {
    assigneeKind,
    agentProfileId,
  }: { assigneeKind?: unknown; agentProfileId?: T },
  mode: "create" | "patch" = "create",
) {
  if (
    mode === "patch" &&
    assigneeKind === undefined &&
    agentProfileId === undefined
  )
    return {}
  const kind = WorkTodoAssigneeKindSchema.parse(
    assigneeKind ?? (agentProfileId ? "agent" : "unassigned"),
  )
  if (kind !== "agent")
    return {
      assigneeKind: kind,
      agentProfileId: mode === "patch" ? null : undefined,
    }
  if (agentProfileId === undefined) return { assigneeKind: kind }
  return { assigneeKind: kind, agentProfileId }
}

export const WorkTodoCreatorKindSchema = z.enum([
  "human",
  "agent",
  "automation",
])
export type WorkTodoCreatorKind = z.infer<typeof WorkTodoCreatorKindSchema>

export const WorkTodoNoteCreateSchema = z.strictObject({
  todoId: text,
  authorKind: z.enum(["human", "agent"]),
  authorAgentId: text.optional(),
  authorLabel: text,
  body: z.string().trim().min(1),
})
export type WorkTodoNoteCreate = z.infer<typeof WorkTodoNoteCreateSchema>
export const WorkTodoNoteSchema = WorkTodoNoteCreateSchema.extend({
  id: text,
  createdAt: timestamp,
})
export type WorkTodoNote = z.infer<typeof WorkTodoNoteSchema>

export const WorkTodoCreateSchema = z.strictObject({
  ...executionFields,
  workspaceId: text,
  title: z.string().trim().min(1),
  prompt: z.string().default(""),
  assigneeKind: WorkTodoAssigneeKindSchema.default("unassigned"),
  createdByKind: WorkTodoCreatorKindSchema.default("human"),
  createdByAgentId: text.optional(),
  sourceChannelId: text.optional(),
  sourceThreadId: text.optional(),
  agentProfileId: text.optional(),
  isolation: AutomationIsolationSchema,
  status: WorkTodoStatusSchema,
  priority: WorkTodoPrioritySchema,
  channelId: text.optional(),
  threadId: text.optional(),
  worktreeId: text.optional(),
  sourceRef: text.optional(),
  completedAt: timestamp.optional(),
})
export type WorkTodoCreate = z.input<typeof WorkTodoCreateSchema>
export const WorkTodoSchema = WorkTodoCreateSchema.extend(generated)
export type WorkTodo = z.infer<typeof WorkTodoSchema>

export type ExecutionBinding = Pick<
  AutomationRun | WorkTodo,
  "threadId" | "executionAgentId" | "executionMessageId" | "executionTurnId"
>

/** Reconcile records from one thread before trusting the transport outcome. */
export function reconcileExecution(
  { executionAgentId, executionMessageId, executionTurnId }: ExecutionBinding,
  turns: Turn[],
  deliveries: MessageDelivery[] = [],
): { status: Turn["status"]; turn?: Turn; error?: string } | undefined {
  if (!executionAgentId || (!executionTurnId && !executionMessageId)) return
  // A steered turn was triggered by an earlier message.
  const turn = turns.find(
    (candidate) =>
      candidate.agentProfileId === executionAgentId &&
      (executionTurnId
        ? candidate.id === executionTurnId
        : candidate.triggerMessageId === executionMessageId),
  )
  if (turn && turn.status !== "queued") return { status: turn.status, turn }
  if (!executionMessageId) return
  const delivery = deliveries.find(
    (candidate) =>
      candidate.messageId === executionMessageId &&
      candidate.agentProfileId === executionAgentId,
  )
  switch (delivery?.status) {
    case "failed":
      return { status: "failed", error: delivery.errorMessage }
    case "cancelled":
      return { status: "cancelled" }
    case "queued":
    case "claimed":
    case "paused":
      return { status: "queued" }
  }
}

export const WorkTodoPatchSchema = WorkTodoCreateSchema.omit({
  workspaceId: true,
})
  .partial()
  .extend({
    executionAttemptId: text.nullish(),
    executionAgentId: text.nullish(),
    executionPhase: ExecutionPhaseSchema.nullish(),
    executionMessageId: text.nullish(),
    executionTurnId: text.nullish(),
    // Zod applies defaults even inside optional fields. Patches must stay sparse.
    prompt: z.string().optional(),
    assigneeKind: WorkTodoAssigneeKindSchema.optional(),
    createdByKind: WorkTodoCreatorKindSchema.optional(),
    createdByAgentId: text.nullish(),
    sourceChannelId: text.nullish(),
    sourceThreadId: text.nullish(),
    agentProfileId: text.nullish(),
    channelId: text.nullish(),
    threadId: text.nullish(),
    worktreeId: text.nullish(),
    sourceRef: text.nullish(),
    completedAt: timestamp.nullish(),
  })
export type WorkTodoPatch = z.infer<typeof WorkTodoPatchSchema>

// Re-routing a card invalidates its execution destination, never its provenance.
export function workTodoBindingPatch(
  task: WorkTodo,
  patch: WorkTodoPatch,
): WorkTodoPatch {
  if (
    (patch.agentProfileId !== undefined &&
      (patch.agentProfileId ?? undefined) !== task.agentProfileId) ||
    (patch.assigneeKind !== undefined &&
      patch.assigneeKind !== task.assigneeKind) ||
    (patch.isolation !== undefined && patch.isolation !== task.isolation)
  )
    return {
      ...patch,
      channelId: null,
      threadId: null,
      worktreeId: null,
      executionAttemptId: null,
      executionAgentId: null,
      executionPhase: null,
      executionMessageId: null,
      executionTurnId: null,
    }
  return patch
}
