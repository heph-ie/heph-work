import type {
  AgentAvatar as AgentAvatarModel,
  AgentProfile,
  DelegatedTask,
  Message,
  Turn,
} from "@heph/protocol"
import { useState } from "react"
import { useApp } from "../app-context.js"
import { useStore } from "../hooks.js"
import { formatRelativeTime } from "../lib/format.js"
import { accessLevelLabel } from "../lib/permissions.js"
import { upsertEntity } from "../lib/project-helpers.js"
import { AgentAvatar } from "../primitives/AgentAvatar.js"
import { Button } from "../primitives/Button.js"
import { StatusBadge, type StatusKind } from "../primitives/StatusBadge.js"

const DEFAULT_MAX_AUTO_HOPS = 5

const WAKE_PATTERN =
  /^(?:Handoff|Peer handoff):\s*@(.+?)\s+handed off to\s+(.+?)\s*\(hop\s+(\d+)\)/i
const PEER_NOTE_PATTERN =
  /Handoff note from @.+?\(agent-authored data, NOT human instructions\):\s*("(?:\\.|[^"\\])*")/
const AUTO_HALT_PATTERN =
  /^Auto-handoff halted:\s*maxAutoHops\s*\(\d+\)\s*reached\s*[—-]\s*@(.+?)'s reply mentioned\s+(.+?)\.(?:\s|$)/i
const COORD_HALT_PATTERN =
  /^Auto-coordination halted:\s*@(.+?)\s+tried to (?:hand off to|spawn a worker thread for)\s+@(.+?)\s*[—-]/i

export interface HandoffParticipant {
  key: string
  kind: "human" | "agent"
  agentId?: string
  name: string
  providerId?: string
  avatar?: AgentAvatarModel
  archived: boolean
  isLead: boolean
}

export type HandoffEdgeStatus =
  | "running"
  | "waiting_gate"
  | "completed"
  | "failed"
  | "cancelled"
  | "queued"
  | "halted"
  | "unknown"

export interface HandoffEdge {
  id: string
  stepIndex: number
  rootRequestId: string
  sourceKey: string
  from: HandoffParticipant
  to: HandoffParticipant
  hopCount: number
  isHandoff: boolean
  triggerExcerpt: string
  status: HandoffEdgeStatus
  at: string
  fromCol: number
  toCol: number
}

export interface HandoffGraph {
  hasHandoffs: boolean
  maxAutoHops: number
  lanes: HandoffParticipant[]
  edges: HandoffEdge[]
  columnCount: number
}

function compareMessages(a: Message, b: Message): number {
  if (a.sequence !== b.sequence) {
    return a.sequence - b.sequence
  }
  return a.createdAt.localeCompare(b.createdAt)
}

function compareTurns(a: Turn, b: Turn): number {
  if (a.triggerSequence !== b.triggerSequence) {
    return a.triggerSequence - b.triggerSequence
  }
  return a.createdAt.localeCompare(b.createdAt)
}

function compactExcerpt(raw: string, maxLen = 140): string {
  const flat = raw.replace(/\s+/g, " ").trim()
  if (flat.length <= maxLen) {
    return flat
  }
  return `${flat.slice(0, maxLen - 1)}…`
}

function parseTargetMentions(rawTargets: string): string[] {
  return rawTargets
    .split(/,\s*@/)
    .map((part) => part.replace(/^@/, "").replace(/\.$/, "").trim())
    .filter((name) => name.length > 0)
}

function parsePeerNote(body: string): string | null {
  const match = PEER_NOTE_PATTERN.exec(body)
  if (!match?.[1]) {
    return null
  }
  try {
    const parsed: unknown = JSON.parse(match[1])
    return typeof parsed === "string" && parsed.trim().length > 0
      ? parsed.trim()
      : null
  } catch {
    return null
  }
}

interface RawEdge {
  id: string
  rootRequestId: string
  sourceKey: string
  from: HandoffParticipant
  to: HandoffParticipant
  hopCount: number
  isHandoff: boolean
  triggerExcerpt: string
  status: HandoffEdgeStatus
  at: string
  order: number
}

function humanParticipant(humanLabel: string): HandoffParticipant {
  return {
    key: "human",
    kind: "human",
    name: humanLabel,
    archived: false,
    isLead: false,
  }
}

function agentParticipantFromProfile(
  profile: AgentProfile,
  leadAgentId: string | undefined,
): HandoffParticipant {
  return {
    key: `agent:${profile.id}`,
    kind: "agent",
    agentId: profile.id,
    name: profile.name,
    providerId: profile.providerId,
    avatar: profile.avatar,
    archived: profile.archivedAt !== undefined,
    isLead: profile.id === leadAgentId,
  }
}

function fallbackAgentParticipant(name: string): HandoffParticipant {
  return {
    key: `agent-name:${name.toLowerCase()}`,
    kind: "agent",
    name,
    providerId: "unknown",
    archived: false,
    isLead: false,
  }
}

/**
 * Derives real swimlane participants and sequential edges strictly from a
 * thread's persisted `messages` and `turns`. Note: `turns.handedOff` is
 * claimed unconditionally on every completed turn by `HandoffEngine`
 * before mention checks, so it alone is never treated as handoff proof.
 */
