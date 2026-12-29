import { useEffect, useMemo, useRef } from "react"
import { useApp } from "../app-context.js"
import { useStore } from "../hooks.js"
import { selectThreadActivity } from "./thread-activity.js"

export function useActivityInput() {
  const { stores } = useApp()
  return useStore(stores.activity)
}
export function useThreadActivity(
  threadId: string,
  scope?: "tree" | "self" | "stop",
) {
  const input = useActivityInput()
  return useMemo(
    () => selectThreadActivity(input, threadId, scope),
    [input, threadId, scope],
  )
}

// Message sequence is local to the thread. Never clear a sibling's unread
// state by applying the channel high-water mark to every child.
export function useMarkRead(threadId: string) {
  const { client, stores } = useApp()
  const input = useActivityInput()
  const requested = useRef(new Map<string, number>())
  const thread = input.threads.get(threadId)
  const channel = useStore(stores.channel).find(
    (c) => c.id === thread?.channelId,
  )
  const sequence = Math.max(
    input.messages.get(threadId)?.findLast((m) => m.authorType !== "human")
      ?.sequence ?? 0,
    (input.turns.get(threadId) ?? []).reduce(
      (n, t) =>
        t.status === "completed" || t.status === "failed"
          ? Math.max(n, 1, t.triggerSequence)
          : n,
      0,
    ),
  )
  useEffect(() => {
    if (!thread || !channel || !sequence) return
    function mark() {
      if (
        document.visibilityState === "hidden" ||
        !document.hasFocus() ||
        !thread ||
        !channel
      )
        return
      for (const [entity, row] of [
        ["thread", thread],
        ["channel", channel],
      ] as const) {
        const key = `${entity}:${row.id}`
        if (
          (row.lastReadSeq ?? 0) >= sequence ||
          (requested.current.get(key) ?? 0) >= sequence
        )
          continue
        requested.current.set(key, sequence)
        void client
          .call(`${entity}.markRead`, {
            [`${entity}Id`]: row.id,
            lastReadSeq: sequence,
          })
          .catch((error) => console.warn("Failed to mark read", error))
          .finally(() => {
            if (requested.current.get(key) === sequence)
              requested.current.delete(key)
          })
      }
    }
    mark()
    window.addEventListener("focus", mark)
    document.addEventListener("visibilitychange", mark)
    return () => {
      window.removeEventListener("focus", mark)
      document.removeEventListener("visibilitychange", mark)
    }
  }, [client, thread, channel, sequence])
}
