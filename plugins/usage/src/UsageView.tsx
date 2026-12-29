import type { HephClientContext } from "@heph/plugin-sdk/client"
import { Button, SegmentedControl, Select, StatusBadge } from "@heph/ui"
import { ArrowUpRight, CalendarDays, RefreshCw } from "lucide-react"
import { useEffect, useState, useSyncExternalStore } from "react"
import { DailyChart, Heatmap } from "./charts.js"
import type { UsageSummary } from "./host.js"

const tokens = new Intl.NumberFormat("en-US", {
  notation: "compact",
  maximumSignificantDigits: 3,
})
const dollars = new Intl.NumberFormat("en-US", {
  style: "currency",
  currency: "USD",
})
const count = (n: number) => n.toLocaleString("en-US")
type Range = "7d" | "30d" | "90d" | "all"
type Group = "byWorkspace" | "byAgent" | "topThreads"

function Metrics({
  totals: t,
  zh,
}: {
  totals: UsageSummary["totals"]
  zh: boolean
}) {
  const average = t.turnCount
    ? `${(t.durationMs / t.turnCount / 1000).toFixed(1)}s`
    : "—"
  const metrics = [
    [
      zh ? "Token 总量" : "Total Tokens",
      tokens.format(t.totalTokens),
      `${zh ? "输入" : "In"} ${tokens.format(t.inputTokens)} / ${zh ? "输出" : "Out"} ${tokens.format(t.outputTokens)}`,
    ],
    [
      zh ? "缓存命中率" : "Cache Hit Rate",
      `${(t.cacheHitRate * 100).toFixed(1)}%`,
      `${zh ? "缓存读取" : "Cache read"} ${tokens.format(t.cacheReadTokens)}`,
    ],
    [
      zh ? "API 估算价值" : "Est. API Value",
      dollars.format(t.estimatedCostUsd),
      zh ? "按 API 牌价折算" : "API list estimate",
    ],
    [
      zh ? "对话轮次" : "Turns",
      count(t.turnCount),
      `${zh ? "平均耗时" : "Avg. duration"} ${average}`,
    ],
  ]
  return (
    <dl className="usage-metrics">
      {metrics.map(([title, value, hint]) => (
        <div className="usage-card" key={title}>
          <dt>{title}</dt>
          <dd>{value}</dd>
          <dd>{hint}</dd>
        </div>
      ))}
    </dl>
  )
}

function Breakdown({
  ctx,
  summary,
  zh,
}: {
  ctx: HephClientContext
  summary: UsageSummary
  zh: boolean
}) {
  const [group, setGroup] = useState<Group>("byWorkspace")
  const rows = summary[group]
  const threads = group === "topThreads"
  const first = rows[0]?.totalTokens || 1
  return (
    <section className="usage-card usage-table">
      <SegmentedControl<Group>
        ariaLabel={zh ? "用量明细" : "Usage breakdown"}
        variant="minimal"
        options={[
          { value: "byWorkspace", label: zh ? "按项目" : "By Project" },
          { value: "byAgent", label: zh ? "按智能体" : "By Agent" },
          { value: "topThreads", label: zh ? "热门话题" : "Top Threads" },
        ]}
        value={group}
        onChange={setGroup}
      />
      <div className="usage-table-scroll">
        <table>
          <thead>
            <tr>
              <th>
                {threads
                  ? zh
                    ? "话题"
                    : "Thread"
                  : group === "byAgent"
                    ? zh
                      ? "智能体 / 模型"
                      : "Agent / Model"
                    : zh
                      ? "项目"
                      : "Project"}
              </th>
              <th>{zh ? "轮次" : "Turns"}</th>
              <th>{zh ? "输入" : "Input"}</th>
              <th>{zh ? "输出" : "Output"}</th>
              <th>Tokens</th>
              {!threads && <th>{zh ? "估算价值" : "Est. value"}</th>}
            </tr>
          </thead>
          <tbody>
            {rows.map((row) => {
              const thread = "threadId" in row
              const agent = "agentProfileId" in row
              const title = thread
                ? row.title || row.threadId
                : agent
                  ? row.agentName
                  : row.workspaceName
              const key = thread
                ? row.threadId
                : agent
                  ? JSON.stringify([row.agentProfileId, row.modelId])
                  : row.workspaceId
              return (
                <tr key={key}>
                  <th scope="row">
                    {thread ? (
                      <button
                        type="button"
                        onClick={() =>
                          ctx.nav.openThread(row.channelId, row.threadId)
                        }
                      >
                        <span title={title}>{title}</span>
                        <ArrowUpRight aria-hidden size={13} />
                      </button>
                    ) : (
                      <span title={title}>{title}</span>
                    )}
                    {thread && <small>{row.workspaceName}</small>}
                    {agent && <small>{row.modelId || row.providerId}</small>}
                  </th>
                  <td>{count(row.turnCount)}</td>
                  <td>{count(row.inputTokens)}</td>
                  <td>{count(row.outputTokens)}</td>
                  <td>
                    <strong>{count(row.totalTokens)}</strong>
                    <div
                      className="usage-meter"
                      style={{ width: `${(100 * row.totalTokens) / first}%` }}
                    />
                  </td>
                  {!thread && <td>{dollars.format(row.estimatedCostUsd)}</td>}
                </tr>
              )
            })}
          </tbody>
        </table>
      </div>
      {!rows.length && (
        <p>{zh ? "所选时段暂无数据" : "No data for this period"}</p>
      )}
    </section>
  )
}

