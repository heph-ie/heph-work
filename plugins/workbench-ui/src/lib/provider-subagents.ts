import {
  type ProviderSubagent,
  ProviderSubagentSchema,
  type TurnEvent,
} from "@heph/protocol"

export const EMPTY_PROVIDER_SUBAGENTS: readonly ProviderSubagent[] =
  Object.freeze([])

export function providerKey(task: ProviderSubagent) {
  return JSON.stringify([task.parentThreadId, task.parentTurnId, task.id])
}

const parsed = new WeakMap<object, ProviderSubagent | null>()

export function providerSubagentOf(payload: unknown, threadId?: string) {
  if (
    !payload ||
    typeof payload !== "object" ||
    !("providerSubagent" in payload)
  )
    return
  let task = parsed.get(payload)
  if (task === undefined) {
    const result = ProviderSubagentSchema.safeParse(payload.providerSubagent)
    task = result.success ? result.data : null
    parsed.set(payload, task)
  }
  if (task && (!threadId || task.parentThreadId === threadId)) return task
}

export function providerForEvent(event: TurnEvent) {
  if (event.kind === "tool_call" || event.kind === "tool_result")
    return providerSubagentOf(event.payload)
}

// The stream and inspector share the immutable provider events of one parent.
// A late result can be recorded during a subsequent turn.
const snapshots = new WeakMap<
  readonly TurnEvent[],
  Map<string, ProviderSubagent[]>
>()

export function providerSubagents(
  events: readonly TurnEvent[] | undefined,
  parentThreadId: string,
): readonly ProviderSubagent[] {
  if (!events?.length) return EMPTY_PROVIDER_SUBAGENTS
  const cached = snapshots.get(events)
  if (cached) return cached.get(parentThreadId) ?? EMPTY_PROVIDER_SUBAGENTS
  const latest = new Map<string, { task: ProviderSubagent; sequence: number }>()
  for (const event of events) {
    const task = providerForEvent(event)
    if (!task) continue
    const { sequence } = event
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
  return byThread.get(parentThreadId) ?? EMPTY_PROVIDER_SUBAGENTS
}
