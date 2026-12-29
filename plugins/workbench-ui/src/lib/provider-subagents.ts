import {
  type ProviderSubagent,
  ProviderSubagentSchema,
  type TurnEvent,
} from "@heph/protocol"

export function providerKey(task: ProviderSubagent) {
  return JSON.stringify([task.parentThreadId, task.parentTurnId, task.id])
}

export function providerSubagentOf(payload: unknown, threadId?: string) {
  if (
    !payload ||
    typeof payload !== "object" ||
    !("providerSubagent" in payload)
  )
    return
  const result = ProviderSubagentSchema.safeParse(payload.providerSubagent)
  if (result.success && (!threadId || result.data.parentThreadId === threadId))
    return result.data
}

// The stream and inspector share an immutable event snapshot. Late updates
// can arrive during a subsequent turn, so use the recorded parent identity.
const snapshots = new WeakMap<
  readonly TurnEvent[],
  Map<string, ProviderSubagent[]>
>()

export function providerSubagents(
  events: readonly TurnEvent[],
  parentThreadId: string,
): readonly ProviderSubagent[] {
  const cached = snapshots.get(events)
  if (cached) return cached.get(parentThreadId) ?? []
  const latest = new Map<string, { task: ProviderSubagent; sequence: number }>()
  for (const { kind, payload, sequence } of events) {
    if (kind !== "tool_call" && kind !== "tool_result") continue
    const task = providerSubagentOf(payload)
    if (!task) continue
    const key = providerKey(task)
    // A hold can settle after the parent has answered. Prefer the provider's
    // timestamp, with event sequence resolving same-millisecond updates.
    const prior = latest.get(key)
    if (
      !prior ||
      task.updatedAt > prior.task.updatedAt ||
      (task.updatedAt === prior.task.updatedAt && sequence > prior.sequence)
    )
      latest.set(key, { task, sequence })
  }
  const byThread = Map.groupBy(
    Array.from(latest.values(), ({ task }) => task),
    (task) => task.parentThreadId,
  )
  snapshots.set(events, byThread)
  return byThread.get(parentThreadId) ?? []
}
