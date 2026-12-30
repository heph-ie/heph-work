import type { AgentProfile } from "@heph/protocol"
import { useMemo } from "react"
import { useApp } from "../app-context.js"
import { useStore } from "../hooks.js"

export function useAgentLabels(): ReadonlyMap<string, AgentProfile> {
  const { stores } = useApp()
  const agents = useStore(stores.agent)
  return useMemo(() => new Map(agents.map((a) => [a.id, a])), [agents])
}
