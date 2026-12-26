import type {
  AgentProfile,
  Channel,
  DecisionGate,
  DelegatedQuestion,
  DelegatedTask,
  Thread,
  Workspace,
} from "@heph/protocol"
import type { MainRoute } from "../routes.js"

const ACTIVE_DELEGATION_STATUSES = new Set<DelegatedTask["status"]>([
  "queued",
  "starting",
  "running",
  "waiting_question",
])

export function isSubagentThread(thread: Thread): boolean {
  return thread.relationshipToParent === "subagent"
}

export interface ThreadSubagentSummary {
  runningCount: number
  hasNeedsYou: boolean
}

export function collectDescendantTasks(
  rootThreadId: string,
  delegatedTasks: readonly DelegatedTask[],
): DelegatedTask[] {
  if (!rootThreadId) return []
  const children = new Map<string, DelegatedTask[]>()
  for (const task of delegatedTasks) {
    const siblings = children.get(task.parentThreadId)
    if (siblings) siblings.push(task)
    else children.set(task.parentThreadId, [task])
  }

  const visited = new Set([rootThreadId])
  const queue = [rootThreadId]
  const descendants: DelegatedTask[] = []
  for (const threadId of queue) {
    for (const task of children.get(threadId) ?? []) {
      if (visited.has(task.childThreadId)) continue
      visited.add(task.childThreadId)
      queue.push(task.childThreadId)
      descendants.push(task)
    }
  }
  return descendants
}

export function threadSubagentSummary(
  parentThreadId: string,
  delegatedTasks: readonly DelegatedTask[],
  gates: readonly DecisionGate[],
  delegatedQuestions: readonly DelegatedQuestion[],
): ThreadSubagentSummary {
  if (!parentThreadId) {
    return { runningCount: 0, hasNeedsYou: false }
  }
  const childTasks = collectDescendantTasks(parentThreadId, delegatedTasks)
  const childThreadIds = new Set(childTasks.map((task) => task.childThreadId))
  const runningCount = childTasks.filter((task) =>
    ACTIVE_DELEGATION_STATUSES.has(task.status),
  ).length
  const hasPendingGate = gates.some(
    (gate) =>
      gate.status === "pending" &&
      (gate.threadId === parentThreadId || childThreadIds.has(gate.threadId)),
  )
  const hasPendingQuestion = delegatedQuestions.some(
    (q) =>
      q.status === "pending" &&
      (q.parentThreadId === parentThreadId ||
        childThreadIds.has(q.childThreadId)),
  )
  return {
    runningCount,
    hasNeedsYou: hasPendingGate || hasPendingQuestion,
  }
}

export const PRESET_LABELS: Record<string, string> = {
  "claude-code": "Claude Code",
  codex: "Codex",
  opencode: "OpenCode",
  pi: "Pi",
  antigravity: "Antigravity",
}

export const DEFAULT_PRESET_PRIORITY = [
  "claude-code",
  "codex",
  "antigravity",
  "opencode",
  "pi",
] as const

export function resolveDefaultPresetId(
  preferredPresetId: string | undefined,
  availablePresetIds: readonly string[],
): string {
  const trimmed = preferredPresetId?.trim()
  if (
    trimmed &&
    (!availablePresetIds.length || availablePresetIds.includes(trimmed))
  ) {
    return trimmed
  }
  for (const id of DEFAULT_PRESET_PRIORITY) {
    if (availablePresetIds.includes(id)) return id
  }
  return availablePresetIds[0] ?? trimmed ?? "claude-code"
}