export function UsageView({ ctx }: { ctx: HephClientContext }) {
  const { locale, workspaces } = useSyncExternalStore(
    ctx.workbench.subscribe,
    ctx.workbench.getSnapshot,
  )
  const zh = locale === "zh-CN"
  const [query, setQuery] = useState<{ range: Range }>({ range: "30d" })
  const [project, setProject] = useState("")
  const workspaceId = workspaces.find((item) => item.id === project)?.id
  const [summary, setSummary] = useState<UsageSummary>()
  const [failed, setFailed] = useState(false)
  const loading = !summary && !failed
  useEffect(() => {
    let current = true
    setFailed(false)
    setSummary(undefined)
    ctx.rpc.call<UsageSummary>("usage.summary", { ...query, workspaceId }).then(
      (result) => {
        if (current) setSummary(result)
      },
      () => {
        if (current) setFailed(true)
      },
    )
    return () => {
      current = false
    }
  }, [ctx, query, workspaceId])
  const refreshLabel = zh ? "刷新" : "Refresh"
  return (
    <div className="heph-usage" aria-busy={loading}>
      <div className="usage-layout">
        <div className="usage-controls">
          <SegmentedControl<Range>
            ariaLabel={zh ? "时间范围" : "Date range"}
            value={query.range}
            onChange={(range) => setQuery({ range })}
            options={[
              { value: "7d", label: "7D" },
              { value: "30d", label: "30D" },
              { value: "90d", label: "90D" },
              { value: "all", label: zh ? "全部" : "All" },
            ]}
          />
          <span className="usage-zone">
            <CalendarDays size={13} aria-hidden /> UTC
          </span>
          <Select
            size="sm"
            ariaLabel={zh ? "项目" : "Project"}
            value={workspaceId ?? ""}
            onChange={setProject}
            options={[
              { value: "", label: zh ? "全部项目" : "All projects" },
              ...workspaces.map((w) => ({ value: w.id, label: w.name })),
            ]}
            className="usage-filter"
          />
          <Button
            size="icon-sm"
            variant="ghost"
            aria-label={refreshLabel}
            title={refreshLabel}
            disabled={loading}
            onClick={() => setQuery({ ...query })}
          >
            <RefreshCw aria-hidden size={14} />
          </Button>
        </div>
        {failed && (
          <div role="alert">
            <StatusBadge
              kind="failed"
              label={
                zh
                  ? "加载失败，请刷新重试"
                  : "Unable to load usage. Refresh to retry."
              }
            />
          </div>
        )}
        {loading && (
          <div role="status">
            <StatusBadge
              kind="running"
              label={zh ? "加载中…" : "Loading usage…"}
            />
          </div>
        )}
        {summary && (
          <>
            <Metrics totals={summary.totals} zh={zh} />
            <div className="usage-charts">
              <section className="usage-card">
                <h2>{zh ? "每日 Token 趋势" : "Daily Token Trend"}</h2>
                <DailyChart data={summary.daily} zh={zh} />
              </section>
              <section className="usage-card">
                <h2>{zh ? "12 周活跃度" : "12-Week Activity"}</h2>
                <Heatmap data={summary.heatmap} zh={zh} />
              </section>
            </div>
            <Breakdown ctx={ctx} summary={summary} zh={zh} />
            <p>
              {zh
                ? "按 API 牌价估算等值费用，实际订阅账单可能不同。"
                : "API-equivalent estimates use list prices. Subscription charges may differ."}
            </p>
          </>
        )}
      </div>
    </div>
  )
}
