import { defineHostPlugin, type HephHostContext } from "@heph/plugin-sdk/host"
import type { UsageAggregateResult } from "@heph/protocol"
import { z } from "zod"
import {
  buildHeatmapDays,
  cacheHitRate,
  dayMs,
  rollUpCosts,
  utcDay,
} from "./pricing.js"

const ranges = ["7d", "30d", "90d", "all"] as const
const query = z
  .object({
    range: z.enum(ranges).default("30d"),
    workspaceId: z.string().min(1).optional(),
  })
  .strict()
const toolQuery = query.omit({ workspaceId: true })

function descending(a: { totalTokens: number }, b: { totalTokens: number }) {
  return b.totalTokens - a.totalTokens
}

function rankings(
  result: UsageAggregateResult,
  costs: ReturnType<typeof rollUpCosts>,
) {
  return {
    byAgent: result.byAgent
      .map((row) => ({
        ...row,
        estimatedCostUsd: costs.agents.get(row.providerId) ?? 0,
      }))
      .sort(descending),
    byModel: result.byModel
      .map((row) => ({
        ...row,
        estimatedCostUsd: costs.models.get(row.modelId) ?? 0,
      }))
      .sort(descending),
  }
}

function usageWindow(
  ctx: HephHostContext,
  { range, workspaceId }: z.infer<typeof query>,
) {
  const now = new Date()
  const today = utcDay(now)
  const start =
    range === "all"
      ? undefined
      : today - (Number.parseInt(range, 10) - 1) * dayMs
  function aggregate(from: number | undefined) {
    return ctx.rpc.dispatch("usage.aggregate", {
      ...(workspaceId ? { workspaceId } : {}),
      ...(from === undefined ? {} : { sinceIso: new Date(from).toISOString() }),
    }) as Promise<UsageAggregateResult>
  }
  return { now, today, start, aggregate }
}

async function summary(ctx: HephHostContext, raw: unknown) {
  const args = query.parse(raw)
  const { range } = args
  const { now, today, start, aggregate } = usageWindow(ctx, args)
  const result = await aggregate(start)
  const history =
    range === "7d" || range === "30d"
      ? await aggregate(today - 83 * dayMs)
      : result
  const days = new Map(result.byDay.map((row) => [row.date, row]))
  const daily = []
  const first =
    start ??
    result.byDay.reduce(
      (min, row) => Math.min(min, Date.parse(row.date)),
      Infinity,
    )
  for (let time = first; time <= today; time += dayMs) {
    const date = new Date(time).toISOString().slice(0, 10)
    daily.push(
      days.get(date) ?? {
        date,
        totalTokens: 0,
        inputTokens: 0,
        outputTokens: 0,
        cacheReadTokens: 0,
        cacheWriteTokens: 0,
        turnCount: 0,
      },
    )
  }
  const costs = rollUpCosts(result.costBuckets)
  return {
    totals: {
      ...result.totals,
      estimatedCostUsd: costs.total,
      cacheHitRate: cacheHitRate(result.totals),
    },
    daily,
    heatmap: buildHeatmapDays(history.byDay, 12, now),
    byWorkspace: result.byWorkspace
      .map((row) => ({
        ...row,
        estimatedCostUsd: costs.projects.get(row.workspaceId) ?? 0,
      }))
      .sort(descending),
    ...rankings(result, costs),
    topThreads: [...result.topThreads].sort(descending),
  }
}
export type UsageSummary = Awaited<ReturnType<typeof summary>>
export default defineHostPlugin((ctx: HephHostContext) => {
  ctx.rpc.register({
    method: "usage.summary",
    handler: (raw) => summary(ctx, raw),
  })
  ctx.agentTools.register({
    name: "usage_summary",
    description:
      "Summarize this workspace's turns, token usage and estimated USD costs by agent and model over UTC calendar days.",
    risk: "read",
    roleScope: "lead",
    inputJsonSchema: {
      type: "object",
      properties: {
        range: {
          type: "string",
          enum: ranges,
          default: "30d",
        },
      },
      additionalProperties: false,
    },
    parseInput: (raw) => toolQuery.parse(raw),
    async handler(raw, caller) {
      const { range } = toolQuery.parse(raw)
      const workspaceId = z.string().min(1).parse(caller.workspaceId)
      const { start, aggregate } = usageWindow(ctx, { range, workspaceId })
      const result = await aggregate(start)
      const costs = rollUpCosts(result.costBuckets)
      const { turnCount, inputTokens, outputTokens, totalTokens } =
        result.totals
      return {
        turns: turnCount,
        inputTokens,
        outputTokens,
        totalTokens,
        estimatedCostUsd: costs.total,
        ...rankings(result, costs),
      }
    },
  })
})
