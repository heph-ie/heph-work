import type { AgentProfile } from "@heph/protocol"
import { type DropdownMenuItem, formatErrorMessage } from "@heph/ui"
import { Pin, PinOff } from "lucide-react"
import { useApp } from "../app-context.js"
import { sidebarLabels } from "../i18n/sidebar.js"
import { upsertEntity } from "./project-helpers.js"

export function useBotPinItem() {
  const { client, locale, stores, toast } = useApp()
  const labels = sidebarLabels[locale]
  return (agent: AgentProfile): DropdownMenuItem => {
    const Icon = agent.pinnedAt ? PinOff : Pin
    return {
      id: "pin",
      label: agent.pinnedAt ? labels.unpin : labels.pin,
      icon: <Icon aria-hidden size={14} />,
      async onSelect() {
        try {
          const updated = await client.call<AgentProfile>("agent.setPinned", {
            agentId: agent.id,
            pinned: !agent.pinnedAt,
          })
          stores.agent.set((prev) => upsertEntity(prev, updated))
        } catch (error) {
          toast.show({ title: formatErrorMessage(error), tone: "fail" })
        }
      },
    }
  }
}
