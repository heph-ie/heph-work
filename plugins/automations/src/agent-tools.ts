import {
  type AgentToolSpec,
  defineAgentTool,
  type HephHostContext,
} from "@heph/plugin-sdk/host"
import {
  type Automation,
  AutomationActionSchema,
  type AutomationCreate,
  type AutomationRun,
  type AutomationSummary,
} from "@heph/protocol"
import { z } from "zod/v4"
import { nextRun } from "./schedule.js"

const text = z.string().trim().min(1)
const workspace = z.object({ workspaceId: z.string().min(1) })
// The store persists only cron and manual schedules. Restrict intervals to
// uniform UTC steps, avoiding partial steps at hour/day boundaries.
const steps = [
  1, 2, 3, 4, 5, 6, 10, 12, 15, 20, 30, 60, 120, 180, 240, 360, 480, 720, 1440,
] as const
function cronFor(minutes: number) {
  if (minutes === 1440) return "0 0 * * *"
  if (minutes === 60) return "0 * * * *"
  return minutes < 60 ? `*/${minutes} * * * *` : `0 */${minutes / 60} * * *`
}

function intervalFor(data: AutomationCreate) {
  if (data.scheduleKind !== "cron" || data.timezone !== "UTC") return null
  return steps.find((step) => cronFor(step) === data.cronExpr) ?? null
}

const list = z.strictObject({})
const byId = z.strictObject({ id: text })
const toggle = byId.extend({ enabled: z.boolean() })
const create = z
  .strictObject({
    name: text,
    action: z.enum(AutomationActionSchema.options).default("run_thread"),
    prompt: z.string().min(1),
    agentProfileId: text,
    isolation: z.enum(["shared", "worktree"]),
    scheduleKind: z.enum(["manual", "cron", "interval"]),
    cronExpression: text.optional().describe("Required for cron schedules"),
    intervalMinutes: z
      .literal(steps)
      .optional()
      .describe("Required for interval schedules, aligned to midnight UTC"),
    timezone: text.optional(),
    enabled: z.boolean().default(true),
    precheckCommand: z.string().min(1).optional(),
  })
  .refine(
    (data) => (data.scheduleKind === "cron") === !!data.cronExpression,
    "Supply cronExpression exactly for cron schedules",
  )
  .refine(
    (data) =>
      (data.scheduleKind === "interval") === !!data.intervalMinutes &&
      (!data.intervalMinutes || !data.timezone || data.timezone === "UTC"),
    "Supply intervalMinutes exactly for interval schedules, which use UTC",
  )

function input<T extends z.ZodType>(schema: T) {
  return {
    inputJsonSchema: z.toJSONSchema(schema, { io: "input" }),
    parseInput: (raw: unknown) => schema.parse(raw),
  }
}

function fields(
  raw: z.output<typeof create>,
  workspaceId: string,
): AutomationCreate {
  const {
    cronExpression,
    precheckCommand,
    intervalMinutes,
    scheduleKind,
    ...data
  } = raw
  return {
    ...data,
    workspaceId,
    scheduleKind: scheduleKind === "interval" ? "cron" : scheduleKind,
    timezone: intervalMinutes ? "UTC" : data.timezone,
    cronExpr: intervalMinutes ? cronFor(intervalMinutes) : cronExpression,
    precheckCmd: precheckCommand,
  }
}

function describe(item: Automation): AutomationSummary {
  return {
    id: item.id,
    action: item.action,
    updatedAt: item.updatedAt,
    name: item.name,
    scheduleKind: item.scheduleKind,
    cronExpression: item.cronExpr ?? null,
    intervalMinutes: intervalFor(item),
    enabled: item.enabled,
    lastStatus: item.lastStatus ?? null,
    nextRunAt: item.nextRunAt ?? null,
    agentProfileId: item.agentProfileId,
    isolation: item.isolation,
  }
}

interface Operations {
  list(workspaceId: string): Promise<Automation[]>
  get(id: string, workspaceId: string): Promise<Automation>
  create(data: AutomationCreate): Promise<Automation>
  toggle(target: Automation, enabled: boolean): Promise<Automation>
  runNow(target: Automation): Promise<AutomationRun>
}

