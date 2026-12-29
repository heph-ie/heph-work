import type { DecisionGate } from "@heph/protocol"
import {
  AlertCircle,
  ArrowUpRight,
  ChevronDown,
  ChevronRight,
  Shield,
} from "lucide-react"
import { useState } from "react"
import { useApp } from "../app-context.js"
import type { Dictionary } from "../i18n/index.js"
import { formatDurationMs } from "../lib/format.js"
import { formatClockTime } from "../lib/preferences.js"
import { providerText } from "../lib/provider-text.js"
import { asRecord } from "../lib/record.js"
import { secretMask } from "../lib/secret-mask.js"
import { denied } from "../lib/turn-event-format.js"
import {
  classifyToolIcon,
  type ToolGroup,
  type ToolTraceSummary,
} from "../lib/turn-segments.js"
import { toolIcons } from "./ThinkingState.js"

export interface FileContext {
  threadId: string
  workspaceId?: string
  channelId?: string
  worktreePath?: string
}

function relativePath(value: string | undefined, root?: string) {
  if (!value || value.includes(secretMask)) return
  let path = value.replaceAll("\\", "/")
  const base = root?.replaceAll("\\", "/").replace(/\/+$/, "")
  if (base && path.startsWith(`${base}/`)) path = path.slice(base.length + 1)
  if (/^(?:\/|[a-z][\w+.-]*:)/i.test(path) || path.split("/").includes(".."))
    return
  return path.replace(/^\.\//, "")
}

function FileLink({
  tool,
  scope,
  label,
}: {
  tool: ToolTraceSummary
  scope: FileContext
  label?: string
}) {
  const { t, openFiles } = useApp()
  const { workspaceId, worktreePath } = scope
  const filePath = relativePath(tool.path, worktreePath)
  if (!workspaceId || !filePath || tool.deleted)
    return label ? <span className="truncate font-mono">{label}</span> : null
  return (
    <button
      type="button"
      title={tool.path}
      className={`truncate cursor-pointer text-ink-secondary hover:text-ink-primary hover:underline ${label ? "font-mono" : "text-[11.5px]"}`}
      onClick={() => openFiles({ ...scope, workspaceId, filePath })}
    >
      {label ?? t.openFile}
    </button>
  )
}

export function ApprovalChip({ gate }: { gate: DecisionGate }) {
  const { t, preferences } = useApp()
  const outcome = asRecord(gate.resolution).outcome ?? gate.resolution
  const [label, color] =
    gate.status === "cancelled" || outcome === "cancelled"
      ? [t.cancelled, "text-ink-muted"]
      : outcome === "approved" ||
          outcome === "approve_session" ||
          outcome === "allow_once" ||
          outcome === "allow_always"
        ? [t.approved, "text-m-eucalyptus"]
        : denied(gate)
          ? [t.denied, "text-m-rose"]
          : [t.resolved, "text-ink-muted"]
  const time = formatClockTime(
    gate.resolvedAt ?? gate.createdAt,
    preferences.timeFormat,
  )
  return (
    <span
      className={`ml-auto inline-flex shrink-0 items-center gap-1 text-[11px] ${color}`}
      data-testid={`tool-approval-chip-${gate.id}`}
      title={`${providerText(gate.title)} · ${time}`}
    >
      <Shield aria-hidden className="shrink-0" size={12} strokeWidth={1.75} />
      {label}
    </span>
  )
}

interface RowProps {
  tool: ToolTraceSummary
  gates: readonly DecisionGate[]
  live: boolean
  scope: FileContext
}

function ExploreRow({
  tool,
  gates,
  scope,
  live,
  count = 1,
}: RowProps & { count?: number }) {
  const { t } = useApp()
  const icon = tool.icon ?? classifyToolIcon(tool.name)
  const Icon = toolIcons[icon]
  const path = relativePath(tool.path, scope.worktreePath) || tool.path
  const label = tool.query || path || tool.target
  return (
    <div
      className="flex min-w-0 items-center gap-1.5"
      data-testid={`tool-trace-item-${tool.id}`}
    >
      <Icon
        aria-hidden
        size={13}
        className={`shrink-0 text-ink-muted ${live && tool.status !== "completed" ? "motion-safe:animate-pulse" : ""}`}
      />
      <span className="truncate">{tool.name}</span>
      {icon === "file" && path ? (
        <FileLink tool={tool} scope={scope} label={path} />
      ) : (
        label && (
          <span className="truncate font-mono text-ink-muted" title={label}>
            {label}
          </span>
        )
      )}
      {typeof tool.hits === "number" && (
        <span className="shrink-0 text-ink-muted">{t.hitCount(tool.hits)}</span>
      )}
      {count > 1 && (
        <span className="shrink-0 tabular-nums text-ink-muted">×{count}</span>
      )}
      {gates.map((gate) => (
        <ApprovalChip key={gate.id} gate={gate} />
      ))}
    </div>
  )
}

function uniqueTargets(tools: readonly ToolTraceSummary[]) {
  const targets = Map.groupBy(
    tools,
    (tool) => tool.query ?? tool.path ?? tool.target ?? tool.id,
  )
  return [...targets.values()].map((calls) => ({
    tool: calls[calls.length - 1],
    calls,
  }))
}

export function exploreSummary(t: Dictionary, group: ToolGroup) {
  const targets = uniqueTargets(group.tools)
  const label =
    group.kind === "file"
      ? t.readFilesCount(targets.length)
      : group.kind === "web"
        ? t.fetchedCount(targets.length)
        : t.searchedCount(targets.length)
  const hits = targets.every(({ tool }) => typeof tool.hits === "number")
    ? targets.reduce((sum, { tool }) => sum + (tool.hits ?? 0), 0)
    : undefined
  return hits === undefined ? label : `${label} · ${t.hitCount(hits)}`
}

export function ExploreGroup({
  group,
  gatesByTool,
  scope,
  expanded,
}: {
  group: ToolGroup
  gatesByTool: ReadonlyMap<string, readonly DecisionGate[]>
  scope: FileContext
  expanded?: boolean
}) {
  const { t } = useApp()
  if (group.kind === "single") return null
  const Icon = toolIcons[group.kind]
  const rows = uniqueTargets(group.tools).map(({ tool, calls }) => (
    <ExploreRow
      key={tool.id}
      tool={tool}
      count={calls.length}
      gates={calls.flatMap(({ id }) => gatesByTool.get(id) ?? [])}
      scope={scope}
      live={false}
    />
  ))
  if (expanded) return rows
  return (
    <details>
      <summary className="flex cursor-pointer list-none items-center gap-1.5 text-ink-muted hover:text-ink-primary motion-safe:transition-colors">
        <Icon aria-hidden size={13} />
        {exploreSummary(t, group)}
        <ChevronRight aria-hidden size={13} className="in-open:rotate-90" />
      </summary>
      <div className="mt-0.5 flex flex-col gap-0.5 pl-4">{rows}</div>
    </details>
  )
}

function commandStem(command: string) {
  return command
    .trim()
    .split(/[\r\n;&|]/, 1)[0]
    .split(/\s+/, 2)
    .join(" ")
}

export function toolLabel(tool: ToolTraceSummary) {
  if (tool.server && tool.action) return `${tool.server} · ${tool.action}`
  if (tool.command) return commandStem(tool.command)
  return tool.name
}

function ToolDetails({ tool }: { tool: ToolTraceSummary }) {
  const { t } = useApp()
  const failed = tool.status === "failed"
  const shell = tool.command && tool.icon === "terminal"
  if (!failed && tool.icon === "edit") {
    return tool.diff?.lines.length ? (
      <pre className="ml-5 overflow-x-auto font-mono text-[11.5px]">
        {Array.from(tool.diff.lines.entries(), ([lineNumber, line]) => (
          <span
            key={lineNumber}
            className={
              line.startsWith("+") ? "text-m-eucalyptus" : "text-m-rose"
            }
          >
            {lineNumber ? "\n" : ""}
            {line}
          </span>
        ))}
      </pre>
    ) : null
  }
  const input = shell ? tool.command : tool.rawInputPreview
  const output =
    tool.resultDetail ?? (failed ? (tool.reason ?? tool.resultExcerpt) : null)
  return (
    <div className="my-1 flex min-w-0 flex-col gap-1 text-[11.5px]">
      {input && (
        <>
          <span className="text-ink-muted">
            {shell ? t.commandLabel : t.input}
          </span>
          <pre className="max-h-40 overflow-auto whitespace-pre-wrap break-all font-mono">
            {input}
          </pre>
        </>
      )}
      {tool.cwd && (
        <span className="break-all font-mono">
          {t.workingDirectoryLabel} · {tool.cwd}
        </span>
      )}
      {output && (
        <>
          <span className="flex flex-wrap items-center gap-2 text-ink-muted">
            {t.output}
            {shell &&
              tool.outputLines !== undefined &&
              tool.outputChars !== undefined && (
                <span className="rounded-[4px] bg-tray px-1 tabular-nums">
                  {t.outputSize(tool.outputLines, tool.outputChars)}
                </span>
              )}
          </span>
          <pre className="max-h-[200px] overflow-auto whitespace-pre-wrap break-all rounded-[6px] bg-tray p-2 font-mono shadow-[inset_0_0_0_0.5px_var(--border-hairline)]">
            {output}
          </pre>
        </>
      )}
      {(tool.icon === "tool" || failed) && (
        <span className="break-all text-ink-muted">
          {t.callId} · <code>{providerText(tool.id).slice(0, 256)}</code>
        </span>
      )}
    </div>
  )
}

export function ToolRow(props: RowProps) {
  const { t, openDiff } = useApp()
  const [open, setOpen] = useState(false)
  const { tool, live, gates, scope } = props
  const icon = tool.icon ?? classifyToolIcon(tool.name)
  const failed = tool.status === "failed"
  if (!failed && (icon === "file" || icon === "search" || icon === "web"))
    return <ExploreRow {...props} />
  const editing = icon === "edit" && !failed
  const Icon = failed ? AlertCircle : toolIcons[icon]
  const Chevron = open ? ChevronDown : ChevronRight
  const { worktreePath } = scope
  const details =
    failed ||
    (editing
      ? !!tool.diff?.lines.length
      : Boolean(
          tool.rawInputPreview ||
            tool.resultDetail ||
            tool.command ||
            icon === "tool",
        ))
  const label =
    failed && tool.command && tool.target ? tool.target : toolLabel(tool)
  const target = tool.command ? null : tool.target
  const reason =
    tool.reason ??
    tool.resultExcerpt ??
    tool.resultDetail?.split("\n", 1)[0]?.slice(0, 120)
  const duration = formatDurationMs(tool.durationMs)
  const status =
    tool.status === "completed"
      ? t.done
      : tool.status === "pending"
        ? t.pending
        : t.running
  const main = (
    <>
      <Icon
        aria-hidden
        size={13}
        className={`shrink-0 ${failed ? "text-status-fail-fg" : live && tool.status !== "completed" ? "motion-safe:animate-pulse" : "text-ink-muted"}`}
      />
      <span className={failed ? "break-all" : "truncate"}>{label}</span>
      {target && !label.includes(target) && (
        <span
          className={`font-mono text-ink-muted ${failed ? "break-all" : "truncate"}`}
        >
          {target}
        </span>
      )}
      {editing && tool.diff && (
        <span className="shrink-0 font-mono tabular-nums">
          <span className="text-m-eucalyptus">+{tool.diff.added}</span>{" "}
          <span className="text-m-rose">−{tool.diff.removed}</span>
        </span>
      )}
      {tool.exitCode !== undefined && (
        <span className="shrink-0 tabular-nums">
          {t.exitCode(tool.exitCode)}
        </span>
      )}
      {duration && (icon === "terminal" || icon === "mcp") && (
        <span className="shrink-0 tabular-nums text-ink-muted">{duration}</span>
      )}
      {failed ? (
        <span className="break-words text-status-fail-fg">
          {tool.cancelled ? t.cancelled : tool.blocked ? t.blocked : t.failed}
          {reason && ` · ${reason}`}
        </span>
      ) : (
        icon === "tool" && (
          <span className="shrink-0 text-ink-muted">{status}</span>
        )
      )}
      {details && (
        <Chevron aria-hidden size={13} className="shrink-0 text-ink-muted" />
      )}
    </>
  )
  const row = `flex min-w-0 items-center gap-x-1.5 text-left ${failed ? "flex-wrap" : ""}`
  return (
    <div
      className="flex min-w-0 flex-col"
      data-testid={`tool-trace-item-${tool.id}`}
    >
      <div className="flex min-w-0 items-center gap-2">
        {details ? (
          <button
            type="button"
            className={`${row} cursor-pointer hover:text-ink-primary motion-safe:transition-colors`}
            aria-expanded={open}
            onClick={() => setOpen(!open)}
          >
            {main}
          </button>
        ) : (
          <div className={row}>{main}</div>
        )}
        {gates.map((gate) => (
          <ApprovalChip key={gate.id} gate={gate} />
        ))}
        {editing && <FileLink tool={tool} scope={scope} />}
        {editing && worktreePath && (
          <button
            type="button"
            className="ml-auto inline-flex shrink-0 cursor-pointer items-center gap-0.5 text-[11.5px] text-ink-muted hover:text-ink-primary"
            onClick={() => openDiff({ ...scope, worktreePath })}
          >
            {t.openDiff}
            <ArrowUpRight aria-hidden size={12} />
          </button>
        )}
      </div>
      {open && <ToolDetails tool={tool} />}
    </div>
  )
}
