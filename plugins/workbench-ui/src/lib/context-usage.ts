import type { AgentProfile, MemberSession, Turn } from "@heph/protocol"
import { useMemo } from "react"
import { useApp } from "../app-context.js"
import { useStore } from "../hooks.js"
import { readIndexedGroup } from "../stores.js"

export interface ContextUsageInfo {
  used: number
  size: number
  modelId?: string
  estimated: boolean
  ratio: number
  percent: number
  tone: "normal" | "warn" | "critical"
}

// Conservative estimates only. An ACP-reported window always wins.
function modelWindow(id?: string) {
  if (!id) return
  if (/\b(claude|sonnet|opus|haiku)\b/i.test(id)) return 200_000
  if (/\b(gemini|antigravity|agy)\b/i.test(id)) return 1_000_000
  if (/\bcodex\b/i.test(id)) return 272_000
  if (/\bgpt-5\b/i.test(id)) return 400_000
}

type UsageTurn = Pick<
  Turn,
  "threadId" | "agentProfileId" | "createdAt" | "tokenUsage"
>

/** Pass thread-scoped turns if no member session has been created yet. */
export function resolveContextUsage(
  session:
    | Pick<
        MemberSession,
        "threadId" | "agentProfileId" | "contextUsage" | "needsSessionReset"
      >
    | undefined,
  turns: readonly UsageTurn[],
  agent?: Pick<AgentProfile, "id" | "defaultModel" | "providerId">,
): ContextUsageInfo | undefined {
  if (session?.needsSessionReset) return
  let latest: UsageTurn | undefined
  for (const turn of turns) {
    if (
      turn.tokenUsage &&
      turn.agentProfileId === (session?.agentProfileId ?? agent?.id) &&
      (!session || turn.threadId === session.threadId) &&
      (!latest || turn.createdAt >= latest.createdAt)
    )
      latest = turn
  }
  const tokens = latest?.tokenUsage
  const modelId = tokens?.modelId ?? agent?.defaultModel
  const usage = session?.contextUsage
  const size =
    usage?.size ??
    modelWindow(tokens?.modelId) ??
    modelWindow(agent?.defaultModel) ??
    modelWindow(agent?.providerId)
  const used =
    usage?.used ??
    (tokens
      ? tokens.inputTokens +
        (tokens.cacheReadTokens ?? 0) +
        (tokens.cacheWriteTokens ?? 0)
      : 0)
  if (
    !size ||
    size <= 0 ||
    used <= 0 ||
    !Number.isFinite(used) ||
    !Number.isFinite(size)
  )
    return
  const ratio = Math.min(1, used / size)
  return {
    used,
    size,
    modelId,
    estimated: usage?.size === undefined,
    ratio,
    percent: Math.round(ratio * 100),
    tone: ratio >= 0.9 ? "critical" : ratio >= 0.7 ? "warn" : "normal",
  }
}

export function useContextUsage(
  threadId: string | undefined,
  agentProfileId: string | undefined,
) {
  const { stores } = useApp()
  const session = useStore(stores.memberSession).find(
    (s) => s.threadId === threadId && s.agentProfileId === agentProfileId,
  )
  const agent = useStore(stores.agent).find((a) => a.id === agentProfileId)
  const turns = readIndexedGroup(
    useStore(stores.turnsByThreadId ?? stores.turn),
    threadId ?? "",
    (t) => t.threadId,
  )
  return useMemo(
    () => resolveContextUsage(session, turns, agent),
    [session, turns, agent],
  )
}

function shortCount(value: number) {
  if (value >= 1_000_000) return `${Number((value / 1_000_000).toFixed(2))}M`
  if (value >= 1000) return `${Number((value / 1000).toFixed(1))}k`
  return String(value)
}

export function formatContextUsage({
  estimated,
  percent,
  used,
  size,
}: ContextUsageInfo) {
  return `${estimated ? "≈" : ""}${percent}% · ${shortCount(used)} / ${shortCount(size)}`
}
