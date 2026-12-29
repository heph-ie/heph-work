import { defineHostPlugin, type HephHostContext } from "@heph/plugin-sdk/host"
import type { UsageAggregateResult, UsageAggregateRow } from "@heph/protocol"
import { z } from "zod"
import {
  buildHeatmapDays,
  cacheHitRate,
  dayMs,
  estimateCostUsd,
  utcDay,
} from "./pricing.js"

const query = z
  .object({
    range: z.enum(["7d", "30d", "90d", "all"]).default("30d"),
    workspaceId: z.string().min(1).optional(),
  })
  .strict()
function counted<T extends UsageAggregateRow>(row: T) {
  return { ...row, totalTokens: row.inputTokens + row.outputTokens }
}
function descending(a: { totalTokens: number }, b: { totalTokens: number }) {
  return b.totalTokens - a.totalTokens
}
function cost(result: UsageAggregateResult) {
  return result.byAgent.reduce((sum, row) => sum + estimateCostUsd(row), 0)
}
async function summary(ctx: HephHostContext, raw: unknown) {
  const { range, workspaceId } = query.parse(raw)
  const now = new Date()
  const today = utcDay(now)
  const start =
    range === "all"
      ? undefined
      : today - (Number.parseInt(range, 10) - 1) * dayMs
  function aggregate(from: number | undefined, id = workspaceId) {
    return ctx.rpc.dispatch("usage.aggregate", {
      ...(id ? { workspaceId: id } : {}),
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
      counted(
        days.get(date) ?? {
          date,
          inputTokens: 0,
          outputTokens: 0,
          cacheReadTokens: 0,
          cacheWriteTokens: 0,
          turnCount: 0,
        },
      ),
    )
  }
  const estimatedCostUsd = cost(result)
  // The protocol groups models independently of projects. Resolve each
  // project's mix only when the first snapshot covers multiple projects.
  const byWorkspace = []
  for (const row of result.byWorkspace) {
    const value =
      result.byWorkspace.length === 1
        ? estimatedCostUsd
        : cost(await aggregate(start, row.workspaceId))
    byWorkspace.push({ ...counted(row), estimatedCostUsd: value })
  }
  return {
    totals: {
      ...result.totals,
      estimatedCostUsd,
      cacheHitRate: cacheHitRate(result.totals),
    },
    daily,
    heatmap: buildHeatmapDays(history.byDay, 12, now),
    byWorkspace: byWorkspace.sort(descending),
    byAgent: result.byAgent
      .map((row) => ({
        ...counted(row),
        estimatedCostUsd: estimateCostUsd(row),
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
