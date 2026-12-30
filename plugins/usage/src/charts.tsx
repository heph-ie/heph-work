import { useLayoutEffect, useRef, useState } from "react"
import type { UsageSummary } from "./host.js"
import "./charts.css"

type Day = UsageSummary["daily"][number] | UsageSummary["heatmap"][number]

function details(day: Day, zh: boolean) {
  const rows: [string, number][] = [
    [zh ? "Token 总数" : "Tokens", day.totalTokens],
    [zh ? "轮次" : "Turns", day.turnCount],
  ]
  if ("inputTokens" in day) {
    rows.push(
      [zh ? "输入" : "Input", day.inputTokens],
      [zh ? "输出" : "Output", day.outputTokens],
      [zh ? "缓存读取" : "Cache read", day.cacheReadTokens],
      [zh ? "缓存写入" : "Cache write", day.cacheWriteTokens],
    )
  }
  return rows
}

function useDaySlider(data: Day[], label: string, zh: boolean) {
  const [position, setPosition] = useState(0)
  const [focused, setFocused] = useState(false)
  const index = Math.min(position, data.length - 1)
  const day = data[index]
  const total = data
    .reduce((sum, row) => sum + row.totalTokens, 0)
    .toLocaleString("en-US")
  const summary =
    day &&
    `${data[0].date} – ${data[data.length - 1].date} UTC, ${total} ${zh ? "个 Token" : "tokens"}`
  const slider = day && (
    <input
      className="usage-day-slider"
      type="range"
      min={0}
      max={data.length - 1}
      value={index}
      aria-label={label}
      aria-description={summary}
      aria-valuetext={[
        `${day.date} UTC`,
        ...details(day, zh).map(
          ([name, value]) => `${name} ${value.toLocaleString("en-US")}`,
        ),
      ].join(", ")}
      onFocus={() => setFocused(true)}
      onBlur={() => setFocused(false)}
      onChange={(event) => setPosition(event.currentTarget.valueAsNumber)}
    />
  )
  return { slider, summary, selected: focused ? index : -1 }
}

function Detail({ day, left, zh }: { day: Day; left: boolean; zh: boolean }) {
  const rows = details(day, zh)
  return (
    <div
      role="tooltip"
      className="usage-detail"
      style={left ? { left: 0 } : { right: 0 }}
    >
      <strong>{day.date} UTC</strong>
      {rows.map(([label, value]) => (
        <div key={label}>
          {label}
          <span>{value.toLocaleString("en-US")}</span>
        </div>
      ))}
    </div>
  )
}

const compact = new Intl.NumberFormat("en", {
  notation: "compact",
  maximumSignificantDigits: 3,
})
const plotHeight = 126

