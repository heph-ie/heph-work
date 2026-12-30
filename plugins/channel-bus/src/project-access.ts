import { type AgentProfile, isProjectAllowedForBot } from "@heph/protocol"
import type { HephStore } from "@heph/store"

// Subagents may narrow a Home owner's project access, never expand it.
export function allowsProject(
  store: HephStore,
  id: string,
  workspaceId: string,
  ...agents: AgentProfile[]
) {
  if (!agents.every((agent) => isProjectAllowedForBot(agent, id))) return false
  const owner = store.workspaces.get(workspaceId)?.botAgentId
  if (!owner || agents.some((agent) => agent.id === owner)) return true
  const bot = store.agents.get(owner)
  return !!bot && !bot.archivedAt && isProjectAllowedForBot(bot, id)
}
