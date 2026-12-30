import type { HephClientContext } from "@heph/plugin-sdk/client"
import { isProjectWorkspace } from "@heph/protocol"
import {
  Button,
  createTranslator,
  SegmentedControl,
  Select,
  StatusBadge,
  useAsyncResource,
} from "@heph/ui"
import { CalendarDays, RefreshCw } from "lucide-react"
import { useState, useSyncExternalStore } from "react"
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
type Group = "byWorkspace" | "byAgent" | "byModel"

function Metrics({
  totals: t,
  translate,
}: {
  totals: UsageSummary["totals"]
  translate: ReturnType<typeof createTranslator>
}) {
  const average = t.turnCount
    ? `${(t.durationMs / t.turnCount / 1000).toFixed(1)}s`
    : "—"
  const metrics = [
    [
      translate("Total Tokens", "Token 总量"),
      tokens.format(t.totalTokens),
      `${translate("In", "输入")} ${tokens.format(t.inputTokens)} / ${translate("Out", "输出")} ${tokens.format(t.outputTokens)}`,
    ],
    [
      translate("Cache Hit Rate", "缓存命中率"),
      `${(t.cacheHitRate * 100).toFixed(1)}%`,
      `${translate("Cache read", "缓存读取")} ${tokens.format(t.cacheReadTokens)}`,
    ],
    [
      translate("Est. API Value", "API 估算价值"),
      dollars.format(t.estimatedCostUsd),
      translate("API list estimate", "按 API 牌价折算"),
    ],
    [
      translate("Turns", "对话轮次"),
      count(t.turnCount),
      `${translate("Avg. duration", "平均耗时")} ${average}`,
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

const providers = new Map([
  ["claude-code", "Claude Code"],
  ["codex", "Codex"],
  ["opencode", "OpenCode"],
  ["antigravity", "Antigravity"],
  ["pi", "Pi"],
])

function Breakdown({
  summary,
  translate,
}: {
  summary: UsageSummary
  translate: ReturnType<typeof createTranslator>
}) {
  const [group, setGroup] = useState<Group>("byWorkspace")
  const rows = summary[group]
  const first = rows[0]?.totalTokens || 1
  return (
    <section className="usage-card usage-table">
      <SegmentedControl<Group>
        ariaLabel={translate("Usage breakdown", "用量明细")}
        variant="minimal"
        options={[
          { value: "byWorkspace", label: translate("By Project", "按项目") },
          { value: "byAgent", label: translate("By Agent", "按智能体") },
          { value: "byModel", label: translate("By Model", "按模型") },
        ]}
        value={group}
        onChange={setGroup}
      />
      <div className="usage-table-scroll">
        <table>
          <thead>
            <tr>
              <th>{translate("Name", "名称")}</th>
              <th>{translate("Turns", "轮次")}</th>
              <th>{translate("Input", "输入")}</th>
              <th>{translate("Output", "输出")}</th>
              <th>{translate("Cache", "缓存")}</th>
              <th>Tokens</th>
              <th>{translate("Est. value", "估算价值")}</th>
            </tr>
          </thead>
          <tbody>
            {rows.map((row) => {
              const model = "modelId" in row
              const [key, title] = model
                ? [
                    row.modelId,
                    row.modelId === "unknown"
                      ? translate("Unknown", "未知模型")
                      : row.modelId,
                  ]
                : "providerId" in row
                  ? [
                      row.providerId,
                      providers.get(row.providerId) ?? row.providerId,
                    ]
                  : [row.workspaceId, row.workspaceName]
              return (
                <tr key={key}>
                  <th scope="row">
                    <span
                      className={model ? "usage-model" : undefined}
                      title={title}
                    >
                      {title}
                    </span>
                  </th>
                  <td>{count(row.turnCount)}</td>
                  <td>{count(row.inputTokens)}</td>
                  <td>{count(row.outputTokens)}</td>
                  <td>{count(row.cacheReadTokens + row.cacheWriteTokens)}</td>
                  <td>
                    <strong>{count(row.totalTokens)}</strong>
                    <div
                      className="usage-meter"
                      style={{ width: `${(100 * row.totalTokens) / first}%` }}
                    />
                  </td>
                  <td>{dollars.format(row.estimatedCostUsd)}</td>
                </tr>
              )
            })}
          </tbody>
        </table>
      </div>
      {!rows.length && (
        <p>{translate("No data for this period", "所选时段暂无数据")}</p>
      )}
    </section>
  )
}

export function UsageView({ ctx }: { ctx: HephClientContext }) {
  const { locale, workspaces } = useSyncExternalStore(
    ctx.workbench.subscribe,
    ctx.workbench.getSnapshot,
  )
  const translate = createTranslator(locale)
  const zh = locale === "zh-CN"
  const [range, setRange] = useState<Range>("30d")
  const [project, setProject] = useState("")
  const workspaceId = workspaces.find((item) => item.id === project)?.id
  const {
    data: summary,
    status,
    refresh,
  } = useAsyncResource(
    () => ctx.rpc.call<UsageSummary>("usage.summary", { range, workspaceId }),
    { key: JSON.stringify([range, workspaceId]) },
  )
  const loading = status === "idle" || status === "loading"
  const busy = loading || status === "refreshing"
  const refreshLabel = translate("Refresh", "刷新")
  return (
    <div className="heph-usage" aria-busy={busy}>
      <div className="usage-layout">
        <div className="usage-controls">
          <SegmentedControl<Range>
            ariaLabel={translate("Date range", "时间范围")}
            value={range}
            onChange={setRange}
            options={[
              { value: "7d", label: "7D" },
              { value: "30d", label: "30D" },
              { value: "90d", label: "90D" },
              { value: "all", label: translate("All", "全部") },
            ]}
          />
          <span className="usage-zone">
            <CalendarDays size={13} aria-hidden /> UTC
          </span>
          <Select
            size="sm"
            ariaLabel={translate("Project", "项目")}
            value={workspaceId ?? ""}
            onChange={setProject}
            options={[
              { value: "", label: translate("All projects", "全部项目") },
              ...workspaces
                .filter(isProjectWorkspace)
                .map((w) => ({ value: w.id, label: w.name })),
            ]}
            className="usage-filter"
          />
          <Button
            size="icon-sm"
            variant="ghost"
            aria-label={refreshLabel}
            title={refreshLabel}
            disabled={busy}
            onClick={refresh}
          >
            <RefreshCw aria-hidden size={14} />
          </Button>
        </div>
        {status === "failed" && (
          <div role="alert">
            <StatusBadge
              kind="failed"
              label={translate(
                "Unable to load usage. Refresh to retry.",
                "加载失败，请刷新重试",
              )}
            />
          </div>
        )}
        {busy && (
          <div role="status">
            <StatusBadge
              kind="running"
              label={
                loading
                  ? translate("Loading usage…", "加载中…")
                  : translate("Refreshing usage…", "刷新中…")
              }
            />
          </div>
        )}
        {summary && (
          <>
            <Metrics totals={summary.totals} translate={translate} />
            <div className="usage-charts">
              <section className="usage-card">
                <h2>{translate("Daily Token Trend", "每日 Token 趋势")}</h2>
                <DailyChart data={summary.daily} zh={zh} />
              </section>
              <section className="usage-card">
                <h2>{translate("12-Week Activity", "12 周活跃度")}</h2>
                <Heatmap data={summary.heatmap} zh={zh} />
              </section>
            </div>
            <Breakdown summary={summary} translate={translate} />
            <p>
              {translate(
                "API-equivalent estimates use list prices. Subscription charges may differ.",
                "按 API 牌价估算等值费用，实际订阅账单可能不同。",
              )}
            </p>
          </>
        )}
      </div>
    </div>
  )
}
