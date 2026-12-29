import { useEffect, useMemo, useRef } from "react"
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
  const canStop =
    !!taskId ||
    activeTurn ||
    holds.length > 0 ||
    activeTasks.length > 0 ||
    count > 0 ||
    humanGateCount > 0 ||
    askParentCount > 0
  // Cancelling an assignment also stops its child thread. Both controls
  // must share the lock even if the assignment settles during the RPC.
  const key = `thread:${threadId}`
  const pending = stores.stopping
  const stopping = useStore(pending).includes(key)
  const latestTurn = useStore(stores.turnsByThreadId).get(threadId)?.at(-1)?.id
  const generation = client.endpointGeneration
  const target = useMemo(
    () => ({ client, generation, threadId, taskId, latestTurn, canStop }),
    [client, generation, threadId, taskId, latestTurn, canStop],
  )
  const request = useRef<{ target: typeof target; failureId?: string } | null>(
    null,
  )
  useEffect(() => {
    if (stopping && request.current?.failureId) {
      toast.dismiss(request.current.failureId)
      request.current = null
    }
  }, [stopping, toast])
  useEffect(
    () => () => {
      if (request.current?.target !== target) return
      if (request.current.failureId) toast.dismiss(request.current.failureId)
      request.current = null
    },
    [target, toast],
  )

  async function stop() {
    const expired = () => generation !== client.endpointGeneration
    if (expired()) return
    if (!threadId || !canStop || pending.getSnapshot().includes(key)) return
    if (request.current?.failureId) toast.dismiss(request.current.failureId)
    const attempt: NonNullable<typeof request.current> = { target }
    request.current = attempt
    pending.set((prev) => [...prev, key])
    try {
      if (taskId) await client.call("delegation.cancel", { taskId })
      else {
        const result = await client.call<StopReceipt>("channels.stopThread", {
          threadId,
        })
        if (expired()) return
        toast.show({
          title: t.stopReceipt(
            result.stoppedTurns,
            result.cancelledTasks,
            result.pausedDeliveries,
          ),
        })
      }
    } catch (error) {
      if (expired() || request.current !== attempt) return
      attempt.failureId = toast.show({
        title: error instanceof Error ? error.message : t.requestFailed,
        tone: "fail",
        action: {
          label: t.retry,
          onClick: () => {
            if (request.current === attempt) return stop()
          },
        },
      })
    } finally {
      if (!expired()) pending.set((prev) => prev.filter((k) => k !== key))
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
    canStop,
    stopScope:
      !taskId || stopping
        ? stopTitle
        : activeTasks.length || count
          ? t.cancelTaskScope(activeTasks.length, count)
          : t.cancelTask,
  }
}
