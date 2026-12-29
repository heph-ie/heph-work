import type { AgentProfile, Message } from "@heph/protocol"
import { useApp } from "../app-context.js"
import { useStore } from "../hooks.js"
import type { WorkbenchStores } from "../stores.js"
import { PRESET_LABELS } from "./project-helpers.js"

export type AgentLabel = Pick<
  AgentProfile,
  "name" | "providerId" | "avatar"
> & {
  permissionPolicy?: AgentProfile["permissionPolicy"]
}

const snapshots = new WeakMap<
  WorkbenchStores,
  {
    messages: readonly Message[]
    agents: readonly AgentProfile[]
    labels: ReadonlyMap<string, AgentLabel>
  }
>()

// Display only. Bare engines stay out of the selectable agent library. Their
// system notices retain the provider ID even after the child is detached.
export function useAgentLabels(): ReadonlyMap<string, AgentLabel> {
  const { stores } = useApp()
  const agents = useStore(stores.agent)
  const messages = useStore(stores.message)
  const cached = snapshots.get(stores)
  if (cached?.messages === messages && cached.agents === agents)
    return cached.labels
  const labels = new Map<string, AgentLabel>(agents.map((a) => [a.id, a]))
  for (const { authorType, notice } of messages) {
    if (
      authorType !== "system" ||
      notice?.kind !== "delegation_started" ||
      !notice.targetAgentProfileId.startsWith("engine-") ||
      labels.has(notice.targetAgentProfileId)
    )
      continue
    const providerId = notice.targetAgentName
    labels.set(notice.targetAgentProfileId, {
      name: PRESET_LABELS[providerId] ?? providerId,
      providerId,
    })
  }
  snapshots.set(stores, { agents, messages, labels })
  return labels
}