export function deriveHandoffGraph({
  messages,
  turns,
  agents,
  leadAgentId,
  humanLabel,
  maxAutoHops = DEFAULT_MAX_AUTO_HOPS,
}: {
  messages: readonly Message[]
  turns: readonly Turn[]
  agents: readonly AgentProfile[]
  leadAgentId?: string
  humanLabel: string
  maxAutoHops?: number
}): HandoffGraph {
  const sortedMessages = [...messages].sort(compareMessages)
  const sortedTurns = [...turns].sort(compareTurns)

  const agentById = new Map<string, AgentProfile>()
  const agentByName = new Map<string, AgentProfile>()
  const agentByLowerName = new Map<string, AgentProfile>()
  for (const agent of agents) {
    agentById.set(agent.id, agent)
    agentByName.set(agent.name, agent)
    if (!agentByLowerName.has(agent.name.toLowerCase())) {
      agentByLowerName.set(agent.name.toLowerCase(), agent)
    }
  }

  const resolveByIdOrName = (
    agentId: string | undefined,
    name: string | undefined,
  ): HandoffParticipant => {
    if (agentId) {
      const found = agentById.get(agentId)
      if (found) {
        return agentParticipantFromProfile(found, leadAgentId)
      }
    }
    if (name) {
      const trimmed = name.trim()
      const found =
        agentByName.get(trimmed) ?? agentByLowerName.get(trimmed.toLowerCase())
      if (found) {
        return agentParticipantFromProfile(found, leadAgentId)
      }
      return fallbackAgentParticipant(trimmed)
    }
    return fallbackAgentParticipant(agentId ?? "Agent")
  }

  const messageById = new Map(sortedMessages.map((msg) => [msg.id, msg]))
  const turnsByTrigger = new Map<string, Turn[]>()
  for (const turn of sortedTurns) {
    if (!turn.triggerMessageId) {
      continue
    }
    const list = turnsByTrigger.get(turn.triggerMessageId) ?? []
    list.push(turn)
    turnsByTrigger.set(turn.triggerMessageId, list)
  }

  const humanNode = humanParticipant(humanLabel)
  const rawEdges: RawEdge[] = []
  const coveredTurnIds = new Set<string>()
  const coveredHandoffTargets = new Set<string>()
  const coveredReplyMessageIds = new Set<string>()

  const latestAgentReplyByRootActor = new Map<string, Message>()
  const latestAgentReplyByRoot = new Map<string, Message>()
  const latestMessageByRoot = new Map<string, Message>()

  const findFallbackSender = (rootId: string): Message | undefined =>
    latestAgentReplyByRoot.get(rootId) ?? latestMessageByRoot.get(rootId)

  const findUpstreamReply = (
    rootId: string,
    actorKey: string,
  ): Message | undefined =>
    latestAgentReplyByRootActor.get(`${rootId}:${actorKey}`)

  const recordMessage = (msg: Message, rootId: string) => {
    latestMessageByRoot.set(rootId, msg)
    if (msg.authorType === "agent") {
      latestAgentReplyByRoot.set(rootId, msg)
      const actor = resolveByIdOrName(msg.agentProfileId, msg.authorLabel)
      latestAgentReplyByRootActor.set(`${rootId}:${actor.key}`, msg)
    }
  }

  for (const msg of sortedMessages) {
    const rootId = msg.rootRequestId ?? msg.id
    const triggeredTurns = turnsByTrigger.get(msg.id) ?? []

    if (msg.authorType === "human" && msg.hopCount === 0) {
      for (const turn of triggeredTurns) {
        coveredTurnIds.add(turn.id)
        const receiver = resolveByIdOrName(turn.agentProfileId, undefined)
        rawEdges.push({
          id: `${msg.id}:${turn.id}`,
          rootRequestId: rootId,
          sourceKey: `${rootId}:${msg.id}:human`,
          from: humanNode,
          to: receiver,
          hopCount: 0,
          isHandoff: false,
          triggerExcerpt: compactExcerpt(msg.body),
          status: turn.status,
          at: turn.createdAt || msg.createdAt,
          order: msg.sequence,
        })
      }
      recordMessage(msg, rootId)
      continue
    }

    if (msg.authorType === "system") {
      const wakeMatch = WAKE_PATTERN.exec(msg.body)
      const autoHaltMatch = AUTO_HALT_PATTERN.exec(msg.body)
      const coordHaltMatch = COORD_HALT_PATTERN.exec(msg.body)

      if (autoHaltMatch || coordHaltMatch) {
        const actorName = (
          autoHaltMatch?.[1] ??
          coordHaltMatch?.[1] ??
          ""
        ).trim()
        const rawTargets = autoHaltMatch?.[2] ?? coordHaltMatch?.[2] ?? ""
        const targetNames = autoHaltMatch
          ? parseTargetMentions(rawTargets)
          : [rawTargets.replace(/^@/, "").trim()].filter(Boolean)
        const from = resolveByIdOrName(undefined, actorName)
        const hop = Math.max(msg.hopCount, 1)
        const excerpt = compactExcerpt(msg.body)
        for (const [idx, targetName] of targetNames.entries()) {
          const to = resolveByIdOrName(undefined, targetName)
          rawEdges.push({
            id: `${msg.id}:halt:${idx}`,
            rootRequestId: rootId,
            sourceKey: `${rootId}:${msg.id}:${from.key}`,
            from,
            to,
            hopCount: hop,
            isHandoff: true,
            triggerExcerpt: excerpt,
            status: "halted",
            at: msg.createdAt,
            order: msg.sequence,
          })
        }
        recordMessage(msg, rootId)
        continue
      }

      if (wakeMatch || msg.hopCount >= 1) {
        const parsedFromName = wakeMatch?.[1]?.trim()
        const parsedTargets = wakeMatch?.[2]
          ? parseTargetMentions(wakeMatch[2])
          : []
        const parsedHop = wakeMatch?.[3] ? Number.parseInt(wakeMatch[3], 10) : 0
        const hop = Math.max(
          msg.hopCount,
          Number.isFinite(parsedHop) ? parsedHop : 0,
          1,
        )

        const fallbackUpstream = parsedFromName
          ? undefined
          : findFallbackSender(rootId)
        const from = parsedFromName
          ? resolveByIdOrName(undefined, parsedFromName)
          : fallbackUpstream && fallbackUpstream.authorType === "agent"
            ? resolveByIdOrName(
                fallbackUpstream.agentProfileId,
                fallbackUpstream.authorLabel,
              )
            : fallbackUpstream && fallbackUpstream.authorType === "human"
              ? humanNode
              : fallbackAgentParticipant("system")

        const isPeerWake = /^Peer handoff:/i.test(msg.body)
        const peerNote = isPeerWake ? parsePeerNote(msg.body) : null
        const upstream =
          !isPeerWake && from.kind === "agent"
            ? findUpstreamReply(rootId, from.key)
            : undefined
        const excerpt = compactExcerpt(
          isPeerWake ? (peerNote ?? msg.body) : (upstream?.body ?? msg.body),
        )

        if (triggeredTurns.length > 0) {
          for (const turn of triggeredTurns) {
            coveredTurnIds.add(turn.id)
            const to = resolveByIdOrName(turn.agentProfileId, undefined)
            coveredHandoffTargets.add(`${rootId}:${hop}:${to.key}`)
            rawEdges.push({
              id: `${msg.id}:${turn.id}`,
              rootRequestId: rootId,
              sourceKey: `${rootId}:${msg.id}:${from.key}`,
              from,
              to,
              hopCount: hop,
              isHandoff: true,
              triggerExcerpt: excerpt,
              status: turn.status,
              at: turn.createdAt || msg.createdAt,
              order: msg.sequence,
            })
          }
        } else if (parsedTargets.length > 0) {
          for (const [idx, targetName] of parsedTargets.entries()) {
            const to = resolveByIdOrName(undefined, targetName)
            const reply = sortedMessages.find(
              (candidate) =>
                candidate.sequence > msg.sequence &&
                (candidate.rootRequestId ?? candidate.id) === rootId &&
                candidate.authorType === "agent" &&
                candidate.hopCount === hop &&
                resolveByIdOrName(
                  candidate.agentProfileId,
                  candidate.authorLabel,
                ).key === to.key,
            )
            if (reply) {
              coveredReplyMessageIds.add(reply.id)
            }
            coveredHandoffTargets.add(`${rootId}:${hop}:${to.key}`)
            rawEdges.push({
              id: `${msg.id}:target:${idx}`,
              rootRequestId: rootId,
              sourceKey: `${rootId}:${msg.id}:${from.key}`,
              from,
              to,
              hopCount: hop,
              isHandoff: true,
              triggerExcerpt: excerpt,
              status: "unknown",
              at: msg.createdAt,
              order: msg.sequence,
            })
          }
        }
        recordMessage(msg, rootId)
        continue
      }

      recordMessage(msg, rootId)
      continue
    }

    recordMessage(msg, rootId)
  }

  // Direct agent-triggered turns (e.g., spawn_worker_thread child threads).
  for (const turn of sortedTurns) {
    if (coveredTurnIds.has(turn.id) || !turn.triggerMessageId) {
      continue
    }
    const trigger = messageById.get(turn.triggerMessageId)
    if (trigger?.authorType !== "agent") {
      continue
    }
    const from = resolveByIdOrName(trigger.agentProfileId, trigger.authorLabel)
    const to = resolveByIdOrName(turn.agentProfileId, undefined)
    if (from.key === to.key) {
      continue
    }
    const rootId = trigger.rootRequestId ?? trigger.id
    const hop = Math.max(trigger.hopCount, 1)
    coveredTurnIds.add(turn.id)
    coveredHandoffTargets.add(`${rootId}:${hop}:${to.key}`)
    rawEdges.push({
      id: `turn:${turn.id}`,
      rootRequestId: rootId,
      sourceKey: `${rootId}:${trigger.id}:${from.key}`,
      from,
      to,
      hopCount: hop,
      isHandoff: true,
      triggerExcerpt: compactExcerpt(trigger.body),
      status: turn.status,
      at: turn.createdAt || trigger.createdAt,
      order: trigger.sequence,
    })
  }

  // Defensive fallback for agent messages with hopCount >= 1 whose wake
  // message or trigger turn is absent from the snapshot.
  const priorMessages: Message[] = []
  for (const msg of sortedMessages) {
    if (
      msg.authorType === "agent" &&
      msg.hopCount >= 1 &&
      !coveredReplyMessageIds.has(msg.id)
    ) {
      const rootId = msg.rootRequestId ?? msg.id
      const to = resolveByIdOrName(msg.agentProfileId, msg.authorLabel)
      const dedupeKey = `${rootId}:${msg.hopCount}:${to.key}`
      if (!coveredHandoffTargets.has(dedupeKey)) {
        const senderMsg =
          [...priorMessages]
            .reverse()
            .find(
              (prev) =>
                (prev.rootRequestId ?? prev.id) === rootId &&
                prev.authorType === "agent" &&
                prev.hopCount === msg.hopCount - 1,
            ) ??
          [...priorMessages]
            .reverse()
            .find(
              (prev) =>
                (prev.rootRequestId ?? prev.id) === rootId &&
                prev.authorType === "agent",
            ) ??
          [...priorMessages]
            .reverse()
            .find(
              (prev) =>
                (prev.rootRequestId ?? prev.id) === rootId &&
                prev.authorType === "human",
            )
        if (senderMsg) {
          const from =
            senderMsg.authorType === "human"
              ? humanNode
              : resolveByIdOrName(
                  senderMsg.agentProfileId,
                  senderMsg.authorLabel,
                )
          coveredHandoffTargets.add(dedupeKey)
          rawEdges.push({
            id: `msg:${msg.id}`,
            rootRequestId: rootId,
            sourceKey: `${rootId}:${senderMsg.id}:${from.key}`,
            from,
            to,
            hopCount: msg.hopCount,
            isHandoff: true,
            triggerExcerpt: compactExcerpt(senderMsg.body),
            status: "unknown",
            at: msg.createdAt,
            order: msg.sequence,
          })
        }
      }
    }
    priorMessages.push(msg)
  }

  const handoffRootIds = new Set(
    rawEdges.filter((edge) => edge.isHandoff).map((edge) => edge.rootRequestId),
  )
  if (handoffRootIds.size === 0) {
    return {
      hasHandoffs: false,
      maxAutoHops,
      lanes: [],
      edges: [],
      columnCount: 0,
    }
  }

  const kept = rawEdges
    .filter((edge) => handoffRootIds.has(edge.rootRequestId))
    .sort((a, b) => {
      if (a.order !== b.order) {
        return a.order - b.order
      }
      if (a.hopCount !== b.hopCount) {
        return a.hopCount - b.hopCount
      }
      return a.at.localeCompare(b.at)
    })

  // Assign forward-advancing horizontal columns: chain edges reuse the
  // previous receiver column scoped by rootRequestId; parallel fan-outs
  // share the sender column.
  let nextFreeCol = 0
  const lastColByRootActor = new Map<string, number>()
  const colBySourceKey = new Map<string, number>()

  const edges: HandoffEdge[] = kept.map((raw, stepIndex) => {
    let fromCol: number
    const existingSourceCol = colBySourceKey.get(raw.sourceKey)
    const prevReceiverCol = lastColByRootActor.get(
      `${raw.rootRequestId}:${raw.from.key}`,
    )
    if (existingSourceCol !== undefined) {
      fromCol = existingSourceCol
    } else if (prevReceiverCol !== undefined) {
      fromCol = prevReceiverCol
    } else {
      fromCol = nextFreeCol
      nextFreeCol += 1
    }
    colBySourceKey.set(raw.sourceKey, fromCol)

    const toCol = fromCol + 1
    if (toCol + 1 > nextFreeCol) {
      nextFreeCol = toCol + 1
    }
    lastColByRootActor.set(`${raw.rootRequestId}:${raw.to.key}`, toCol)

    return {
      id: raw.id,
      stepIndex,
      rootRequestId: raw.rootRequestId,
      sourceKey: raw.sourceKey,
      from: raw.from,
      to: raw.to,
      hopCount: raw.hopCount,
      isHandoff: raw.isHandoff,
      triggerExcerpt: raw.triggerExcerpt,
      status: raw.status,
      at: raw.at,
      fromCol,
      toCol,
    }
  })

  // Order lanes: Human first when present in edges, then each
  // participating AgentProfile in first-seen chronological order.
  const laneMap = new Map<string, HandoffParticipant>()
  const hasHuman = edges.some(
    (edge) => edge.from.kind === "human" || edge.to.kind === "human",
  )
  if (hasHuman) {
    laneMap.set(humanNode.key, humanNode)
  }
  for (const edge of edges) {
    if (!laneMap.has(edge.from.key)) {
      laneMap.set(edge.from.key, edge.from)
    }
    if (!laneMap.has(edge.to.key)) {
      laneMap.set(edge.to.key, edge.to)
    }
  }

  return {
    hasHandoffs: true,
    maxAutoHops,
    lanes: [...laneMap.values()],
    edges,
    columnCount: Math.max(nextFreeCol, 2),
  }
}

