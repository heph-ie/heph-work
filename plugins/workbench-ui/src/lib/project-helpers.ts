import type { AgentProfile, Channel, Thread, Workspace } from "@heph/protocol"
import type { MainRoute } from "../routes.js"

export function isSubagentThread(thread: Thread): boolean {
  return thread.relationshipToParent === "subagent"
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
  return route?.kind.startsWith("settings-") ?? false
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
function sortedChannelThreads(
  threads: readonly Thread[],
  channelId: string,
): Thread[] {
  return threads
    .filter((th) => th.channelId === channelId)
    .sort((a, b) => a.createdAt.localeCompare(b.createdAt))
}

export function channelThreadSelection(
  threads: readonly Thread[],
  channelId: string,
  threadId: string,
) {
  const channelThreads = sortedChannelThreads(threads, channelId)
  const visibleChannelThreads = channelThreads.filter(
    (candidate) => !isSubagentThread(candidate),
  )
  const thread =
    channelThreads.find((candidate) => candidate.id === threadId) ??
    visibleChannelThreads.at(-1) ??
    channelThreads.at(-1)
  return { channelThreads, visibleChannelThreads, thread }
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

export {
  removeById as removeEntity,
  upsertById as upsertEntity,
} from "../stores.js"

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

export function uniqueEngineName(
  base: string,
  agents: readonly AgentProfile[],
) {
  const names = new Set(agents.map((a) => a.name.toLowerCase()))
  let name = base
  for (let i = 2; names.has(name.toLowerCase()); i++) name = `${base} ${i}`
  return name
}
