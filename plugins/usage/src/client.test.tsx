// @vitest-environment jsdom
import type { HephClientContext, UiSlotRegistry } from "@heph/plugin-sdk/client"
import { act, fireEvent, screen, within } from "@testing-library/react"
import * as react from "react"
import * as reactDOMClient from "react-dom/client"
import { afterEach, expect, it, vi } from "vitest"
import register from "./client.js"
import type { UsageSummary } from "./host.js"
import { buildHeatmapDays } from "./pricing.js"

const usage = {
  inputTokens: 1000000,
  outputTokens: 240000,
  cacheReadTokens: 250000,
  cacheWriteTokens: 0,
  totalTokens: 1240000,
  turnCount: 12,
}
const priced = { ...usage, estimatedCostUsd: 3.25 }
const daily = [{ ...usage, date: "2026-12-27" }]
const project = { workspaceId: "p", workspaceName: "Bench" }
const summary: UsageSummary = {
  totals: { ...priced, cacheHitRate: 0.2, durationMs: 30000 },
  daily,
  heatmap: buildHeatmapDays(daily, 12, new Date("2026-12-27")),
  byWorkspace: [{ ...priced, ...project }],
  byAgent: [{ ...priced, providerId: "antigravity" }],
  byModel: [
    { ...priced, modelId: "gpt-5.4" },
    { ...priced, modelId: "unknown" },
  ],
  topThreads: [
    {
      ...usage,
      ...project,
      title: "Optimize queries",
      channelId: "c",
      threadId: "t",
      lastActivityAt: "2026-12-27",
    },
  ],
}
const disposers: Array<ReturnType<UiSlotRegistry["mainView"]["mount"]>> = []
afterEach(async () => {
  await act(async () => {
    for (const dispose of disposers.splice(0)) dispose?.()
  })
  document.body.replaceChildren()
})

async function mount(locale = "en", call = vi.fn().mockResolvedValue(summary)) {
  const slots = {} as UiSlotRegistry
  const snapshot = { locale, workspaces: [{ id: "p", name: "Bench" }] }
  register({
    ui: {
      register: (kind: string, spec: unknown) =>
        Object.assign(slots, { [kind]: spec }),
    },
    runtime: { react, reactDOMClient },
    workbench: { getSnapshot: () => snapshot, subscribe: () => () => {} },
    rpc: { call },
  } as unknown as HephClientContext)
  const button = document.body.appendChild(document.createElement("button"))
  const select = vi.fn()
  button.addEventListener("click", select)
  await act(async () => {
    disposers.push(
      slots.sidebarItem.iconMount?.(
        button.appendChild(document.createElement("span")),
      ),
    )
    disposers.push(
      slots.mainView.mount(
        document.body.appendChild(document.createElement("div")),
      ),
    )
  })
  return { slots, call, select }
}

it("opens the registered dashboard, renders metrics, charts and navigable breakdowns", async () => {
  const { slots, select } = await mount()
  expect(slots.sidebarItem.mainViewId).toBe("heph.usage.dashboard")
  expect(slots.mainView.id).toBe(slots.sidebarItem.mainViewId)
  expect(slots.command.id).toBe("heph.usage.open")
  expect(slots.command.label).toBe("Usage & Activity")
  slots.command.run()
  expect(select).toHaveBeenCalledOnce()
  for (const value of [
    "1.24M",
    "20.0%",
    "API list estimate",
    "Avg. duration 2.5s",
  ])
    screen.getByText(value, { selector: "dd" })
  expect(screen.getAllByText("$3.25")).toHaveLength(2)
  const chart = screen.getByRole("img", { name: "Daily token trend" })
  expect(chart.querySelectorAll("rect").length).toBeGreaterThanOrEqual(2)
  const bar = chart.querySelector("rect") as Element
  fireEvent.pointerOver(bar)
  const detail = within(screen.getByRole("tooltip"))
  for (const exact of ["1,000,000", "240,000", "250,000", "12"])
    detail.getByText(exact)
  fireEvent.pointerOut(bar)
  const grid = screen.getByRole("img", { name: "12-week activity" })
  expect(grid.querySelectorAll("rect[data-level]")).toHaveLength(84)
  fireEvent.pointerOver(grid.querySelector('rect[data-level="4"]') as Element)
  within(screen.getByRole("tooltip")).getByText("2026-12-27 UTC")
  fireEvent.click(screen.getByRole("tab", { name: "By Agent" }))
  screen.getByRole("rowheader", { name: "Antigravity" })
  const table = within(screen.getByRole("table"))
  table.getByText("250,000")
  table.getByText("$3.25")
  fireEvent.click(screen.getByRole("tab", { name: "By Model" }))
  table.getByText("gpt-5.4")
  table.getByText("Unknown")
  fireEvent.click(screen.getByRole("tab", { name: "By Project" }))
  table.getByText("Bench")
  expect(screen.queryByRole("tab", { name: "Top Threads" })).toBeNull()
})