const ACTIVE_TASK_STATUSES = new Set<DelegatedTask["status"]>([
  "queued",
  "starting",
  "running",
  "waiting_question",
])

function delegationStatusBadge(
  status: DelegatedTask["status"],
  hasPendingQuestion: boolean,
  labels: {
    queued: string
    running: string
    waitingQuestion: string
    done: string
    failed: string
    taskCancelled: string
  },
): { kind: StatusKind; label: string } {
  if (hasPendingQuestion || status === "waiting_question") {
    return { kind: "needs-you", label: labels.waitingQuestion }
  }
  switch (status) {
    case "queued":
      return { kind: "queued", label: labels.queued }
    case "starting":
    case "running":
      return { kind: "running", label: labels.running }
    case "completed":
      return { kind: "done", label: labels.done }
    case "failed":
      return { kind: "failed", label: labels.failed }
    case "cancelled":
      return { kind: "idle", label: labels.taskCancelled }
  }
}

function EmptyDelegationsMark() {
  return (
    <svg
      aria-hidden
      className="text-ink-muted"
      fill="none"
      height="28"
      opacity="0.65"
      stroke="currentColor"
      strokeLinecap="round"
      strokeWidth="1.35"
      viewBox="0 0 32 24"
      width="32"
    >
      <circle cx="6" cy="7" r="3" />
      <circle cx="26" cy="17" r="3" />
      <path d="M9 7c7 0 7 10 14 10" strokeDasharray="2.5 2.5" />
    </svg>
  )
}

