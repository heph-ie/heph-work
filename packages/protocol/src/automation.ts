import { z } from "zod"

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

export const AutomationCreateSchema = z.strictObject({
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
export type AutomationCreate = z.infer<typeof AutomationCreateSchema>
export const AutomationSchema = AutomationCreateSchema.extend(generated)
export type Automation = z.infer<typeof AutomationSchema>
export const AutomationPatchSchema = AutomationCreateSchema.omit({
  workspaceId: true,
})
  .partial()
  .extend({
    cronExpr: text.nullish(),
    timezone: text.nullish(),
    precheckCmd: text.nullish(),
    nextRunAt: timestamp.nullish(),
    lastRunAt: timestamp.nullish(),
    lastStatus: AutomationRunStatusSchema.nullish(),
  })
export type AutomationPatch = z.infer<typeof AutomationPatchSchema>

export const AutomationRunCreateSchema = z.strictObject({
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
export const WorkTodoCreateSchema = z.strictObject({
  workspaceId: text,
  title: text,
  prompt: text,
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
export type WorkTodoCreate = z.infer<typeof WorkTodoCreateSchema>
export const WorkTodoSchema = WorkTodoCreateSchema.extend(generated)
export type WorkTodo = z.infer<typeof WorkTodoSchema>
export const WorkTodoPatchSchema = WorkTodoCreateSchema.omit({
  workspaceId: true,
})
  .partial()
  .extend({
    agentProfileId: text.nullish(),
    channelId: text.nullish(),
    threadId: text.nullish(),
    worktreeId: text.nullish(),
    sourceRef: text.nullish(),
    completedAt: timestamp.nullish(),
  })
export type WorkTodoPatch = z.infer<typeof WorkTodoPatchSchema>
