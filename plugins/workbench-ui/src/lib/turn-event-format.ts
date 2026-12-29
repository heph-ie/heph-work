import type { DecisionGate, TurnEvent } from "@heph/protocol"
import { providerSubagentOf } from "./provider-subagents.js"
import { providerText } from "./provider-text.js"
import { editDiff, type ToolDiff, unifiedEdit } from "./tool-diff.js"

export type ToolEntryStatus = "pending" | "in_progress" | "completed" | "failed"

export interface SummarizedToolCall {
  id: string
  name: string
  target: string | null
  status: ToolEntryStatus
  resultExcerpt: string | null
  rawInputPreview: string | null
  resultDetail: string | null
}

export type ToolIconKind =
  "file" | "edit" | "terminal" | "search" | "web" | "mcp" | "tool"

export interface ToolTraceSummary extends SummarizedToolCall {
  icon?: ToolIconKind
  path?: string
  query?: string
  hits?: number
  deleted?: boolean
  diff?: ToolDiff
  command?: string
  cwd?: string
  exitCode?: number
  outputLines?: number
  outputChars?: number
  server?: string
  action?: string
  durationMs?: number
  reason?: string
  blocked?: boolean
  cancelled?: boolean
}

export function classifyToolIcon(toolName: string): ToolIconKind {
  const name = toolName
    .trim()
    .replace(/([a-z])([A-Z])/g, "$1 $2")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, " ")
  if (/^(mcp|call mcp tool|heph collab)\b/.test(name)) return "mcp"
  if (/^(web|fetch|browser|browse|url|http|open url)\b/.test(name)) return "web"
  if (
    /^(bash|shell|terminal|exec|execute|run|command|cmd|power ?shell|zsh|sh|write stdin)\b/.test(
      name,
    )
  )
    return "terminal"
  if (
    /^(edit|file edit|file write|write|multi ?edit|patch|apply patch|replace|create|delete|remove|move|rename|update|notebook edit)\b/.test(
      name,
    )
  )
    return "edit"
  if (
    /^(grep|glob|search|find|rg|ripgrep|list|ls|explore|file search|code ?base search)\b/.test(
      name,
    )
  )
    return "search"
  if (/^(file|read|cat|view|open|show)\b/.test(name)) return "file"
  return "tool"
}

type Payload = Record<string, unknown>

export function record(value: unknown): Payload {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as Payload)
    : {}
}

function text(...values: unknown[]) {
  for (const value of values)
    if (typeof value === "string" && value.trim()) return value
}

function number(...values: unknown[]) {
  return values.find(
    (v): v is number => typeof v === "number" && Number.isSafeInteger(v),
  )
}

function bounded(value: string, limit: number) {
  return value.length > limit ? `${value.slice(0, limit - 1)}…` : value
}

function firstLine(value?: string) {
  return value?.trim() ? bounded(value.trim().split(/\r?\n/, 1)[0], 120) : null
}

function formatValue(value: unknown) {
  if (typeof value === "string") return text(value)
  if (value == null) return
  try {
    // MCP often stores JSON as a string inside a structured response.
    // Mask that content before its quotes are escaped by JSON.stringify.
    return JSON.stringify(
      value,
      (_, item) => (typeof item === "string" ? providerText(item) : item),
      2,
    )
  } catch {
    return
  }
}

function outputPreview(output: string) {
  const lines = output.split(/\r?\n/, 101)
  return bounded(
    lines.length > 100 ? `${lines.slice(0, 100).join("\n")}…` : output,
    4000,
  )
}

export function shortenPath(raw: string): string {
  const trimmed = raw.trim()
  const segments = trimmed.split(/[/\\]+/).filter(Boolean)
  return segments.length > 2 ? segments.slice(-2).join("/") : trimmed
}

export function approvalToolId(gate: DecisionGate) {
  const payload = record(gate.payload)
  const request = record(payload.request)
  const tool = record(
    record(request.raw).toolCall ?? request.toolCall ?? payload.toolCall,
  )
  return text(
    payload.toolCallId,
    payload.tool_call_id,
    tool.toolCallId,
    tool.id,
  )
}