export function DailyChart({
  data,
  zh,
}: {
  data: UsageSummary["daily"]
  zh: boolean
}) {
  const [hover, setHover] = useState<{ index: number; left: boolean } | null>(
    null,
  )
  const label = zh ? "每日 Token 趋势" : "Daily token trend"
  const { slider, summary, selected } = useDaySlider(data, label, zh)
  const selectedBar = useRef<SVGRectElement>(null)
  useLayoutEffect(() => {
    if (selected < 0) return
    selectedBar.current?.scrollIntoView?.({
      inline: "nearest",
      block: "nearest",
    })
    setHover(null)
  }, [selected])
  if (!data.some((day) => day.turnCount)) {
    return (
      <div className="usage-no-turns">
        {zh ? "暂无对话轮次" : "No turns yet"}
      </div>
    )
  }
  const peak = data.reduce(
    (max, day) => Math.max(max, day.inputTokens + day.outputTokens),
    0,
  )
  const scale = plotHeight / Math.max(peak, 1)
  const step = 100 / data.length
  const width = step * (data.length <= 7 ? 0.56 : 0.8)
  const active = hover?.index ?? selected
  const current = data[active]
  const stride = Math.ceil(data.length / 4)
  return (
    <div className="usage-chart">
      {slider}
      <div className="usage-legend">
        <i className="usage-in" />
        {zh ? "输入" : "Input"}
        <i className="usage-out" />
        {zh ? "输出" : "Output"}
      </div>
      <div className="usage-chart-scroll" onScroll={() => setHover(null)}>
        <svg
          role="img"
          aria-label={label}
          aria-description={summary}
          height={plotHeight + 20}
          width="100%"
          style={{ minWidth: Math.max(210, data.length * 2) }}
        >
          <title>{label}</title>
          {[0, 0.5, 1].map((fraction) => (
            <g
              key={fraction}
              transform={`translate(0 ${plotHeight * (1 - fraction)})`}
            >
              <line
                x2="100%"
                stroke="var(--border-hairline)"
                strokeWidth="0.5"
                strokeDasharray={fraction ? "3 3" : undefined}
              />
              {(!fraction || peak > 0) && (
                <text x="-6" y="3" textAnchor="end">
                  {compact.format(peak * fraction)}
                </text>
              )}
            </g>
          ))}
          {data.map((day, i) => {
            const x = `${(i + 0.5) * step - width / 2}%`
            const input = day.inputTokens * scale
            const output = day.outputTokens * scale
            const last = i === data.length - 1
            const tick =
              i === 0 ||
              last ||
              (i % stride === 0 && data.length - i - 1 >= stride * 0.65)
            return (
              <g
                key={day.date}
                onPointerEnter={(event) => {
                  const scroller =
                    event.currentTarget.ownerSVGElement?.parentElement
                  if (!scroller) return
                  const bounds = scroller.getBoundingClientRect()
                  setHover({
                    index: i,
                    left: event.clientX > bounds.left + bounds.width / 2,
                  })
                }}
                onPointerLeave={() => setHover(null)}
              >
                <rect
                  className="usage-in"
                  x={x}
                  y={plotHeight - input}
                  height={input}
                  width={`${width}%`}
                />
                <rect
                  className="usage-out"
                  x={x}
                  y={plotHeight - input - output}
                  height={output}
                  width={`${width}%`}
                />
                <rect
                  ref={selected === i ? selectedBar : undefined}
                  x={`${i * step}%`}
                  width={`${step}%`}
                  height={plotHeight}
                  fill={active === i ? "var(--bg-active)" : "transparent"}
                />
                {tick && (
                  <text
                    x={i === 0 ? "0%" : last ? "100%" : `${(i + 0.5) * step}%`}
                    y={plotHeight + 16}
                    textAnchor={i === 0 ? "start" : last ? "end" : "middle"}
                  >
                    {day.date.slice(5)}
                  </text>
                )}
              </g>
            )
          })}
        </svg>
      </div>
      {current && (
        <Detail
          day={current}
          left={hover?.left ?? active >= data.length / 2}
          zh={zh}
        />
      )}
    </div>
  )
}

export function Heatmap({
  data,
  zh,
}: {
  data: UsageSummary["heatmap"]
  zh: boolean
}) {
  const [hover, setHover] = useState(-1)
  const label = zh ? "12 周活跃度" : "12-week activity"
  const weekdays = zh
    ? ["周一", "周三", "周五", "周日"]
    : ["Mon", "Wed", "Fri", "Sun"]
  const { slider, summary, selected } = useDaySlider(data, label, zh)
  const active = hover < 0 ? selected : hover
  const current = data[active]
  return (
    <div className="usage-chart">
      {slider}
      <div className="usage-legend">
        {zh ? "少" : "Less"}
        {[0, 1, 2, 3, 4].map((level) => (
          <i key={level} data-level={level} />
        ))}
        {zh ? "多" : "More"}
      </div>
      <div className="usage-calendar">
        <svg
          role="img"
          aria-label={label}
          aria-description={summary}
          width="100%"
          height={plotHeight + 20}
        >
          <title>{label}</title>
          {weekdays.map((name, i) => (
            <text key={name} x="-8" y={i * 36 + 11} textAnchor="end">
              {name}
            </text>
          ))}
          {data.map((day, i) => {
            const x = `${(Math.floor(i / 7) * 100) / 12}%`
            return (
              <g key={day.date}>
                <rect
                  data-level={day.level}
                  data-selected={active === i || undefined}
                  x={x}
                  y={(i % 7) * 18}
                  height={15}
                  style={{ width: "calc(100% / 12 - 3px)" }}
                  rx={3}
                  onPointerEnter={() => setHover(i)}
                  onPointerLeave={() => setHover(-1)}
                />
                {i % 21 === 0 && (
                  <text x={x} y={plotHeight + 16}>
                    {day.date.slice(5)}
                  </text>
                )}
              </g>
            )
          })}
        </svg>
      </div>
      {current && <Detail day={current} left={active >= 42} zh={zh} />}
    </div>
  )
}
