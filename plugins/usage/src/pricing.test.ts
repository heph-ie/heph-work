import { expect, it } from "vitest"
import {
  buildHeatmapDays,
  cacheHitRate,
  estimateCostUsd,
  normalizeModelId,
  rollUpCosts,
} from "./pricing.js"

it.each([
  ["claude-code", "claude-opus-4-1", 110.25],
  ["claude-code", "claude-opus-4-6", 36.75],
  ["anthropic", "claude-sonnet-4", 22.05],
  ["opencode", "anthropic/claude-haiku-4-5", 7.35],
  ["opencode", "deepseek-v4-flash", 1.806],
  ["codex", "gpt-5.5", 40.5],
  ["codex", "gpt-4o", 16.25],
  ["openai", "o3", 12.5],
  ["openai", "o4-mini", 6.875],
  ["codex", "gpt-5-codex", 12.625],
  ["antigravity", "gemini-2.5-pro", 12.625],
  ["google", "gemini-neon", 3.13],
  ["opencode", "deepseek-chat", 1.008],
  ["claude-code", undefined, 22.05],
  ["unknown", undefined, 12.625],
])("prices %s / %s", (providerId, modelId, expected) => {
  expect(
    estimateCostUsd({
      providerId,
      modelId,
      inputTokens: 1e6,
      outputTokens: 1e6,
      cacheReadTokens: 1e6,
      cacheWriteTokens: 1e6,
    }),
  ).toBeCloseTo(expected, 8)
})
it.each([
  [0, 0, 0],
  [10, 0, 0],
  [0, 10, 1],
  [10, 30, 0.75],
])(
  "cache ratio for %i input and %i reads",
  (inputTokens, cacheReadTokens, expected) => {
    expect(cacheHitRate({ inputTokens, cacheReadTokens })).toBe(expected)
  },
)
it("aligns UTC weeks and ranks active days independently of blank cells and outliers", () => {
  const days = buildHeatmapDays(
    [1, 2, 3, 10000].map((outputTokens, i) => ({
      date: `2026-12-2${1 + i}`,
      totalTokens: outputTokens + 1,
      turnCount: 1,
    })),
    12,
    new Date("2026-12-25T01:30:00+02:00"),
  )
  expect(days).toHaveLength(84)
  expect(days[0].date).toBe("2026-10-05")
  expect(days.at(-1)?.date).toBe("2026-12-27")
  expect(days.slice(-7).map((d) => d.level)).toEqual([1, 2, 3, 4, 0, 0, 0])
  expect(days.at(-4)?.totalTokens).toBe(10001)
})

it.each([
  [null, "unknown"],
  ["  ", "unknown"],
  [" anthropic/claude-sonnet-4-5-20250929-thinking[1m] ", "claude-sonnet-4-5"],
  ["openai/gpt-5.4-2025-05-14-xhigh", "gpt-5.4"],
  ["claude-opus-4-6-v1:0:extended[200k]", "claude-opus-4-6"],
  ["gemini-2.5-pro:thinking-high", "gemini-2.5-pro"],
  ["mistral-medium", "mistral-medium"],
  ["o3-low", "o3"],
])("normalizes %s for pricing", (raw, key) =>
  expect(normalizeModelId(raw)).toBe(key),
)

it("rolls model rates across both providers and projects", () => {
  const bucket = {
    workspaceId: "one",
    providerId: "antigravity",
    modelId: "gpt-5.4",
    inputTokens: 1e6,
    outputTokens: 0,
    cacheReadTokens: 0,
    cacheWriteTokens: 0,
    totalTokens: 1e6,
    turnCount: 1,
  }
  const costs = rollUpCosts([
    bucket,
    { ...bucket, modelId: "claude-sonnet-4-5-thinking" },
    { ...bucket, workspaceId: "two" },
    { ...bucket, providerId: "codex" },
  ])
  expect(costs.total).toBe(10.5)
  expect(costs.agents.get("antigravity")).toBe(8)
  expect(costs.projects.get("one")).toBe(8)
  expect(costs.models.get("gpt-5.4")).toBe(7.5)
})