export function deriveConversationTitle(
  prompt: string,
  fallback: string,
  maxLength = 36,
): string {
  const firstLine = prompt
    .split(/\r?\n/)
    .map((line) =>
      line
        .replace(/^#+\s*/, "")
        .replace(/[`*_~]/g, "")
        .trim(),
    )
    .find((line) => line.length > 0)
  if (!firstLine) return fallback
  if (firstLine.length <= maxLength) return firstLine
  return `${firstLine.slice(0, maxLength - 1).trimEnd()}…`
}

export function isActiveAgent(agent: AgentProfile): boolean {
  return agent.archivedAt === undefined
}

export function isSettingsRoute(route: MainRoute | null): boolean {
  return (
    route?.kind === "agents" || (route?.kind.startsWith("settings-") ?? false)
  )
}

export interface WorkspaceChannels {
  mainChannel: Channel | undefined
  secondaryChannels: Channel[]
  dmChannels: Channel[]
}

/**
 * Splits a workspace's channels into its primary `✦ Main` group channel,
 * any secondary legacy `#channel` rooms, and `kind: "dm"` 1v1 channels.
 */
export function findWorkspaceChannels(
  channels: readonly Channel[],
  workspaceId: string,
): WorkspaceChannels {
  const wsChannels = channels.filter((ch) => ch.workspaceId === workspaceId)
  const groupChannels = wsChannels.filter((ch) => ch.kind === "channel")
  const dmChannels = wsChannels.filter((ch) => ch.kind === "dm")
  const mainChannel =
    groupChannels.find((ch) => ch.name.toLowerCase() === "main") ??
    groupChannels.find((ch) => ch.name.toLowerCase() === "general") ??
    groupChannels[0]
  const secondaryChannels = mainChannel
    ? groupChannels.filter((ch) => ch.id !== mainChannel.id)
    : []
  return { mainChannel, secondaryChannels, dmChannels }
}

/** Threads sorted chronologically ascending (`createdAt`). */
export function sortedChannelThreads(
  threads: readonly Thread[],
  channelId: string,
): Thread[] {
  return threads
    .filter((th) => th.channelId === channelId)
    .sort((a, b) => a.createdAt.localeCompare(b.createdAt))
}

export function latestThreadId(
  threads: readonly Thread[],
  channelId: string,
): string {
  return sortedChannelThreads(threads, channelId).at(-1)?.id ?? ""
}

function pickPrimaryRootThread(
  threads: readonly Thread[],
  channelId: string,
): Thread | undefined {
  const ordered = sortedChannelThreads(threads, channelId)
  return ordered.find((th) => !th.parentThreadId) ?? ordered[0]
}

export function mainRootThreadId(
  threads: readonly Thread[],
  mainChannelId: string,
): string {
  return pickPrimaryRootThread(threads, mainChannelId)?.id ?? ""
}

/** Task and fork threads to nest beneath `✦ Main` (excludes root & subagents). */
export function nestedMainThreads(
  threads: readonly Thread[],
  mainChannelId: string,
): Thread[] {
  const ordered = sortedChannelThreads(threads, mainChannelId).filter(
    (th) => !isSubagentThread(th),
  )
  if (ordered.length <= 1) {
    return []
  }
  const primaryRoot = pickPrimaryRootThread(ordered, mainChannelId)
  return ordered.filter((th) => th.id !== primaryRoot?.id)
}

/**
 * Resolves the workspace currently owning `route`, falling back to the
 * first workspace when on global views (Needs you / Tasks / Agents / Settings).
 */
export function resolveActiveWorkspaceId(
  route: MainRoute | null,
  channels: readonly Channel[],
  workspaces: readonly Workspace[],
): string | undefined {
  if (route?.kind === "start" && route.workspaceId) {
    if (workspaces.some((ws) => ws.id === route.workspaceId)) {
      return route.workspaceId
    }
  }
  if (route !== null && "channelId" in route) {
    const channel = channels.find((ch) => ch.id === route.channelId)
    if (channel) {
      return channel.workspaceId
    }
  }
  return workspaces[0]?.id
}

/** Upsert helper for optimistic store updates immediately after RPC calls. */
export function upsertEntity<T extends { id: string }>(
  list: readonly T[],
  next: T,
): readonly T[] {
  const index = list.findIndex((item) => item.id === next.id)
  return Object.freeze(index === -1 ? [...list, next] : list.with(index, next))
}

/** Remove helper for optimistic store updates immediately after delete RPCs. */
export function removeEntity<T extends { id: string }>(
  list: readonly T[],
  id: string,
): readonly T[] {
  const index = list.findIndex((item) => item.id === id)
  if (index === -1) {
    return list
  }
  return Object.freeze(list.toSpliced(index, 1))
}

/** Active (`!archivedAt`) member ids of a channel. */
export function activeChannelMemberIds(
  channel: Channel,
  agents: readonly AgentProfile[],
): string[] {
  const activeIds = new Set(
    agents.filter(isActiveAgent).map((agent) => agent.id),
  )
  return channel.memberAgentIds.filter((id) => activeIds.has(id))
}

function isMainName(name: string) {
  return /^(main|general)$/i.test(name)
}

export function workspacePeerChannels(
  channels: readonly Channel[],
  workspaceId: string,
): Channel[] {
  return channels
    .filter((channel) => channel.workspaceId === workspaceId)
    .sort((a, b) => Number(isMainName(b.name)) - Number(isMainName(a.name)))
}

export function conversationDisplayTitle(
  channel: Channel,
  rootThread: Thread | undefined,
  agents: readonly AgentProfile[],
  fallbackMain: string,
): string {
  const channelName = channel.name.trim()
  const title = rootThread?.title?.trim()
  if (channel.kind === "dm") {
    if (channelName && !channelName.startsWith("dm-")) return channelName
    if (title && !title.startsWith("DM · ")) return title
    return (
      agents.find((a) => a.id === channel.memberAgentIds[0])?.name ??
      channelName.replace(/^dm-/, "")
    )
  }
  if (channelName) return channelName
  if (title) return title
  const names = channel.memberAgentIds
    .map((id) => agents.find((a) => a.id === id)?.name)
    .filter(Boolean)
  return names.length
    ? names.slice(0, 2).join(", ") +
        (names.length > 2 ? ` +${names.length - 2}` : "")
    : fallbackMain
}
