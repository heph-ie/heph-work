import { useSyncExternalStore } from "react"
import { useApp } from "../app-context.js"
import { providerSubagents } from "./provider-subagents.js"

export function useProviderSubagents(parentThreadId: string) {
  const index = useApp().stores.providerEventsByThreadId
  return useSyncExternalStore(index.subscribe, () =>
    providerSubagents(index.getSnapshot().get(parentThreadId), parentThreadId),
  )
}