it("reloads the selected range and project and retries a failure", async () => {
  const { call } = await mount()
  for (const range of ["7D", "90D", "All"]) {
    fireEvent.click(screen.getByRole("tab", { name: range }))
    await screen.findByText("Total Tokens")
    expect(call).toHaveBeenLastCalledWith("usage.summary", {
      range: range.toLowerCase(),
    })
  }
  call.mockRejectedValueOnce(new Error("offline"))
  fireEvent.click(screen.getByRole("combobox"))
  fireEvent.click(await screen.findByRole("option", { name: "Bench" }))
  await screen.findByRole("alert")
  fireEvent.click(screen.getByRole("button", { name: "Refresh" }))
  await screen.findByText("Total Tokens")
  expect(call).toHaveBeenLastCalledWith("usage.summary", {
    range: "all",
    workspaceId: "p",
  })
})

it("renders empty Chinese data without fabricating activity", async () => {
  const { slots } = await mount(
    "zh-CN",
    vi.fn().mockResolvedValue({
      totals: {
        totalTokens: 0,
        inputTokens: 0,
        outputTokens: 0,
        cacheReadTokens: 0,
        cacheWriteTokens: 0,
        turnCount: 0,
        durationMs: 0,
        estimatedCostUsd: 0,
        cacheHitRate: 0,
      },
      daily: [],
      heatmap: buildHeatmapDays([]),
      byAgent: [],
      byModel: [],
      byWorkspace: [],
      topThreads: [],
    }),
  )
  expect(slots.command.label).toBe("用量与活跃度")
  for (const value of [
    "暂无对话轮次",
    "按 API 牌价折算",
    "缓存命中率",
    "0.0%",
    "所选时段暂无数据",
  ])
    screen.getByText(value)
})

it("localizes the breakdown tabs and missing model", async () => {
  await mount("zh-CN")
  for (const name of ["按项目", "按智能体", "按模型"])
    fireEvent.click(screen.getByRole("tab", { name }))
  screen.getByText("未知模型")
})

it("retains metrics on refresh and drops them when the range changes", async () => {
  const { call } = await mount()
  const slow = Promise.withResolvers<UsageSummary>()
  const next = Promise.withResolvers<UsageSummary>()
  call.mockReturnValueOnce(slow.promise).mockReturnValueOnce(next.promise)
  fireEvent.click(screen.getByRole("button", { name: "Refresh" }))
  screen.getByText("Refreshing usage…")
  screen.getByText("Total Tokens")
  fireEvent.click(screen.getByRole("tab", { name: "7D" }))
  screen.getByText("Loading usage…")
  expect(screen.queryByText("Total Tokens")).toBeNull()
  await act(async () => next.resolve(summary))
  await act(async () => slow.reject(new Error("obsolete")))
  screen.getByText("Total Tokens")
  expect(screen.queryByRole("alert")).toBeNull()
})

it("exposes chart summaries and per-day values through native keyboard sliders", async () => {
  await mount(
    "en",
    vi.fn().mockResolvedValue({
      ...summary,
      daily: [{ ...usage, date: "2026-12-26" }, ...daily],
    }),
  )
  for (const [name, total, last] of [
    ["Daily token trend", "2,480,000", "1"],
    ["12-week activity", "1,240,000", "83"],
  ]) {
    const chart = screen.getByRole("img", { name })
    expect(chart.getAttribute("aria-description")).toContain(total)
    const slider = screen.getByRole("slider", { name })
    fireEvent.focus(slider)
    expect(slider.getAttribute("aria-valuetext")).toContain("UTC")
    fireEvent.change(slider, { target: { value: last } })
    const value = slider.getAttribute("aria-valuetext")
    expect(value).toContain("2026-12-27 UTC, Tokens 1,240,000, Turns 12")
    if (last === "1") expect(value).toContain("Input 1,000,000")
    within(screen.getByRole("tooltip")).getByText("2026-12-27 UTC")
    fireEvent.blur(slider)
    expect(screen.queryByRole("tooltip")).toBeNull()
  }
})
