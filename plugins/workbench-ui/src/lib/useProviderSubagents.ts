import { useEffect, useSyncExternalStore } from "react"
import { useApp } from "../app-context.js"
import { providerSubagents } from "./provider-subagents.js"

export function useTurnHistory(parentThreadId?: string) {
  const { stores, toast, t } = useApp()
  // Shared by TurnStream (including SubagentDrawer), ThreadOverview and
  // the inspector chrome. All readers for the same thread share one fetch.
  useEffect(() => {
    if (!parentThreadId) return
    return stores.turnHistory.observe(parentThreadId, (error, retry) => {
      toast.show({
        title: String(error),
        tone: "fail",
        action: { label: t.retry, onClick: retry },
      })
    })
  }, [stores, parentThreadId, toast, t.retry])
}

export function useProviderSubagents(parentThreadId: string) {
  useTurnHistory(parentThreadId)
  const index = useApp().stores.providerEventsByThreadId
  return useSyncExternalStore(index.subscribe, () =>
    providerSubagents(index.getSnapshot().get(parentThreadId), parentThreadId),
  )
}