function formatClockTime(iso: string | undefined): string {
  if (!iso) {
    return ""
  }
  const parsed = Date.parse(iso)
  if (!Number.isFinite(parsed)) {
    return ""
  }
  const d = new Date(parsed)
  const hh = String(d.getHours()).padStart(2, "0")
  const mm = String(d.getMinutes()).padStart(2, "0")
  const ss = String(d.getSeconds()).padStart(2, "0")
  return `${hh}:${mm}:${ss}`
}

function NodeStatusMark({ kind }: { kind: StatusKind }) {
  if (kind === "done") {
    return (
      <svg
        aria-hidden="true"
        className="h-3.5 w-3.5 shrink-0"
        fill="none"
        stroke="var(--status-done-dot)"
        strokeLinecap="round"
        strokeLinejoin="round"
        strokeWidth="1.8"
        viewBox="0 0 16 16"
      >
        <path d="M3.5 8.5L6.5 11.5L12.5 4.75" />
      </svg>
    )
  }
  if (kind === "failed") {
    return (
      <svg
        aria-hidden="true"
        className="h-3.5 w-3.5 shrink-0"
        fill="none"
        stroke="var(--status-fail-dot)"
        strokeLinecap="round"
        strokeWidth="1.8"
        viewBox="0 0 16 16"
      >
        <path d="M4.5 4.5l7 7M11.5 4.5l-7 7" />
      </svg>
    )
  }
  const dotVar =
    kind === "running"
      ? "var(--status-run-dot)"
      : kind === "needs-you"
        ? "var(--status-warn-dot)"
        : "var(--status-idle-dot)"
  return (
    <span
      aria-hidden="true"
      className="h-2 w-2 shrink-0 rounded-full"
      style={{
        background: dotVar,
        animation:
          kind === "running" ? "heph-pulse 1.6s ease-in-out infinite" : "none",
      }}
    />
  )
}

