import type { Message, Turn } from "@heph/protocol"
import type { CommandResultMessage } from "../stores.js"
import type { StreamBlock } from "./stream-spacing.js"

type Reply =
  { message: Message; turn?: Turn } | { turn: Turn; message?: undefined }
export type StreamEntry = {
  id: string
  reply: boolean
  settled: boolean
  block: StreamBlock
} & (
  | ({ kind: "assistant"; trigger?: Message; source?: Message } & Reply)
  | { kind: "command"; message: CommandResultMessage }
  | { kind: "human"; message: Message; compacted?: boolean }
  | { kind: "notice"; message: Message }
)

// A streaming turn and its eventual message share a single semantic entry.
// Keep unmatched turns directly after their trigger, even if the trigger is
// itself a notice or an agent reply.
export function projectTimeline(
  messages: readonly Message[],
  threadTurns: readonly Turn[],
  commands: readonly CommandResultMessage[],
  taskIds: ReadonlySet<string> = new Set(),
) {
  const threadMessages = messages.toSorted((a, b) => a.sequence - b.sequence)
  const messageById = new Map(threadMessages.map((m) => [m.id, m]))
  const replies = Map.groupBy(
    threadMessages.filter((m) => m.authorType === "agent"),
    (m) => m.agentProfileId,
  )
  const compactedRequests = new Set<string>()
  const previousHop = new Map<string, Message>()
  const chains = new Map<string | undefined, Map<number, Message>>()
  for (const message of threadMessages) {
    if (
      message.notice?.kind === "context_compacted" &&
      message.notice.trigger === "manual" &&
      message.rootRequestId
    )
      compactedRequests.add(message.rootRequestId)
    if (message.authorType !== "agent") continue
    const chain =
      chains.get(message.rootRequestId) ?? new Map<number, Message>()
    const source = chain.get(message.hopCount - 1)
    if (source) previousHop.set(message.id, source)
    chain.set(message.hopCount, message)
    chains.set(message.rootRequestId, chain)
  }

  // Preserve turn order and direct matches, including failed and cancelled turns.
  const emptyCompactions = new Set<string>()
  const turnByMessageId = new Map<string, Turn>()
  for (const turn of threadTurns) {
    const direct = turn.triggerMessageId
      ? messageById.get(turn.triggerMessageId)
      : undefined
    if (
      direct?.authorType === "agent" &&
      direct.agentProfileId === turn.agentProfileId &&
      !turnByMessageId.has(direct.id)
    ) {
      turnByMessageId.set(direct.id, turn)
      continue
    }
    if (turn.status === "cancelled" || turn.status === "failed") continue
    // A silent /compact has no ledger reply. Never claim a later turn's text.
    if (
      direct?.authorType === "human" &&
      compactedRequests.has(direct.id) &&
      (turn.status === "completed" || turn.status === "running") &&
      !turn.completedReply?.trim()
    ) {
      emptyCompactions.add(turn.id)
      continue
    }
    const candidates = replies.get(turn.agentProfileId)
    if (!candidates) continue
    // Find the first reply strictly after this trigger.
    let start = 0
    let end = candidates.length
    while (start < end) {
      const mid = Math.floor((start + end) / 2)
      if (candidates[mid].sequence <= turn.triggerSequence) start = mid + 1
      else end = mid
    }
    while (
      start < candidates.length &&
      turnByMessageId.has(candidates[start].id)
    )
      start++
    if (start < candidates.length)
      turnByMessageId.set(candidates[start].id, turn)
  }

  const claimedTurns = new Set<Turn>(turnByMessageId.values())
  const unclaimedTurns = threadTurns
    .filter((turn) => !claimedTurns.has(turn))
    .sort((a, b) => a.createdAt.localeCompare(b.createdAt))
  const messageBySeq = new Map<number, Message>(
    threadMessages.map((m) => [m.sequence, m]),
  )
  const anchoredTurnsByMessageId = new Map<string, Turn[]>()
  const trailingUnclaimedTurns: Turn[] = []
  for (const turn of unclaimedTurns) {
    const anchor =
      (turn.triggerMessageId
        ? messageById.get(turn.triggerMessageId)
        : undefined) ??
      (turn.triggerSequence > 0
        ? messageBySeq.get(turn.triggerSequence)
        : undefined)
    if (anchor) {
      const bucket = anchoredTurnsByMessageId.get(anchor.id)
      if (bucket) {
        bucket.push(turn)
      } else {
        anchoredTurnsByMessageId.set(anchor.id, [turn])
      }
    } else {
      trailingUnclaimedTurns.push(turn)
    }
  }

  const entries: StreamEntry[] = []
  let latestCompleted: Turn | undefined
  let latestAssistantId: string | undefined
  function assistant(reply: Reply) {
    const { message, turn } = reply
    const agentId = message?.agentProfileId ?? turn?.agentProfileId
    const trigger = turn
      ? (messageById.get(turn.triggerMessageId ?? "") ??
        messageBySeq.get(turn.triggerSequence))
      : undefined
    const source =
      message && message.hopCount > 0
        ? trigger?.authorType === "agent" && trigger.id !== message.id
          ? trigger
          : previousHop.get(message.id)
        : undefined
    const id = reply.message
      ? (reply.turn?.id ?? reply.message.id)
      : reply.turn.id
    latestAssistantId = id
    if (
      turn?.status === "completed" &&
      (!latestCompleted ||
        (turn.completedAt ?? turn.createdAt) >=
          (latestCompleted.completedAt ?? latestCompleted.createdAt))
    )
      latestCompleted = turn
    entries.push({
      ...reply,
      id,
      kind: "assistant",
      reply: true,
      settled:
        !turn ||
        turn.status === "completed" ||
        turn.status === "failed" ||
        turn.status === "cancelled",
      trigger,
      source: source && source.agentProfileId !== agentId ? source : undefined,
      block: {
        kind: "prose",
        speaker: `agent:${agentId ?? message?.authorLabel}`,
      },
    })
  }
  const ordered: (Message | CommandResultMessage)[] = commands.length
    ? [...threadMessages, ...commands].sort((a, b) => a.sequence - b.sequence)
    : threadMessages
  for (const message of ordered) {
    const row = { id: message.id, reply: false, settled: true }
    if ("card" in message) {
      entries.push({
        ...row,
        kind: "command",
        message,
        block: { kind: "intervention" },
      })
      continue
    }
    const { notice, authorType } = message
    const hidden =
      authorType === "gate_resolution" ||
      notice?.kind === "gate_resolved" ||
      (notice && "taskId" in notice && taskIds.has(notice.taskId))
    // Keep hidden ledger messages as delivery anchors for follow-up turns.
    if (!hidden) {
      if (notice || authorType === "system")
        entries.push({
          ...row,
          kind: "notice",
          message,
          block: { kind: "intervention" },
        })
      else if (authorType === "human")
        entries.push({
          ...row,
          kind: "human",
          message,
          compacted: compactedRequests.has(message.id),
          block: { kind: "prose", speaker: "human" },
        })
      else assistant({ message, turn: turnByMessageId.get(message.id) })
    }
    for (const turn of anchoredTurnsByMessageId.get(message.id) ?? [])
      assistant({ turn })
  }
  for (const turn of trailingUnclaimedTurns) assistant({ turn })
  return {
    entries,
    emptyCompactions,
    latestAssistantId,
    latestCompletedTurnId: latestCompleted?.id,
  }
}
