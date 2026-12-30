import type { Channel, Thread } from "@heph/protocol"
import { useApp } from "../app-context.js"
import { useStore } from "../hooks.js"
import { createStore, type Store, type WorkbenchStores } from "../stores.js"

import { upsertEntity } from "./project-helpers.js"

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
    const generation = client.endpointGeneration
    try {
      const thread = await client.call<Thread>("thread.detachSubagent", {
        threadId,
      })
      if (generation !== client.endpointGeneration) return
      // RPC can finish before the socket projects the new DM. Keep the
      // current view until both the channel and its root are available.
      const hasChannel = () =>
        stores.channel.getSnapshot().some((c) => c.id === thread.channelId)
      if (!hasChannel()) {
        const channels = await client.call<Channel[]>("channel.list", {
          workspaceId: thread.workspaceId,
        })
        if (generation !== client.endpointGeneration) return
        if (!hasChannel()) {
          const channel = channels.find((c) => c.id === thread.channelId)
          if (!channel) throw new Error(t.requestFailed)
          stores.channel.set((prev) => [...prev, channel])
        }
      }
      stores.thread.set((prev) =>
        prev.some(
          (row) =>
            row.id === thread.id &&
            row.channelId === thread.channelId &&
            !row.parentThreadId,
        )
          ? prev
          : upsertEntity(prev, thread),
      )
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