function toolName(p: Payload) {
  return text(p.tool, p.name, record(p._meta).toolName, p.title)
}

export function denied(gate: DecisionGate) {
  const outcome = record(gate.resolution).outcome ?? gate.resolution
  return (
    gate.status === "resolved" &&
    (outcome === "rejected" ||
      outcome === "denied" ||
      outcome === "reject_once" ||
      outcome === "reject_always")
  )
}

function toolStatus(event: TurnEvent, payload: Payload): ToolEntryStatus {
  const status = payload.status
  if (
    typeof status === "string" &&
    /^(failed|error|denied|blocked|rejected|cancelled|canceled)$/.test(status)
  )
    return "failed"
  if (payload.isError || record(payload.rawOutput).isError) return "failed"
  if (event.kind === "tool_result" || status === "completed") return "completed"
  return status === "in_progress" ? "in_progress" : "pending"
}

interface Call {
  id: string
  events: TurnEvent[]
  payload: Payload
  status: ToolEntryStatus
  summary?: string
  result?: string
  change?: Payload
}

const rank = { pending: 0, in_progress: 1, completed: 2, failed: 3 }

// Collect updates before cutting the timeline. Late tool results can arrive
// after a gate, prose, or another call without creating another row.
export function collectToolCalls(ordered: readonly TurnEvent[]) {
  const calls: Call[] = []
  const indexed = new Map<string, Call>()
  const untagged: Call[] = []
  for (const event of ordered) {
    if (event.kind !== "tool_call" && event.kind !== "tool_result") continue
    const p = record(event.payload)
    const id = text(p.toolCallId, p.tool_call_id)
    const name = toolName(p)
    const result = event.kind === "tool_result"
    const status = toolStatus(event, p)
    let call = id
      ? indexed.get(id)
      : result
        ? untagged.findLast(
            (c) =>
              rank[c.status] < rank.completed &&
              (!name || name === toolName(c.payload)),
          )
        : undefined
    if (!call) {
      call = { id: id ?? event.id, events: [], payload: {}, status }
      calls.push(call)
      if (id) indexed.set(id, call)
      else if (!result) untagged.push(call)
    }
    if (rank[status] > rank[call.status]) call.status = status
    call.events.push(event)
    if (Array.isArray(p.content)) {
      const diff = p.content.find((entry) => record(entry).type === "diff")
      if (diff) call.change = record(diff)
    }
    for (const [key, value] of Object.entries(p)) {
      if (
        value == null ||
        value === "" ||
        (Array.isArray(value) && !value.length)
      )
        continue
      if (
        key === "rawInput" &&
        typeof value === "object" &&
        !Array.isArray(value)
      )
        call.payload[key] = { ...record(call.payload[key]), ...value }
      else call.payload[key] = value
    }
    if (result) call.result = text(p.summary) ?? call.result
    else if (!id) call.summary = text(p.summary) ?? call.summary
  }
  return calls
}

function mcpInfo(name: string, p: Payload, input: Payload) {
  const meta = record(p._meta)
  const match =
    /^(?:mcp__([\w-]+?)__|mcp[:./ ]+([\w-]+)[ .:/·]+|(heph-collab)[ .:/·]+)([\w-]+)/i.exec(
      name,
    )
  const server = text(
    match?.[1],
    match?.[2],
    match?.[3],
    record(record(meta.claudeCode).mcpServer).name,
    record(meta.mcpServer).name,
    input.ServerName,
    input.serverName,
    p.serverName,
    (input.tool || input.toolName || /^mcp\b/i.test(name)) && input.server,
  )
  const action = text(
    match?.[4],
    input.ToolName,
    input.toolName,
    input.tool,
    p.toolName,
    server && name !== "call_mcp_tool" ? name : undefined,
  )
  if (!server || !action) return
  let args = record(input.Arguments ?? input.arguments ?? input.args ?? input)
  const encoded = text(input.Arguments, input.arguments, input.args)
  if (encoded && encoded.length <= 65536) {
    try {
      args = record(JSON.parse(encoded))
    } catch {
      // Opaque arguments remain visible as masked text.
    }
  }
  const target = text(
    args.target,
    args.automationId,
    args.taskId,
    args.threadId,
    args.channelId,
    args.id,
    args.name,
    args.path,
    args.query,
    args.url,
    args.title,
    args.agentId,
  )
  return { server: providerText(server), action: providerText(action), target }
}