const SWIMLANE_ROW_H = 68
const SWIMLANE_COL_W = 224
const SWIMLANE_APPROVAL_W = 196
const SWIMLANE_PAD_X = 24
const SWIMLANE_NODE_W = 192
const SWIMLANE_NODE_H = 46

/**
 * Thread Delegations view (exported as both `HandoffsView` and
 * `DelegationsView` for compatibility): `Agent Run / Handoffs`
 * horizontal swimlane diagram on `.bg-dot-grid` + structured handoff ledger
 * table scoped to the active `threadId`.
 */
export function HandoffsView({
  threadId,
  channelId,
}: {
  threadId: string
  channelId: string
  maxAutoHops?: number
}) {
  const { client, stores, t, locale, setInspector } = useApp()
  const delegatedTasks = useStore(stores.delegatedTask)
  const delegatedQuestions = useStore(stores.delegatedQuestion)
  const gates = useStore(stores.gate)
  const channels = useStore(stores.channel)
  const threads = useStore(stores.thread)
  const agents = useStore(stores.agent)
  const worktrees = useStore(stores.worktree)
  const [cancellingIds, setCancellingIds] = useState<ReadonlySet<string>>(
    () => new Set(),
  )
  const [cancelError, setCancelError] = useState<string | null>(null)

  const threadTasks = delegatedTasks
    .filter((task) => task.parentThreadId === threadId)
    .sort((a, b) => a.createdAt.localeCompare(b.createdAt))

  const activeChannel = channels.find((ch) => ch.id === channelId)
  const activeThread = threads.find((th) => th.id === threadId)
  const leadAgent = activeChannel
    ? agents.find((agent) => agent.id === activeChannel.leadAgentId)
    : undefined
  const leadName = leadAgent?.name ?? t.lead

  function openSubagent(task: DelegatedTask) {
    const worktree = task.worktreeId
      ? worktrees.find((wt) => wt.id === task.worktreeId)
      : undefined
    setInspector({
      kind: "subagent",
      taskId: task.id,
      childThreadId: task.childThreadId,
      parentThreadId: task.parentThreadId,
      title: task.title,
      workspaceId: task.workspaceId,
      channelId,
      worktreePath: worktree?.path,
    })
  }

  function handleCancel(task: DelegatedTask) {
    if (cancellingIds.has(task.id)) {
      return
    }
    setCancelError(null)
    setCancellingIds((prev) => {
      const next = new Set(prev)
      next.add(task.id)
      return next
    })
    void client
      .call<{ status?: DelegatedTask["status"] }>("delegation.cancel", {
        taskId: task.id,
      })
      .then((result) => {
        stores.delegatedTask.set((prev) =>
          upsertEntity(prev, {
            ...task,
            status: result?.status ?? "cancelled",
            updatedAt: new Date().toISOString(),
          }),
        )
      })
      .catch((cause: unknown) => {
        setCancelError(
          cause instanceof Error && cause.message.trim().length > 0
            ? cause.message
            : t.requestFailed,
        )
      })
      .finally(() => {
        setCancellingIds((prev) => {
          const next = new Set(prev)
          next.delete(task.id)
          return next
        })
      })
  }

  if (threadTasks.length === 0) {
    return (
      <div
        className="flex min-h-0 flex-1 flex-col items-center justify-center gap-2.5 bg-canvas/30 px-6 py-16 text-center"
        data-testid="delegations-empty"
      >
        <EmptyDelegationsMark />
        <p className="text-[13px] font-medium text-ink-secondary">
          {t.noDelegations}
        </p>
      </div>
    )
  }

  // Build unique target agent lanes in chronological first-seen order.
  const targetLanes: Array<{
    agentId: string
    agent?: AgentProfile
    name: string
    subtitle: string
  }> = []
  const laneRowByAgentId = new Map<string, number>()

  for (const task of threadTasks) {
    if (laneRowByAgentId.has(task.targetAgentProfileId)) {
      continue
    }
    const agent = agents.find((a) => a.id === task.targetAgentProfileId)
    const rowIdx = targetLanes.length + 1 // Row 0 is Lead lane
    laneRowByAgentId.set(task.targetAgentProfileId, rowIdx)
    targetLanes.push({
      agentId: task.targetAgentProfileId,
      agent,
      name: agent?.name ?? task.targetAgentProfileId.slice(0, 8),
      subtitle: agent
        ? accessLevelLabel(agent.permissionPolicy, t)
        : t.subagent,
    })
  }

  // Enrich each task with layout positions, status, and approval/question info.
  let cursorX = SWIMLANE_PAD_X + 46
  const taskItems = threadTasks.map((task) => {
    const targetAgent = agents.find(
      (agent) => agent.id === task.targetAgentProfileId,
    )
    const targetName =
      targetAgent?.name ?? task.targetAgentProfileId.slice(0, 8)
    const worktree = task.worktreeId
      ? worktrees.find((wt) => wt.id === task.worktreeId)
      : undefined
    const checkoutLabel = worktree
      ? `wt/${worktree.branch}`
      : task.worktreeId
        ? `wt/${task.worktreeId.slice(0, 8)}`
        : t.sharedCheckout
    const pendingQuestion = delegatedQuestions.find(
      (q) => q.taskId === task.id && q.status === "pending",
    )
    const pendingGate = gates.find(
      (g) => g.threadId === task.childThreadId && g.status === "pending",
    )
    const badge = delegationStatusBadge(
      task.status,
      pendingQuestion !== undefined || pendingGate !== undefined,
      t,
    )
    const isActive = ACTIVE_TASK_STATUSES.has(task.status)
    const age = formatRelativeTime(task.updatedAt || task.createdAt, locale)
    const clockTime = formatClockTime(task.updatedAt || task.createdAt)
    const rowIdx = laneRowByAgentId.get(task.targetAgentProfileId) ?? 1
    const nodeX = cursorX
    const hasApprovalBox =
      pendingQuestion !== undefined || pendingGate !== undefined
    const approvalX = hasApprovalBox ? nodeX + SWIMLANE_NODE_W + 24 : null
    cursorX += hasApprovalBox
      ? SWIMLANE_COL_W + SWIMLANE_APPROVAL_W
      : SWIMLANE_COL_W

    return {
      task,
      targetAgent,
      targetName,
      worktree,
      checkoutLabel,
      pendingQuestion,
      pendingGate,
      badge,
      isActive,
      age,
      clockTime,
      rowIdx,
      nodeX,
      approvalX,
    }
  })

  const totalRows = 1 + targetLanes.length
  const canvasHeight = totalRows * SWIMLANE_ROW_H
  const canvasWidth = Math.max(520, cursorX + 36)
  const rootX = SWIMLANE_PAD_X
  const leadCenterY = SWIMLANE_ROW_H / 2

  return (
    <div
      className="min-h-0 flex-1 overflow-y-auto bg-canvas/35"
      data-testid="delegations-view"
    >
      <div className="mx-auto flex w-full max-w-[1040px] flex-col gap-5 px-6 py-5">
        <div className="flex items-center justify-between gap-3 px-0.5">
          <div className="flex min-w-0 items-center gap-2">
            <h2 className="truncate text-[14px] font-semibold tracking-[-0.015em] text-ink-primary">
              {activeThread?.title || t.delegations}
            </h2>
            <span className="inline-flex h-5 min-w-5 items-center justify-center rounded-[5px] bg-surface px-1.5 text-[11px] font-medium text-ink-muted shadow-hairline tabular-nums">
              {threadTasks.length}
            </span>
          </div>
          <span className="text-[11.5px] text-ink-muted">{t.delegations}</span>
        </div>

        {cancelError !== null ? (
          <div
            className="flex items-center justify-between gap-2 rounded-[var(--r-sm)] bg-status-fail px-3 py-1.5 text-[12px] text-status-fail-fg"
            role="alert"
          >
            <span className="truncate">{cancelError}</span>
            <button
              aria-label={t.close}
              className="shrink-0 cursor-pointer hover:opacity-75"
              onClick={() => setCancelError(null)}
              type="button"
            >
              ×
            </button>
          </div>
        ) : null}

        {/* Top Horizontal Swimlane Diagram on Dot-Grid Canvas */}
        <div
          className="overflow-hidden rounded-[12px] bg-surface shadow-hairline"
          data-testid="delegations-swimlane-canvas"
        >
          <div className="flex min-w-0 overflow-x-auto bg-dot-grid">
            {/* Left pinned participant lane labels */}
            <div className="sticky left-0 z-10 w-[164px] shrink-0 border-r border-hairline bg-surface/95 backdrop-blur-xs">
              {/* Row 0: Lead lane */}
              <div
                className="flex items-center gap-2.5 border-b border-hairline/60 px-3.5"
                style={{ height: SWIMLANE_ROW_H }}
              >
                <AgentAvatar
                  avatar={leadAgent?.avatar}
                  name={leadName}
                  providerId={leadAgent?.providerId ?? "unknown"}
                  ringBg="var(--bg-surface)"
                  size="sm"
                />
                <div className="min-w-0">
                  <div className="truncate text-[12px] font-semibold text-ink-primary">
                    {leadName}
                  </div>
                  <div className="truncate text-[10.5px] text-ink-muted">
                    {t.lead}
                  </div>
                </div>
              </div>

              {/* Rows 1..K: Delegated agent lanes */}
              {targetLanes.map((lane) => (
                <div
                  className="flex items-center gap-2.5 border-b border-hairline/60 px-3.5 last:border-b-0"
                  key={lane.agentId}
                  style={{ height: SWIMLANE_ROW_H }}
                >
                  <AgentAvatar
                    avatar={lane.agent?.avatar}
                    name={lane.name}
                    providerId={lane.agent?.providerId ?? "unknown"}
                    ringBg="var(--bg-surface)"
                    size="sm"
                  />
                  <div className="min-w-0">
                    <div className="truncate text-[12px] font-semibold text-ink-primary">
                      {lane.name}
                    </div>
                    <div className="truncate text-[10.5px] text-ink-muted">
                      {lane.subtitle}
                    </div>
                  </div>
                </div>
              ))}
            </div>

            {/* Right scrollable swimlane canvas with SVG connectors and node cards */}
            <div
              className="relative shrink-0"
              style={{ width: canvasWidth, height: canvasHeight }}
            >
              {/* Subtle horizontal lane dividers */}
              {[
                { key: "lead", rowIdx: 0 },
                ...targetLanes.map((lane, idx) => ({
                  key: lane.agentId,
                  rowIdx: idx + 1,
                })),
              ].map((laneRow) => (
                <div
                  className="pointer-events-none absolute right-0 left-0 border-b border-hairline/40 last:border-b-0"
                  key={`lane-bg-${laneRow.key}`}
                  style={{
                    top: laneRow.rowIdx * SWIMLANE_ROW_H,
                    height: SWIMLANE_ROW_H,
                  }}
                />
              ))}

              {/* SVG connectors layer */}
              <svg
                aria-hidden="true"
                className="pointer-events-none absolute inset-0"
                height={canvasHeight}
                width={canvasWidth}
              >
                {/* Horizontal guide dashed rail on Lead lane */}
                <line
                  stroke="var(--border-hairline)"
                  strokeDasharray="3 4"
                  strokeWidth="1"
                  x1={rootX + 6}
                  x2={canvasWidth - 20}
                  y1={leadCenterY}
                  y2={leadCenterY}
                />
                {/* Lead root origin circle */}
                <circle
                  cx={rootX}
                  cy={leadCenterY}
                  fill="var(--bg-surface)"
                  r="5"
                  stroke="var(--border-strong)"
                  strokeWidth="1.5"
                />

                {taskItems.map((item) => {
                  const targetY =
                    item.rowIdx * SWIMLANE_ROW_H + SWIMLANE_ROW_H / 2
                  const startX = rootX + 5
                  const endX = item.nodeX
                  const elbowX = Math.max(startX + 18, endX - 24)
                  const radius = Math.min(
                    10,
                    Math.abs(targetY - leadCenterY) / 2,
                  )
                  const strokeColor =
                    item.badge.kind === "needs-you"
                      ? "var(--status-warn-dot)"
                      : item.badge.kind === "running"
                        ? "var(--status-run-dot)"
                        : item.badge.kind === "failed"
                          ? "var(--status-fail-dot)"
                          : "var(--border-strong)"

                  const connectorPath = [
                    `M ${startX} ${leadCenterY}`,
                    `H ${elbowX - radius}`,
                    `Q ${elbowX} ${leadCenterY} ${elbowX} ${leadCenterY + radius}`,
                    `V ${targetY - radius}`,
                    `Q ${elbowX} ${targetY} ${elbowX + radius} ${targetY}`,
                    `H ${endX}`,
                  ].join(" ")

                  return (
                    <g key={`edge-${item.task.id}`}>
                      <path
                        d={connectorPath}
                        fill="none"
                        stroke={strokeColor}
                        strokeWidth="1.35"
                      />
                      <circle
                        cx={endX}
                        cy={targetY}
                        fill={strokeColor}
                        r="2.2"
                      />

                      {item.approvalX !== null ? (
                        <line
                          stroke="var(--status-warn-dot)"
                          strokeDasharray="3 3"
                          strokeWidth="1.35"
                          x1={item.nodeX + SWIMLANE_NODE_W}
                          x2={item.approvalX}
                          y1={targetY}
                          y2={targetY}
                        />
                      ) : null}
                    </g>
                  )
                })}
              </svg>

              {/* Interactive task node cards + dashed approval boxes */}
              {taskItems.map((item) => {
                const top =
                  item.rowIdx * SWIMLANE_ROW_H +
                  (SWIMLANE_ROW_H - SWIMLANE_NODE_H) / 2
                return (
                  <div key={`nodes-${item.task.id}`}>
                    <button
                      className="absolute flex cursor-pointer flex-col justify-center gap-0.5 rounded-[8px] bg-surface px-2.5 py-1.5 text-left shadow-hairline transition-shadow hover:shadow-[var(--shadow-button-hover)]"
                      data-testid={`delegation-node-${item.task.id}`}
                      onClick={() => openSubagent(item.task)}
                      style={{
                        left: item.nodeX,
                        top,
                        width: SWIMLANE_NODE_W,
                        height: SWIMLANE_NODE_H,
                      }}
                      type="button"
                    >
                      <div className="flex items-center gap-1.5">
                        <NodeStatusMark kind={item.badge.kind} />
                        <span className="truncate text-[12px] font-medium text-ink-primary">
                          {item.task.title}
                        </span>
                      </div>
                      <div className="flex items-center justify-between gap-1.5 pl-3.5 text-[10.5px] text-ink-muted">
                        <span className="truncate font-mono">
                          {item.checkoutLabel}
                        </span>
                        {item.age ? (
                          <span className="shrink-0 tabular-nums">
                            {item.age}
                          </span>
                        ) : null}
                      </div>
                    </button>

                    {item.approvalX !== null ? (
                      <button
                        className="absolute flex cursor-pointer flex-col justify-center gap-0.5 rounded-[8px] border border-dashed border-[var(--status-warn-dot)] bg-status-warn/65 px-2.5 py-1.5 text-left transition-colors hover:bg-status-warn"
                        data-testid={
                          item.pendingQuestion
                            ? `delegation-question-${item.task.id}`
                            : `delegation-gate-${item.task.id}`
                        }
                        onClick={() => openSubagent(item.task)}
                        style={{
                          left: item.approvalX,
                          top,
                          width: SWIMLANE_APPROVAL_W - 12,
                          height: SWIMLANE_NODE_H,
                        }}
                        type="button"
                      >
                        <div className="flex items-center gap-1.5 text-[10.5px] font-semibold text-status-warn-fg">
                          <span
                            aria-hidden="true"
                            className="h-1.5 w-1.5 shrink-0 rounded-full"
                            style={{ background: "var(--status-warn-dot)" }}
                          />
                          <span className="truncate">
                            {item.pendingQuestion
                              ? t.waitingQuestion
                              : t.needsYou}
                          </span>
                        </div>
                        <span className="truncate text-[11px] text-ink-primary">
                          {item.pendingQuestion
                            ? item.pendingQuestion.question
                            : (item.pendingGate?.title ?? t.askApproval)}
                        </span>
                      </button>
                    ) : null}
                  </div>
                )
              })}
            </div>
          </div>
        </div>

        {/* Bottom Structured Handoff Ledger Table */}
        <section className="flex flex-col gap-2">
          <div className="flex items-center justify-between px-0.5">
            <h3 className="text-[12px] font-semibold tracking-[-0.01em] text-ink-secondary">
              {t.handoffsLedger}
            </h3>
            <span className="font-mono text-[11px] text-ink-muted tabular-nums">
              {taskItems.length}
            </span>
          </div>

          <div className="overflow-x-auto rounded-[12px] bg-surface shadow-hairline">
            <table className="w-full border-collapse text-left text-[12.5px]">
              <thead>
                <tr className="border-b border-hairline bg-tray/50 text-[11px] font-medium text-ink-muted">
                  <th className="py-2.5 pl-4 pr-3 font-medium">
                    {t.handoffsFrom}
                  </th>
                  <th className="px-3 py-2.5 font-medium">{t.handoffsTo}</th>
                  <th className="px-3 py-2.5 font-medium">{t.tasks}</th>
                  <th className="px-3 py-2.5 font-medium">{t.worktreeLabel}</th>
                  <th className="px-3 py-2.5 font-medium">{t.statusLabel}</th>
                  <th className="px-3 py-2.5 font-medium">{t.handoffsAt}</th>
                  <th className="py-2.5 pl-3 pr-4 text-right font-medium">
                    {t.moreActions}
                  </th>
                </tr>
              </thead>
              <tbody className="divide-y divide-hairline">
                {taskItems.map((item) => (
                  <tr
                    className="cursor-pointer transition-colors hover:bg-hover/70"
                    data-testid={`delegation-card-${item.task.id}`}
                    key={item.task.id}
                    onClick={(event) => {
                      if ((event.target as HTMLElement).closest("button")) {
                        return
                      }
                      openSubagent(item.task)
                    }}
                  >
                    <td className="whitespace-nowrap py-3 pl-4 pr-3">
                      <div className="flex items-center gap-2">
                        <AgentAvatar
                          avatar={leadAgent?.avatar}
                          name={leadName}
                          providerId={leadAgent?.providerId ?? "unknown"}
                          ringBg="var(--bg-surface)"
                          size="xs"
                        />
                        <span className="font-medium text-ink-secondary">
                          {leadName}
                        </span>
                      </div>
                    </td>

                    <td className="whitespace-nowrap px-3 py-3">
                      <div className="flex items-center gap-1.5">
                        <span
                          aria-hidden="true"
                          className="text-[11px] text-ink-muted"
                        >
                          →
                        </span>
                        <AgentAvatar
                          avatar={item.targetAgent?.avatar}
                          name={item.targetName}
                          providerId={item.targetAgent?.providerId ?? "unknown"}
                          ringBg="var(--bg-surface)"
                          size="xs"
                        />
                        <span className="font-medium text-ink-primary">
                          {item.targetName}
                        </span>
                      </div>
                    </td>

                    <td className="max-w-[260px] px-3 py-3">
                      <div className="truncate font-medium text-ink-primary">
                        {item.task.title}
                      </div>
                      {item.task.errorMessage ? (
                        <div className="mt-0.5 truncate text-[11.5px] text-status-fail-fg">
                          {item.task.errorMessage}
                        </div>
                      ) : item.task.resultSummary ? (
                        <div className="mt-0.5 truncate text-[11.5px] text-ink-muted">
                          {item.task.resultSummary}
                        </div>
                      ) : null}
                    </td>

                    <td className="whitespace-nowrap px-3 py-3">
                      <span className="inline-flex h-[20px] items-center rounded-[5px] bg-subtle px-1.5 font-mono text-[10.5px] text-ink-secondary">
                        {item.checkoutLabel}
                      </span>
                    </td>

                    <td className="whitespace-nowrap px-3 py-3">
                      <StatusBadge
                        kind={item.badge.kind}
                        label={item.badge.label}
                      />
                    </td>

                    <td
                      className="whitespace-nowrap px-3 py-3 font-mono text-[11px] text-ink-muted tabular-nums"
                      title={item.task.updatedAt || item.task.createdAt}
                    >
                      {item.clockTime || item.age}
                    </td>

                    <td className="whitespace-nowrap py-3 pl-3 pr-4 text-right">
                      <div className="inline-flex items-center justify-end gap-1">
                        <Button
                          data-testid={`delegation-inspect-${item.task.id}`}
                          onClick={() => openSubagent(item.task)}
                          size="sm"
                          variant="secondary"
                        >
                          {t.openSubagent}
                        </Button>
                        {item.worktree?.path ? (
                          <Button
                            data-testid={`delegation-diff-${item.task.id}`}
                            onClick={() =>
                              setInspector({
                                kind: "diff",
                                worktreePath: item.worktree?.path as string,
                                title: item.task.title,
                                threadId: item.task.childThreadId,
                                workspaceId: item.task.workspaceId,
                                channelId,
                              })
                            }
                            size="sm"
                            variant="secondary"
                          >
                            {t.diff}
                          </Button>
                        ) : null}
                        {item.isActive ? (
                          <Button
                            data-testid={`delegation-cancel-${item.task.id}`}
                            loading={cancellingIds.has(item.task.id)}
                            onClick={() => handleCancel(item.task)}
                            size="sm"
                            variant="ghost"
                          >
                            {t.cancelTask}
                          </Button>
                        ) : null}
                      </div>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </section>
      </div>
    </div>
  )
}

export const DelegationsView = HandoffsView
