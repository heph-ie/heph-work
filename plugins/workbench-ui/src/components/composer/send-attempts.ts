import { createStore } from "../../stores.js"

type SendAttempt =
  | {
      status: "pending"
      identity: string
      note: boolean
      activeTurnId?: string
    }
  | { status: "acknowledged" }
  | { status: "recoverable"; error: string; restore: () => void }

export function createSendAttempts() {
  const state = createStore<ReadonlyMap<string, SendAttempt>>(new Map())
  function update(requestId: string, attempt: SendAttempt) {
    state.set((current) => {
      const next = new Map(current)
      // Acknowledgement releases the snapshot immediately.
      if (attempt.status === "acknowledged") next.delete(requestId)
      else next.set(requestId, attempt)
      return next
    })
  }
  function dismiss(requestId: string) {
    if (state.getSnapshot().get(requestId)?.status !== "recoverable") return
    state.set((current) => {
      const next = new Map(current)
      next.delete(requestId)
      return next
    })
  }
  function blocked(identity: string, note: boolean, activeTurnId?: string) {
    // Once the initial turn starts, allow distinct follow-ups. Serialize
    // queue sends until acknowledged, even for different drafts.
    return Array.from(state.getSnapshot().values()).some(
      (send) =>
        send.status === "pending" &&
        (send.note ||
          send.identity === identity ||
          (!note && (!activeTurnId || send.activeTurnId === activeTurnId))),
    )
  }
  return {
    state,
    update,
    dismiss,
    blocked,
    hasPending: () =>
      Array.from(state.getSnapshot().values()).some(
        (send) => send.status === "pending",
      ),
    finish(requestId: string) {
      if (state.getSnapshot().get(requestId)?.status === "pending")
        update(requestId, { status: "acknowledged" })
    },
  }
}
