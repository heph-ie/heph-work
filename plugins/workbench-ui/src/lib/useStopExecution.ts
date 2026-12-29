import { useApp } from "../app-context.js"
import { useStore } from "../hooks.js"
import { useThreadActivity } from "./useThreadActivity.js"

interface StopReceipt {
  stoppedTurns: number
  cancelledTasks: number
  pausedDeliveries: number
}

export function useStopExecution(threadId: string, taskId?: string) {
  const { client, stores, t, toast } = useApp()
  const {
    activeTasks,
    queued,
    activeTurn,
    holds,
    humanGateCount,
    askParentCount,
  } = useThreadActivity(threadId, "stop")
  const count = queued.filter((d) => d.status !== "paused").length
  const key = taskId ? `task:${taskId}` : `thread:${threadId}`
  const pending = stores.stopping
  const stopping = useStore(pending).includes(key)
  async function stop() {
    if (pending.getSnapshot().includes(key)) return
    pending.set((prev) => [...prev, key])
    try {
      if (taskId) await client.call("delegation.cancel", { taskId })
      else {
        const result = await client.call<StopReceipt>("channels.stopThread", {
          threadId,
        })
        toast.show({
          title: t.stopReceipt(
            result.stoppedTurns,
            result.cancelledTasks,
            result.pausedDeliveries,
          ),
        })
      }
    } catch (error) {
      toast.show({
        title: error instanceof Error ? error.message : t.requestFailed,
        tone: "fail",
        action: { label: t.retry, onClick: stop },
      })
    } finally {
      pending.set((prev) => prev.filter((k) => k !== key))
    }
  }
  const stopTitle = stopping
    ? t.stopping
    : activeTasks.length || count
      ? t.stopScope(activeTasks.length, count)
      : t.stop
  return {
    stopping,
    stop,
    stopTitle,
    canStop:
      activeTurn ||
      holds.length > 0 ||
      activeTasks.length > 0 ||
      count > 0 ||
      humanGateCount > 0 ||
      askParentCount > 0,
  }
}
