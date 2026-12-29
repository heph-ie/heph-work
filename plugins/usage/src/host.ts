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

const query = z
  .object({
    range: z.enum(["7d", "30d", "90d", "all"]).default("30d"),
    workspaceId: z.string().min(1).optional(),
  })
  .strict()
function descending(a: { totalTokens: number }, b: { totalTokens: number }) {
  return b.totalTokens - a.totalTokens
}
async function summary(ctx: HephHostContext, raw: unknown) {
  const { range, workspaceId } = query.parse(raw)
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
    topThreads: [...result.topThreads].sort(descending),
  }
}
export type UsageSummary = Awaited<ReturnType<typeof summary>>
export default defineHostPlugin((ctx: HephHostContext) => {
  ctx.rpc.register({
    method: "usage.summary",
    handler: (raw) => summary(ctx, raw),
  })
})