export function shellCommand(value: unknown) {
  if (Array.isArray(value) && value.every((v) => typeof v === "string")) {
    if (/^-[a-z]*c$/.test(value[1]) && value.length === 3)
      return value[2] as string
    return value.map((v) => (/\s/.test(v) ? JSON.stringify(v) : v)).join(" ")
  }
  return text(value)
}

function contentText(items: Payload[]) {
  return text(
    items
      .map((item) => text(record(item.content).text, item.text))
      .filter(Boolean)
      .join("\n"),
  )
}

function shellOutput(raw: Payload) {
  const stdout = text(raw.stdout)
  const stderr = text(raw.stderr)
  if (stdout && stderr)
    return stdout + (stdout.endsWith("\n") ? "" : "\n") + stderr
  return text(stdout, stderr, raw.output, raw.aggregated_output)
}

function measureDuration(call: Call, result: Payload) {
  const explicit = number(
    call.payload.durationMs,
    result.durationMs,
    result.duration_ms,
  )
  if (explicit !== undefined && explicit >= 0) return explicit
  const seconds = record(result.metadata).duration_seconds
  if (typeof seconds === "number" && Number.isFinite(seconds) && seconds >= 0)
    return seconds * 1000
  if (
    call.status === "pending" ||
    call.status === "in_progress" ||
    call.events.length < 2
  )
    return
  const elapsed =
    Date.parse(call.events[call.events.length - 1].createdAt) -
    Date.parse(call.events[0].createdAt)
  return elapsed >= 0 ? elapsed : undefined
}

