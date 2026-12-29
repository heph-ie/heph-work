import type { UsageAggregateResult, UsageAggregateRow } from "@heph/protocol"

// Standard text tier, USD per million. Assume 5-minute Claude writes,
// ordinary input rates for writes without a separate token price.
// https://platform.claude.com/docs/en/about-claude/pricing
// https://developers.openai.com/api/docs/pricing
// https://ai.google.dev/gemini-api/docs/pricing
// https://api-docs.deepseek.com/quick_start/pricing
function rate(
  input: number,
  output: number,
  cacheRead: number,
  cacheWrite = input,
) {
  return { input, output, cacheRead, cacheWrite }
}
const sonnet = rate(3, 15, 0.3, 3.75)
const codex = rate(1.25, 10, 0.125)
const pro = rate(1.25, 10, 0.125)
const flash = rate(0.3, 2.5, 0.03)
const deepseek = rate(0.28, 0.42, 0.028)
const models: [RegExp, ReturnType<typeof rate>][] = [
  [/opus[-.]?(4[-.][5-9]|5)/, rate(5, 25, 0.5, 6.25)],
  [/opus/, rate(15, 75, 1.5, 18.75)],
  [/sonnet-5/, rate(2, 10, 0.2, 2.5)],
  [/sonnet/, sonnet],
  [/3-5-haiku/, rate(0.8, 4, 0.08, 1)],
  [/haiku/, rate(1, 5, 0.1, 1.25)],
  [/gpt-4o-mini/, rate(0.15, 0.6, 0.075)],
  [/gpt-4o/, rate(2.5, 10, 1.25)],
  [/gpt-4\.1-mini/, rate(0.4, 1.6, 0.1)],
  [/gpt-4\.1/, rate(2, 8, 0.5)],
  [/o[34]-mini|o4\b/, rate(1.1, 4.4, 0.275)],
  [/o3\b/, rate(2, 8, 0.5)],
  [/gpt-5\.5/, rate(5, 30, 0.5)],
  [/gpt-5\.4-mini/, rate(0.75, 4.5, 0.075)],
  [/gpt-5\.4/, rate(2.5, 15, 0.25)],
  [/gpt-5\.[23]/, rate(1.75, 14, 0.175)],
  [/gpt-5-mini/, rate(0.25, 2, 0.025)],
  [/gpt|codex/, codex],
  // V4 peak rates. Aggregate rows lack time-of-day billing detail.
  [/deepseek.*v4.*flash/, rate(0.3, 1.2, 0.006)],
  [/deepseek.*v4.*pro/, rate(1.32, 3.96, 0.044)],
  [/deepseek/, deepseek],
  [/flash-lite/, rate(0.1, 0.4, 0.01)],
  [/flash|neon/, flash],
  [/gemini/, pro],
]
const providers: [RegExp, ReturnType<typeof rate>][] = [
  [/claude|anthropic/, sonnet],
  [/google|gemini|antigravity/, pro],
  [/deepseek/, deepseek],
  [/openai|codex|opencode/, codex],
]
// Only pricing uses aliases. Display and grouping retain the reported ID.
export function normalizeModelId(raw?: string | null): string {
  let key = (raw ?? "")
    .trim()
    .toLowerCase()
    .replace(/^(?:anthropic|google|openai|deepseek|openrouter|vertex_ai)\//, "")
  while (key) {
    const bare = key
      .replace(
        /(?:\[\d+(?:\.\d+)?[km]\]|:thinking|:extended|-thinking|-v\d+:\d+|[-@]\d{4}-?\d{2}-?\d{2})$/,
        "",
      )
      .trim()
    const candidate = bare.replace(
      /-(?:minimal|none|low|medium|high|xhigh)$/,
      "",
    )
    const next = /[-\d]/.test(candidate) ? candidate : bare
    if (next === key) return key
    key = next
  }
  return "unknown"
}

function resolveRate(providerId: string, modelId?: string) {
  const key = normalizeModelId(modelId)
  return (
    models.find(([pattern]) => pattern.test(key))?.[1] ??
    providers.find(([pattern]) =>
      pattern.test(providerId.toLowerCase()),
    )?.[1] ??
    codex
  )
}

type Usage = Omit<UsageAggregateRow, "turnCount" | "totalTokens">
export function estimateCostUsd(
  row: Usage & { providerId: string; modelId?: string },
) {
  const prices = resolveRate(row.providerId, row.modelId)
  return (
    (row.inputTokens * prices.input +
      row.outputTokens * prices.output +
      row.cacheReadTokens * prices.cacheRead +
      row.cacheWriteTokens * prices.cacheWrite) /
    1e6
  )
}
export function rollUpCosts(buckets: UsageAggregateResult["costBuckets"]) {
  const projects = new Map<string, number>()
  const agents = new Map<string, number>()
  const models = new Map<string, number>()
  let total = 0
  for (const bucket of buckets) {
    const value = estimateCostUsd(bucket)
    total += value
    const { workspaceId, providerId, modelId } = bucket
    projects.set(workspaceId, (projects.get(workspaceId) ?? 0) + value)
    agents.set(providerId, (agents.get(providerId) ?? 0) + value)
    models.set(modelId, (models.get(modelId) ?? 0) + value)
  }
  return { total, projects, agents, models }
}

export function cacheHitRate({
  inputTokens,
  cacheReadTokens,
}: Pick<Usage, "inputTokens" | "cacheReadTokens">) {
  const requests = inputTokens + cacheReadTokens
  return requests ? cacheReadTokens / requests : 0
}
export const dayMs = 86400000
export function utcDay(now: Date) {
  return Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate())
}
export function buildHeatmapDays(
  byDay: readonly (Pick<UsageAggregateRow, "totalTokens"> & {
    date: string
    turnCount: number
  })[],
  weeks = 12,
  now = new Date(),
) {
  const today = utcDay(now)
  const start = today - (((now.getUTCDay() + 6) % 7) + (weeks - 1) * 7) * dayMs
  const lookup = new Map(byDay.map((d) => [d.date, d]))
  const days = Array.from({ length: weeks * 7 }, (_, i) => {
    const time = start + i * dayMs
    const date = new Date(time).toISOString().slice(0, 10)
    const row = time <= today ? lookup.get(date) : undefined
    return {
      date,
      totalTokens: row?.totalTokens ?? 0,
      turnCount: row?.turnCount ?? 0,
    }
  })
  // Rank positive observations only. Ties share the upper percentile.
  const active = days
    .map((d) => d.totalTokens)
    .filter(Boolean)
    .sort((a, b) => a - b)
  return days.map((day) => {
    const rank = active.lastIndexOf(day.totalTokens) + 1
    const level: 0 | 1 | 2 | 3 | 4 = !rank
      ? day.turnCount
        ? 1
        : 0
      : rank <= active.length / 4
        ? 1
        : rank <= active.length / 2
          ? 2
          : rank <= active.length * 0.75
            ? 3
            : 4
    return { ...day, level }
  })
}
