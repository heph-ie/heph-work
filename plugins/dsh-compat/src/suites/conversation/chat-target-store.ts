import type { Message, Turn, TurnEvent } from "@heph/protocol"
import type { SessionBinding } from "../sessions/index.js"
import { attachLegacyChatCompat } from "./legacy-compat-view.js"
import type {
  ChatProfile,
  ChatSnapshot,
  ChatTargetStore,
  ConversationNode,
  ConversationStores,
  PartialAssistantView,
} from "./types.js"

function eventText(payload: unknown) {
  if (typeof payload === "string") return payload
  if (!payload || typeof payload !== "object") return
  const fields = payload as Record<string, unknown>
  for (const value of [
    fields.text,
    fields.summary,
    fields.title,
    fields.message,
  ]) {
    if (typeof value === "string") return value
  }
}

function project(
  { sessionId, eventSource }: SessionBinding,
  stores: ConversationStores,
  profile: ChatProfile,
) {
  const messages = (stores.message?.getSnapshot() ?? []) as readonly Message[]
  const turns = (stores.turn.getSnapshot() as readonly Turn[]).filter(
    (t) => t.threadId === sessionId,
  )
  const active = new Set(
    turns
      .filter((t) => t.status === "running" || t.status === "waiting_gate")
      .map((t) => t.id),
  )
  const rows: ConversationNode[] = []
  for (const m of messages) {
    if (m.threadId !== sessionId) continue
    rows.push({
      key: `message:${m.id}`,
      anchorSeq: m.sequence,
      kind:
        m.authorType === "human"
          ? "user"
          : m.authorType === "agent"
            ? "assistant"
            : "status",
      text: m.body,
      createdAt: m.createdAt,
    })
  }
  // The generation source is already scoped, including historical turns
  // outside the current workbench window. Only join local rows by turn ID.
  const events = new Map<string, TurnEvent>()
  const ids = new Set(turns.map((t) => t.id))
  function merge(event: TurnEvent) {
    events.set(event.id ?? `${event.turnId}:${event.sequence}`, event)
  }
  for (const event of eventSource.getEvents() as readonly TurnEvent[])
    merge(event)
  for (const event of (stores.turnEvent?.getSnapshot() ??
    []) as readonly TurnEvent[]) {
    if (ids.has(event.turnId)) merge(event)
  }
  const streams = new Map<string, string>()
  for (const [id, event] of [...events].sort(
    ([left, a], [right, b]) =>
      a.sequence - b.sequence || left.localeCompare(right),
  )) {
    const { turnId, kind, sequence, createdAt } = event
    const text = eventText(event.payload)
    if (kind === "text_delta") {
      if (active.has(turnId) && text)
        streams.set(turnId, (streams.get(turnId) ?? "") + text)
      continue
    }
    rows.push({
      key: `event:${id}`,
      anchorSeq: sequence,
      turnId,
      createdAt,
      text,
      kind:
        kind === "tool_call" || kind === "tool_result" || kind === "thinking"
          ? kind
          : "status",
    })
  }
  rows.sort(
    (a, b) =>
      (a.createdAt ?? "").localeCompare(b.createdAt ?? "") ||
      (a.anchorSeq ?? 0) - (b.anchorSeq ?? 0) ||
      a.key.localeCompare(b.key),
  )
  const nodes = new Map(rows.map((row) => [row.key, row]))
  const partial: PartialAssistantView | undefined = streams.size
    ? { blocks: [...streams.values()].map((text) => ({ kind: "text", text })) }
    : undefined
  return attachLegacyChatCompat(
    { order: [...nodes.keys()], nodes, partial },
    profile,
  )
}

function unchanged(previous: ChatSnapshot, next: ChatSnapshot) {
  const blocks = previous.partial?.blocks
  return (
    blocks?.length === next.partial?.blocks.length &&
    !blocks?.some((block, i) => block.text !== next.partial?.blocks[i]?.text) &&
    previous.order.length === next.order.length &&
    next.order.every((key, i) => {
      const a = previous.nodes.get(key)
      const b = next.nodes.get(key)
      return (
        previous.order[i] === key &&
        a &&
        b &&
        a.anchorSeq === b.anchorSeq &&
        a.kind === b.kind &&
        a.text === b.text &&
        a.turnId === b.turnId &&
        a.createdAt === b.createdAt
      )
    })
  )
}

export function createChatTargetStore(
  binding: SessionBinding,
  stores: ConversationStores,
  profile: ChatProfile,
): ChatTargetStore & { dispose(): void } {
  let snapshot: ChatSnapshot | undefined
  const listeners = new Set<() => void>()
  const stops: (() => void)[] = []
  let disposed = false
  const refresh = () => {
    if (!listeners.size) return
    const next = project(binding, stores, profile)
    if (snapshot && unchanged(snapshot, next)) return
    snapshot = next
    for (const listener of [...listeners]) listener()
  }
  function deactivate() {
    for (const stop of stops.splice(0)) stop()
    snapshot = undefined
  }
  return {
    getSnapshot: () => snapshot,
    loadThrough: (seq) => binding.eventSource.loadThrough(seq),
    subscribe(listener) {
      if (disposed) return () => {}
      const notify = () => listener()
      listeners.add(notify)
      if (listeners.size === 1) {
        for (const source of [
          binding.eventSource,
          stores.message,
          stores.turn,
          stores.turnEvent,
        ]) {
          if (source) stops.push(source.subscribe(refresh))
        }
        refresh()
      }
      return () => {
        listeners.delete(notify)
        if (!listeners.size) deactivate()
      }
    },
    dispose() {
      disposed = true
      listeners.clear()
      deactivate()
    },
  }
}