export function describeTool(call: Call): ToolTraceSummary {
  const p = call.payload
  const input = record(p.rawInput)
  const result = record(p.rawOutput)
  const content = Array.isArray(p.content) ? p.content.map(record) : []
  const location = Array.isArray(p.locations) ? p.locations[0] : undefined
  const rawName = toolName(p) ?? text(p.kind) ?? "tool"
  const name = firstLine(providerText(rawName)) ?? "tool"
  const mcp = mcpInfo(rawName, p, input)
  const change = call.change
  const kind = text(p.kind)
  const icon = mcp
    ? "mcp"
    : change
      ? "edit"
      : classifyToolIcon(kind && kind !== "other" ? kind : name)
  const command =
    icon === "terminal"
      ? providerText(
          shellCommand(
            input.command ??
              input.cmd ??
              input.CommandLine ??
              p.command ??
              p.rawInput,
          ),
        ) || undefined
      : undefined
  const exitCode =
    icon === "terminal"
      ? number(
          result.exitCode,
          result.exit_code,
          record(result.metadata).exit_code,
          p.exitCode,
          p.exit_code,
          result.code,
        )
      : undefined
  const status = exitCode || call.status === "failed" ? "failed" : call.status
  const patchText =
    icon === "edit"
      ? text(
          result.patch,
          result.diff,
          input.patch,
          input.diff,
          p.diff,
          input.input,
          p.rawInput,
        )
      : undefined
  const patch = status === "completed" ? unifiedEdit(patchText) : undefined
  // Codex patches describe file operations separately from ordinary hunks.
  // Only use the path when it unambiguously belongs to a single target.
  const operations = patchText?.match(
    /^\*\*\* (?:Add|Update|Delete) File: .+$/gm,
  )
  const operation = operations?.length === 1 ? operations[0] : undefined
  const path =
    providerText(
      text(
        change?.path,
        patch?.path,
        operation?.split(" File: ")[1],
        input.newPath,
        input.new_path,
        input.destPath,
        input.destination,
        record(location).path,
        location,
        input.file_path,
        input.filePath,
        input.target_file,
        input.path,
        input.AbsolutePath,
        input.TargetFile,
        p.path,
      ),
    ) || undefined
  const query =
    providerText(
      text(
        input.pattern,
        input.query,
        input.url,
        input.glob,
        input.Query,
        input.Url,
      ),
    ) || undefined
  const target =
    firstLine(providerText(mcp?.target)) ??
    firstLine(command) ??
    firstLine(query) ??
    (path ? firstLine(shortenPath(path)) : null) ??
    firstLine(providerText(call.summary))
  const error = text(
    record(p.error).message,
    p.error,
    record(result.error).message,
    result.error,
    status === "failed" ? result.stderr : undefined,
    p.reason,
    result.reason,
    status === "failed" ? text(result.message, p.message) : undefined,
  )
  const output = providerText(
    text(
      status === "failed" && error && !result.stderr ? error : undefined,
      icon === "terminal" ? shellOutput(result) : undefined,
      icon === "mcp" ? formatValue(p.rawOutput) : undefined,
      contentText(content),
      formatValue(p.rawOutput),
      call.result,
    ),
  )
  const rawInput = providerText(formatValue(p.rawInput))
  const excerpt = firstLine(output)
  const reason =
    status === "failed"
      ? (firstLine(providerText(error)) ?? excerpt ?? undefined)
      : undefined
  const hits = number(
    result.matchCount,
    result.match_count,
    result.totalMatches,
    result.hits,
    Array.isArray(result.matches) ? result.matches.length : undefined,
    p.matchCount,
  )
  return {
    id: call.id,
    name,
    icon,
    status,
    target,
    path,
    query,
    hits: hits !== undefined && hits >= 0 ? hits : undefined,
    command,
    exitCode,
    reason,
    cwd:
      providerText(text(input.cwd, input.workdir, input.Cwd, p.cwd)) ||
      undefined,
    server: mcp?.server,
    action: mcp?.action,
    durationMs: measureDuration(call, result),
    blocked: ["denied", "rejected", "blocked"].includes(String(p.status)),
    cancelled: p.status === "cancelled" || p.status === "canceled",
    deleted:
      icon === "edit" &&
      (patch?.deleted ||
        operation?.startsWith("*** Delete File:") ||
        kind === "delete" ||
        /^(delete|remove)/i.test(name) ||
        result.deleted === true),
    diff:
      icon === "edit" && status === "completed"
        ? (patch?.diff ?? editDiff(change ?? input, result))
        : undefined,
    rawInputPreview: rawInput ? bounded(rawInput, 2000) : null,
    resultExcerpt: excerpt,
    resultDetail: output ? outputPreview(output) : null,
    outputChars: output.length,
    outputLines: output
      ? (output.match(/\n/g)?.length ?? 0) + (output.endsWith("\n") ? 0 : 1)
      : 0,
  }
}

// Only expose the bounded renderer contract to client plugins.
export function toolCardPayload({
  id,
  name,
  target,
  status,
  resultExcerpt,
  rawInputPreview,
  resultDetail,
}: ToolTraceSummary): SummarizedToolCall {
  return {
    id,
    name,
    target,
    status,
    resultExcerpt,
    rawInputPreview,
    resultDetail,
  }
}

export function summarizeToolTrace(
  events: readonly TurnEvent[],
): SummarizedToolCall[] {
  return collectToolCalls([...events].sort((a, b) => a.sequence - b.sequence))
    .filter((call) => !providerSubagentOf(call.payload))
    .map((call) => toolCardPayload(describeTool(call)))
}

export function extractThinkingText(events: readonly TurnEvent[]): string {
  return [...events]
    .filter((event) => event.kind === "thinking")
    .sort((a, b) => a.sequence - b.sequence)
    .map((event) => {
      const p = record(event.payload)
      const chunk = record(p.content).text ?? p.text
      return typeof chunk === "string" ? chunk : ""
    })
    .join("")
}
