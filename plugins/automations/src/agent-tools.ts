import {
  type AgentToolSpec,
  defineAgentTool,
  type HephHostContext,
} from "@heph/plugin-sdk/host"
import {
  type AgentProfile,
  type Automation,
  AutomationActionSchema,
  type AutomationCreate,
  type AutomationPatch,
  type AutomationRun,
  type AutomationSummary,
  assertAutomationExecution,
  ExecutionConfigSchema,
} from "@heph/protocol"
import { Cron } from "croner"
import { z } from "zod"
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
const creation = z.strictObject({
  ...ExecutionConfigSchema.shape,
  name: text,
  action: AutomationActionSchema.default("run_thread"),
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
const create = creation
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

const update = byId.extend({
  patch: creation
    .partial()
    .extend({
      action: AutomationActionSchema.optional(),
      enabled: z.boolean().optional(),
      model: creation.shape.model.nullable(),
      configOptions: creation.shape.configOptions.nullable(),
      cronExpression: text.nullish(),
      timezone: text.nullish(),
      precheckCommand: text.nullish(),
    })
    .refine((patch) => Object.keys(patch).length > 0, "Empty patch"),
})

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

function frequency(data: AutomationCreate) {
  if (data.scheduleKind !== "cron" || !data.cronExpr) return []
  const [first, second] = new Cron(data.cronExpr.trim(), {
    paused: true,
    timezone: data.timezone,
  }).nextRuns(2)
  if (!second) return []
  const seconds = (second.getTime() - first.getTime()) / 1000
  if (seconds >= 300) return []
  return [
    `Runs every ${seconds % 60 ? `${seconds} sec` : `${seconds / 60} min`}`,
  ]
}

function overrides(data: AutomationCreate) {
  return [
    ...(data.model ? [`Model: ${data.model}`] : []),
    ...Object.entries(data.configOptions ?? {}).map(
      ([key, value]) => `${key}: ${value}`,
    ),
  ]
}

function reviewUpdate(
  item: Automation,
  patch: z.output<typeof update>["patch"],
) {
  const {
    scheduleKind = patch.intervalMinutes ? "interval" : item.scheduleKind,
    cronExpression = scheduleKind === "cron" ? item.cronExpr : undefined,
    timezone = scheduleKind === "cron" ? item.timezone : undefined,
    precheckCommand = item.precheckCmd,
    model = item.model,
    configOptions = item.configOptions,
    ...rest
  } = patch
  const raw = create.parse({
    name: item.name,
    action: item.action,
    prompt: item.prompt,
    agentProfileId: item.agentProfileId,
    isolation: item.isolation,
    enabled: item.enabled,
    ...rest,
    scheduleKind,
    cronExpression: cronExpression ?? undefined,
    timezone: timezone ?? undefined,
    precheckCommand: precheckCommand ?? undefined,
    model: model ?? undefined,
    configOptions: configOptions ?? undefined,
  })
  const data = fields(raw, item.workspaceId)
  assertAutomationExecution(data)
  nextRun(data)
  const changes: AutomationPatch = {}
  const detail: string[] = []
  const labels = {
    name: "Name",
    action: "Action",
    prompt: "Prompt",
    agentProfileId: "Agent",
    isolation: "Isolation",
    enabled: "Enabled",
    scheduleKind: "Schedule",
    cronExpr: "Cron",
    timezone: "Timezone",
    precheckCmd: "Precheck command",
    model: "Model",
  }
  for (const key of Object.keys(labels) as (keyof typeof labels)[]) {
    if ((item[key] ?? null) === (data[key] ?? null)) continue
    Object.assign(changes, { [key]: data[key] ?? null })
    detail.push(
      `${labels[key]}: ${item[key] ?? "Default"} → ${data[key] ?? "Default"}`,
    )
  }
  const options = new Set([
    ...Object.keys(item.configOptions ?? {}),
    ...Object.keys(data.configOptions ?? {}),
  ])
  for (const key of options) {
    const from = item.configOptions?.[key]
    const to = data.configOptions?.[key]
    if (from === to) continue
    changes.configOptions = data.configOptions ?? null
    detail.push(`${key}: ${from ?? "Default"} → ${to ?? "Default"}`)
  }
  if (!detail.length) throw new Error("No changes to approve")
  return { changes, detail: [...detail, ...frequency(data)].join("\n") }
}

function describe(item: Automation): AutomationSummary {
  return {
    id: item.id,
    model: item.model ?? null,
    configOptions: item.configOptions ?? null,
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
  update(target: Automation, patch: AutomationPatch): Promise<Automation>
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

const routing = {
  intent: "automations",
  guidance:
    "Use automation_* to inspect, create, or edit persistent scheduled/recurring workspace work; never substitute native cron, wakeups, polling, or shell loops.",
}

export function registerAutomationTools(ctx: HephHostContext, ops: Operations) {
  async function validateAgent(workspaceId: string, id: string) {
    const agents = (await ctx.rpc.dispatch("agent.list", {
      workspaceId,
    })) as AgentProfile[]
    if (
      !agents.some(
        (a) =>
          a.id === id &&
          (!a.workspaceId || a.workspaceId === workspaceId) &&
          !a.archivedAt,
      )
    )
      throw new Error("Select an active agent in this workspace")
  }
  ctx.agentTools.register(
    defineAgentTool({
      name: "automation_list",
      description:
        "Find existing Heph Work automations before scheduling or changing persistent work. Omits prompts and shell commands.",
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
        "Schedule persistent future or recurring work in Heph Work. Use instead of native cron, wakeups, polling or shell loops. Supports manual, UTC interval and recurring cron triggers. Optional precheckCommand runs in a shell before scheduled runs.",
      risk: "confirm",
      roleScope: "lead",
      routing,
      ...prepared(create, async (raw, caller) => {
        const { workspaceId } = workspace.parse(caller)
        const data = fields(create.parse(raw), workspaceId)
        assertAutomationExecution(data)
        await validateAgent(workspaceId, data.agentProfileId)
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
            ...(interval && interval >= 5
              ? [`Interval: every ${interval} minutes`]
              : frequency(data)),
            `Enabled: ${data.enabled}`,
            ...(next ? [`Next run: ${next}`] : []),
            `Action: ${data.action}`,
            "Revision: new",
            `Agent: ${data.agentProfileId}`,
            `Isolation: ${data.isolation}`,
            ...overrides(data),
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
      name: "automation_update",
      description:
        "Change a persistent workspace automation’s schedule, model or execution options by id without creating a duplicate. Omitted fields stay unchanged. Set model or configOptions to null for defaults. configOptions replaces the entire map.",
      risk: "confirm",
      roleScope: "lead",
      routing,
      ...prepared(update, async (raw, caller) => {
        const { workspaceId } = workspace.parse(caller)
        const { id, patch } = update.parse(raw)
        const item = structuredClone(await ops.get(id, workspaceId))
        const { changes, detail } = reviewUpdate(item, patch)
        if (changes.agentProfileId)
          await validateAgent(workspaceId, changes.agentProfileId)
        return {
          confirm: { title: `Update automation “${item.name}”`, detail },
          execute: async () => {
            if (changes.agentProfileId)
              await validateAgent(workspaceId, changes.agentProfileId)
            return describe(await ops.update(item, changes))
          },
        }
      }),
    }),
  )
  ctx.agentTools.register(
    defineAgentTool({
      name: "automation_toggle",
      description:
        "Pause or resume a persistent Heph Work automation by id while preserving its schedule.",
      risk: "confirm",
      roleScope: "lead",
      routing,
      ...prepared(toggle, async (raw, caller) => {
        const { workspaceId } = workspace.parse(caller)
        const { id, enabled } = raw
        const item = await ops.get(id, workspaceId)
        return {
          confirm: {
            title: `${enabled ? "Enable" : "Disable"} automation “${item.name}”`,
            detail: targetDetail(item),
          },
          execute: async () => describe(await ops.update(item, { enabled })),
        }
      }),
    }),
  )
  ctx.agentTools.register(
    defineAgentTool({
      name: "automation_run_now",
      description:
        "Run an existing Heph Work automation only when immediate execution is requested. Bypasses scheduled prechecks.",
      risk: "confirm",
      roleScope: "lead",
      routing,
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
    ...overrides(item),
    ...(item.precheckCmd ? [`Scheduled precheck: ${item.precheckCmd}`] : []),
    `Prompt: ${item.prompt}`,
  ].join("\n")
}
