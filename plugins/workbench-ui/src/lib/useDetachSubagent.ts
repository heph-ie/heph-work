import type { Thread } from "@heph/protocol"
import { useApp } from "../app-context.js"
import { useStore } from "../hooks.js"
import { createStore, type Store, type WorkbenchStores } from "../stores.js"

// The same child can be open in both the roster and the inspector.
const pending = new WeakMap<WorkbenchStores, Store<readonly string[]>>()
function detachRequests(stores: WorkbenchStores) {
  let requests = pending.get(stores)
  if (!requests) {
    requests = createStore<readonly string[]>([])
    pending.set(stores, requests)
  }
  return requests
}

export function useDetachSubagent(threadId: string) {
  const { client, stores, setInspector, navigate, toast, t } = useApp()
  const requests = detachRequests(stores)
  const detaching = useStore(requests).includes(threadId)
  async function detach() {
    if (!threadId || requests.getSnapshot().includes(threadId)) return
    requests.set((prev) => [...prev, threadId])
    try {
      const thread = await client.call<Thread>("thread.detachSubagent", {
        threadId,
      })
      setInspector(null)
      navigate({
        kind: "channel",
        threadId: thread.id,
        channelId: thread.channelId,
      })
    } catch (error) {
      toast.show({
        title: error instanceof Error ? error.message : t.requestFailed,
        tone: "fail",
      })
    } finally {
      requests.set((prev) => prev.filter((id) => id !== threadId))
    }
  }
  return { detach, detaching }
}