// Keep direct SDK callers on the same validation and execution path.
function prepared<T extends z.ZodType>(
  schema: T,
  prepare: NonNullable<AgentToolSpec<z.output<T>>["prepare"]>,
) {
  const callbacks: Pick<
    AgentToolSpec<z.output<T>>,
    "prepare" | "handler" | "confirmSummary"
  > = {
    prepare,
    async confirmSummary(input, caller) {
      return (await prepare(input, caller)).confirm ?? null
    },
    async handler(input, caller) {
      return (await prepare(input, caller)).execute()
    },
  }
  return { ...input(schema), ...callbacks }
}

export function registerAutomationTools(ctx: HephHostContext, ops: Operations) {
  ctx.agentTools.register(
    defineAgentTool({
      name: "automation_list",
      description:
        "List automations in this workspace without prompts or shell commands.",
      risk: "read",
      roleScope: "lead",
      ...input(list),
      async handler(_, caller) {
        const { workspaceId } = workspace.parse(caller)
        const items = await ops.list(workspaceId)
        return items
          .filter((item) => item.workspaceId === workspaceId)
          .map(describe)
      },
    }),
  )
  ctx.agentTools.register(
    defineAgentTool({
      name: "automation_create",
      description:
        "Create a manual, UTC interval or recurring cron automation in this workspace. Optional precheckCommand runs in a shell before scheduled runs.",
      risk: "confirm",
      roleScope: "lead",
      ...prepared(create, (raw, caller) => {
        const { workspaceId } = workspace.parse(caller)
        const data = fields(raw, workspaceId)
        const next = nextRun(data)
        const interval = intervalFor(data)
        const prompt =
          data.prompt.length > 500
            ? `${data.prompt.slice(0, 500)}…`
            : data.prompt
        const confirm = {
          title: `Create automation “${data.name}”`,
          detail: [
            `Schedule: ${data.cronExpr ? `cron ${data.cronExpr} (${data.timezone ?? "local"})` : "manual"}`,
            ...(interval ? [`Interval: every ${interval} minutes`] : []),
            `Enabled: ${data.enabled}`,
            ...(next ? [`Next run: ${next}`] : []),
            `Action: ${data.action}`,
            "Revision: new",
            `Agent: ${data.agentProfileId}`,
            `Isolation: ${data.isolation}`,
            ...(data.precheckCmd
              ? [`precheckCommand: ${data.precheckCmd}`]
              : []),
            `Prompt: ${prompt}`,
          ].join("\n"),
        }
        return {
          confirm,
          execute: async () => describe(await ops.create(data)),
        }
      }),
    }),
  )
  ctx.agentTools.register(
    defineAgentTool({
      name: "automation_toggle",
      description: "Enable or disable an automation in this workspace by id.",
      risk: "confirm",
      roleScope: "lead",
      ...prepared(toggle, async (raw, caller) => {
        const { workspaceId } = workspace.parse(caller)
        const { id, enabled } = raw
        const item = await ops.get(id, workspaceId)
        return {
          confirm: {
            title: `${enabled ? "Enable" : "Disable"} automation “${item.name}”`,
            detail: targetDetail(item),
          },
          execute: async () => describe(await ops.toggle(item, enabled)),
        }
      }),
    }),
  )
  ctx.agentTools.register(
    defineAgentTool({
      name: "automation_run_now",
      description:
        "Run a workspace automation immediately, bypassing scheduled prechecks.",
      risk: "confirm",
      roleScope: "lead",
      ...prepared(byId, async (raw, caller) => {
        const { workspaceId } = workspace.parse(caller)
        const item = await ops.get(raw.id, workspaceId)
        return {
          confirm: {
            title: `Run automation “${item.name}” now`,
            detail: targetDetail(item),
          },
          execute: () => ops.runNow(item),
        }
      }),
    }),
  )
}

function targetDetail(item: Automation) {
  return [
    `Revision: ${item.updatedAt}`,
    `Action: ${item.action}`,
    `Agent: ${item.agentProfileId}`,
    `Isolation: ${item.isolation}`,
    ...(item.precheckCmd ? [`Scheduled precheck: ${item.precheckCmd}`] : []),
    `Prompt: ${item.prompt}`,
  ].join("\n")
}
