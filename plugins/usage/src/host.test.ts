import type {
  AgentToolCallerContext,
  AgentToolSpec,
  HephHostContext,
  RpcMethodSpec,
} from "@heph/plugin-sdk/host"
import { afterEach, beforeEach, expect, it, vi } from "vitest"
import register, { type UsageSummary } from "./host.js"

const zero = {
  totalTokens: 0,
  inputTokens: 0,
  outputTokens: 0,
  cacheReadTokens: 0,
  cacheWriteTokens: 0,
  turnCount: 0,
}
const empty = {
  totals: { ...zero, totalTokens: 0, durationMs: 0 },
  byDay: [],
  byWorkspace: [],
  byAgent: [],
  byModel: [],
  costBuckets: [],
  topThreads: [],
}
function setup() {
  const dispatch = vi.fn().mockResolvedValue(empty)
  let run!: RpcMethodSpec["handler"]
  let tool!: AgentToolSpec
  register({
    agentTools: {
      register(spec: AgentToolSpec) {
        tool = spec
      },
    },
    rpc: {
      dispatch,
      register({ handler, method }: RpcMethodSpec) {
        expect(method).toBe("usage.summary")
        run = handler
      },
    },
  } as unknown as HephHostContext)
  return {
    dispatch,
    tool,
    invoke: async (input: unknown, workspaceId = "w") =>
      tool.handler(tool.parseInput?.(input), {
        workspaceId,
      } as AgentToolCallerContext),
    summary: (input: unknown) => run(input) as Promise<UsageSummary>,
  }
}
beforeEach(() => {
  vi.useFakeTimers()
  vi.setSystemTime(new Date("2026-12-28T23:59:59Z"))
})
afterEach(() => {
  vi.useRealTimers()
})
it.each([
  ["7d", 7, "2026-12-22"],
  ["30d", 30, "2026-11-29"],
  ["90d", 90, "2026-09-30"],
  ["all", 0, ""],
])("filters %s and fills an empty calendar", async (range, length, start) => {
  const { dispatch, summary } = setup()
  const result = await summary({ workspaceId: "w", range })
  expect(dispatch).toHaveBeenNthCalledWith(1, "usage.aggregate", {
    workspaceId: "w",
    ...(start ? { sinceIso: `${start}T00:00:00.000Z` } : {}),
  })
  expect(dispatch).toHaveBeenCalledTimes(length === 7 || length === 30 ? 2 : 1)
  for (const [, args] of dispatch.mock.calls) expect(args.workspaceId).toBe("w")
  expect(result.daily).toHaveLength(length)
  expect(result.heatmap).toHaveLength(84)
  expect(result.totals).toMatchObject({ cacheHitRate: 0, estimatedCostUsd: 0 })
})
it("keeps historical heatmap activity outside the selected range", async () => {
  const { dispatch, summary } = setup()
  dispatch.mockResolvedValueOnce(empty).mockResolvedValueOnce({
    ...empty,
    byDay: [{ ...zero, date: "2026-11-01", turnCount: 3, inputTokens: 30 }],
  })
  const result = await summary({})
  expect(result.daily).toHaveLength(30)
  expect(result.heatmap.find((d) => d.date === "2026-11-01")?.turnCount).toBe(3)
  expect(result.totals.turnCount).toBe(0)
})
it("prices each project by its own model mix and sorts all rankings", async () => {
  const { dispatch, summary } = setup()
  const buckets = ["claude-code", "codex"].map((providerId, i) => ({
    ...zero,
    workspaceId: providerId,
    providerId,
    modelId: i ? "gpt-5-codex" : "claude-sonnet-4",
    inputTokens: (i + 1) * 1e6,
    cacheReadTokens: i * 1e6,
    totalTokens: (2 * i + 1) * 1e6,
    turnCount: 1,
  }))
  dispatch.mockResolvedValueOnce({
    ...empty,
    totals: {
      ...empty.totals,
      inputTokens: 3e6,
      cacheReadTokens: 1e6,
      totalTokens: 4e6,
    },
    byAgent: buckets,
    byModel: buckets,
    byWorkspace: buckets,
    costBuckets: buckets,
    byDay: [{ ...zero, date: "2026-12-26", turnCount: 1, totalTokens: 42 }],
    topThreads: [{ totalTokens: 1 }, { totalTokens: 4 }],
  })
  const result = await summary({ range: "all" })
  expect(result.daily.map((d) => d.turnCount)).toEqual([1, 0, 0])
  expect(result.byWorkspace.map((w) => w.estimatedCostUsd)).toEqual([2.625, 3])
  expect(result.byAgent[0].providerId).toBe("codex")
  expect(result.totals).toMatchObject({
    estimatedCostUsd: 5.625,
    cacheHitRate: 0.25,
  })
  expect(result.topThreads[0].totalTokens).toBe(4)
  expect(result.byModel.map((row) => row.estimatedCostUsd)).toEqual([2.625, 3])
  expect(result.byAgent[0].estimatedCostUsd).toBe(2.625)
  expect(result.daily[0].totalTokens).toBe(42)
  expect(
    result.heatmap.find((day) => day.date === "2026-12-26")?.totalTokens,
  ).toBe(42)
  expect(dispatch).toHaveBeenCalledOnce()
})
it("rejects invalid ranges before dispatch", async () => {
  const { summary, dispatch } = setup()
  await expect(summary({ range: "1d" })).rejects.toThrow()
  expect(dispatch).not.toHaveBeenCalled()
})

it.each([
  [{}, "2026-11-29"],
  [{ range: "7d" }, "2026-12-22"],
  [{ range: "30d" }, "2026-11-29"],
  [{ range: "90d" }, "2026-09-30"],
  [{ range: "all" }, ""],
] as const)(
  "scopes usage_summary %j to the calling workspace",
  async (input, start) => {
    const { tool, invoke, dispatch } = setup()
    expect(tool).toMatchObject({
      name: "usage_summary",
      risk: "read",
      roleScope: "lead",
    })
    const counts = { ...zero, turnCount: 2, inputTokens: 1e6, totalTokens: 1e6 }
    const agent = { ...counts, providerId: "claude-code" }
    const model = { ...counts, modelId: "claude-sonnet-4" }
    dispatch.mockResolvedValueOnce({
      ...empty,
      totals: counts,
      byAgent: [agent],
      byModel: [model],
      costBuckets: [{ ...agent, ...model, workspaceId: "project" }],
      topThreads: [{ title: "private" }],
    })
    expect(await invoke(input, "project")).toEqual({
      turns: 2,
      inputTokens: 1e6,
      outputTokens: 0,
      totalTokens: 1e6,
      estimatedCostUsd: 3,
      byAgent: [{ ...agent, estimatedCostUsd: 3 }],
      byModel: [{ ...model, estimatedCostUsd: 3 }],
    })
    expect(dispatch).toHaveBeenCalledExactlyOnceWith("usage.aggregate", {
      workspaceId: "project",
      ...(start ? { sinceIso: `${start}T00:00:00.000Z` } : {}),
    })
  },
)

it("rejects workspace overrides, missing scope and invalid tool ranges", async () => {
  const { tool, invoke, dispatch } = setup()
  for (const input of [{ workspaceId: "other" }, { range: "1d" }]) {
    expect(() => tool.parseInput?.(input)).toThrow()
    await expect(invoke(input)).rejects.toThrow()
  }
  await expect(invoke({}, "")).rejects.toThrow()
  expect(dispatch).not.toHaveBeenCalled()
})
