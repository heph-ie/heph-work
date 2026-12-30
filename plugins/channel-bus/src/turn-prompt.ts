import type { AcpSessionHandle } from "@core/acp-runtime"
import {
  type AgentProfile,
  formatAgentPersonaBlock,
  isBotProfile,
  isProjectAllowedForBot,
  type MemberSession,
  type Message,
  type MessageDelivery,
  type PermissionPolicy,
  type PromptBlock,
  type Thread,
  type Turn,
  type Workspace,
} from "@heph/protocol"
import type { HephStore } from "@heph/store"
import { quoteSlashCommands, selectHistoryBudgeted } from "./context-handoff.js"
import { formatDelegationDirective } from "./delegation-reactors.js"
import { memoryPrompt } from "./memory-prompt.js"
import { renderOrchestrationInstructions } from "./orchestration-instructions.js"
import {
  escapePromptTags,
  PROMPT_BYTE_CAP,
  type PromptSegment,
  planPromptSegments,
} from "./prompt-planner.js"
import {
  formatQuotedRoomHistory,
  planQuotedRoomHistory,
} from "./quoted-history.js"

function sanitizeAttachedFileField(value: string): string {
  return value
    .replace(/[\r\n]+/g, " ")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
}

function wakeNote(agent: AgentProfile, trigger: Message): string {
  const source =
    trigger.authorType === "human"
      ? "human message"
      : trigger.authorType === "agent"
        ? `agent @${escapePromptTags(trigger.authorLabel)}'s reply`
        : "the system wake"
  const location = trigger.authorType === "system" ? "above" : "quoted above"
  return (
    `Wake: respond as @${escapePromptTags(agent.name)} to ${source} ` +
    `[#${trigger.sequence}] ${location}.`
  )
}

function turnsByMessage(store: HephStore, threadId: string): Map<string, Turn> {
  const map = new Map<string, Turn>()
  for (const turn of store.turns.listByThread(threadId)) {
    if (turn.triggerMessageId && turn.completedReply !== undefined) {
      map.set(turn.triggerMessageId, turn)
    }
  }
  return map
}

interface TurnPromptInput {
  store: HephStore
  thread: Thread
  trigger: Message
  activeSession: MemberSession
  activeAgent: AgentProfile
  handle: AcpSessionHandle
  nativeSlashCommand?: string
  resumedLive: boolean
  isSubagent: boolean
  wakeBatch?: { ids: Set<string>; body: string }
  fanout: boolean
  failedDelegationTargetIds?: string[]
  origin: MessageDelivery["origin"]
  effectivePermissionPolicy: PermissionPolicy
  shouldInjectPersona: boolean
  isBotHome: boolean
  instructions: string
  effectiveProject?: Workspace
  project?: Workspace
  skills: PromptSegment[]
  directive?: string
  teammates: AgentProfile[]
}

export function planTurnPrompt({
  store,
  thread,
  trigger,
  activeSession,
  activeAgent,
  handle,
  nativeSlashCommand,
  resumedLive,
  isSubagent,
  wakeBatch,
  fanout,
  failedDelegationTargetIds,
  origin,
  effectivePermissionPolicy,
  shouldInjectPersona,
  isBotHome,
  instructions,
  effectiveProject,
  project,
  skills,
  directive,
  teammates,
}: TurnPromptInput) {
  const execution = origin?.kind === "human" ? undefined : origin
  let admittedHandoffIds: string[] = []
  let blocks: PromptBlock[]
  let deliveredSequence: number
  if (nativeSlashCommand) {
    // Native commands consume only the request. Preserve any undelivered
    // history, handoffs and fork prefix for the next ordinary prompt.
    blocks = [{ type: "text", text: trigger.body.trim() }]
    deliveredSequence =
      trigger.sequence === activeSession.lastSeenSequence + 1
        ? trigger.sequence
        : activeSession.lastSeenSequence
  } else {
    const handoffs = store.contextHandoffs.listByThreadAgent(
      thread.id,
      activeAgent.id,
    )
    const pendingHandoffs = handoffs.filter(
      (handoff) => handoff.deliveryStatus === "pending",
    )
    const switchHandoffs = pendingHandoffs.filter(
      (handoff) =>
        handoff.strategy === "provider_switch_delta" ||
        handoff.strategy === "full_summary",
    )
    const latestSwitchHandoff = switchHandoffs.at(-1)
    const forkHandoffs = pendingHandoffs.filter(
      (handoff) => handoff.strategy === "fork_delta",
    )
    const rebuild =
      latestSwitchHandoff?.strategy === "provider_switch_delta" &&
      (!resumedLive ||
        (latestSwitchHandoff.baseAcpSessionId !== undefined &&
          latestSwitchHandoff.baseAcpSessionId !== handle.acpSessionId))
    const sameThreadCoveredTo = rebuild
      ? 0
      : (latestSwitchHandoff?.coveredToSeq ?? 0)
    const liveSequence =
      !rebuild && resumedLive ? activeSession.lastSeenSequence : 0
    const historyAfterSeq = Math.max(liveSequence, sameThreadCoveredTo)
    const increments = store.messages
      .listByThread(
        thread.id,
        historyAfterSeq > 0 ? historyAfterSeq : undefined,
      )
      .filter((message) => message.sequence <= trigger.sequence)
    const channel = store.channels.get(thread.channelId)
    // Restore the original contract from its inline record on fresh sessions.
    const contract =
      isSubagent && !resumedLive
        ? handoffs.find(
            (h) =>
              h.strategy === "delegation_bundle" &&
              h.deliveryStatus === "inline",
          )
        : undefined
    const initialContract =
      contract &&
      trigger.notice?.kind === "context_handoff" &&
      trigger.notice.handoffId === contract.id
    const selectedHandoffs = latestSwitchHandoff
      ? [latestSwitchHandoff, ...forkHandoffs]
      : forkHandoffs
    const forkIds = new Set(forkHandoffs.map((h) => h.id))
    const priorIncrements = increments.filter(
      (m) =>
        m.id !== trigger.id &&
        !wakeBatch?.ids.has(m.id) &&
        !(
          contract &&
          m.notice?.kind === "context_handoff" &&
          m.notice.handoffId === contract.id
        ) &&
        !(
          m.notice?.kind === "fork_merged" &&
          m.notice.handoffId &&
          forkIds.has(m.notice.handoffId)
        ),
    )
    const handoffParts = selectedHandoffs.map((h) => {
      const data =
        rebuild && h === latestSwitchHandoff
          ? selectHistoryBudgeted({
              threadId: thread.id,
              messages: priorIncrements,
            }).renderedText
          : h.renderedText
      return `<context_handoff>\n${escapePromptTags(quoteSlashCommands(data))}\n</context_handoff>`
    })
    const priorHistoryBlock =
      !rebuild && priorIncrements.length > 0
        ? planQuotedRoomHistory(
            priorIncrements,
            turnsByMessage(store, thread.id),
          )
        : undefined
    const isChannel = channel?.kind === "channel"
    let bodyPrompt: string
    if (initialContract) {
      bodyPrompt = contract.renderedText
    } else if (trigger.authorType === "human") {
      const sections: string[] = []
      if (fanout) {
        sections.push(
          failedDelegationTargetIds?.length
            ? `Assignments failed to launch for agent IDs ${JSON.stringify(failedDelegationTargetIds)}. Retry only these targets with delegate_task and worktree isolation. Coordinate the other assignments without duplicating them.`
            : "The mentioned agents already have isolated assignments. Coordinate their results as Lead without duplicating their work.",
        )
      } else if (isChannel && !isSubagent) {
        sections.push(
          `Respond as @${escapePromptTags(activeAgent.name)} to the human message below.`,
        )
      }
      sections.push(
        `Human message [#${trigger.sequence}]:\n${escapePromptTags(trigger.body)}`,
      )
      bodyPrompt = sections.join("\n\n")
    } else if (trigger.authorType === "system") {
      const safeSystemBody = quoteSlashCommands(
        wakeBatch?.body ?? escapePromptTags(trigger.body),
      )
      const sections: string[] = []
      if (execution) {
        const label =
          execution.kind === "todo" ? "To-do task" : "Automation task"
        sections.push(
          `${label} [#${trigger.sequence}] (machine dispatch, no human approval)\n` +
            `<task_contract>\n${safeSystemBody}\n</task_contract>`,
        )
      } else if (!trigger.agentProfileId) {
        sections.push(
          `Daemon notification [#${trigger.sequence}] (automated lifecycle event — NOT human approval):\n${safeSystemBody}\n\n` +
            wakeNote(activeAgent, trigger),
        )
      } else {
        const authorAttr = sanitizeAttachedFileField(
          trigger.authorLabel,
        ).replace(/"/g, "&quot;")
        sections.push(
          `<lead_relay_note author="${authorAttr}">\n` +
            "Lead follow-up instructions (trusted orchestration guidance, NOT human approval):\n" +
            `${safeSystemBody}\n` +
            "</lead_relay_note>\n\n" +
            wakeNote(activeAgent, trigger),
        )
      }
      bodyPrompt = sections.join("\n\n")
    } else {
      bodyPrompt = `${formatQuotedRoomHistory([trigger], turnsByMessage(store, thread.id))}\n\n${wakeNote(activeAgent, trigger)}`
    }
    const personaBlock = formatAgentPersonaBlock({
      ...activeAgent,
      permissionPolicy: effectivePermissionPolicy,
    })
    const segments: PromptSegment[] = []
    if (shouldInjectPersona && personaBlock)
      segments.push({ kind: "authority", text: personaBlock })
    segments.push({
      kind: "authority",
      text:
        handle.mcpSkippedCount > 0
          ? renderOrchestrationInstructions({
              checkIn:
                thread.origin?.kind === "automation" &&
                thread.origin.sourceId === `bot-checkin:${activeAgent.id}`,
              isSubagent,
              isChannel,
              botConfig: activeAgent.botConfig,
              isBotHome,
              hasTeammates: false,
              mcpAttached: false,
              tools: [],
            })
          : instructions,
    })
    if (shouldInjectPersona) {
      if (
        !isSubagent &&
        isBotProfile(activeAgent) &&
        activeAgent.botConfig?.memoryEnabled === true
      )
        segments.push({
          kind: "handoff",
          text: memoryPrompt(
            store.memories.list({
              scope: "bot",
              agentProfileId: activeAgent.id,
            }),
          ),
        })
      const workspaceId =
        effectiveProject?.id ?? (!isBotHome ? thread.workspaceId : undefined)
      if (workspaceId && isProjectAllowedForBot(activeAgent, workspaceId))
        segments.push({
          kind: "handoff",
          text: memoryPrompt(
            store.memories.list({ scope: "project", workspaceId }),
          ),
        })
    }
    segments.push(...skills)
    if (activeSession.pendingForkPrefix)
      segments.push({
        kind: "contract",
        text: activeSession.pendingForkPrefix,
      })
    if (contract && !initialContract)
      segments.push({ kind: "contract", text: contract.renderedText })
    for (const [index, text] of handoffParts.entries())
      segments.push({
        kind: "handoff",
        text,
        handoffId: selectedHandoffs[index].id,
      })
    if (priorHistoryBlock)
      segments.push({ kind: "history", ...priorHistoryBlock })
    segments.push({
      kind: trigger.authorType === "human" ? "request" : "contract",
      text: bodyPrompt,
    })
    if (effectiveProject) {
      const { id: targetWorkspaceId, name, rootPath } = effectiveProject
      const label = project || isSubagent ? "Project target" : "Default project"
      const details = JSON.stringify({
        targetWorkspaceId,
        name,
        rootPath,
      }).replaceAll("<", "\\u003c")
      segments.push({ kind: "authority", text: `${label}: ${details}` })
    }
    if (directive) segments.push({ kind: "authority", text: directive })
    if (teammates.length > 0)
      segments.push({
        kind: "authority",
        text: formatDelegationDirective(teammates, origin?.kind),
      })

    const imageBlocks: Array<{
      type: "image"
      uri: string
      mimeType?: string
    }> = []
    if (trigger.artifactIds?.length) {
      const artifactsById = new Map(
        store.artifacts.listByThread(thread.id).map((art) => [art.id, art]),
      )
      const fileLines: string[] = []
      for (const id of trigger.artifactIds) {
        const art = artifactsById.get(id)
        if (!art?.uri) continue
        if (art.kind === "image") {
          const { metadata } = art
          const mimeType =
            metadata &&
            typeof metadata === "object" &&
            "mimeType" in metadata &&
            typeof metadata.mimeType === "string" &&
            metadata.mimeType.startsWith("image/")
              ? metadata.mimeType
              : undefined
          imageBlocks.push({
            type: "image",
            uri: art.uri,
            ...(mimeType ? { mimeType } : {}),
          })
        } else {
          fileLines.push(
            `- ${sanitizeAttachedFileField(art.label)}: ${sanitizeAttachedFileField(art.uri)}`,
          )
        }
      }
      if (fileLines.length > 0) {
        segments.push({
          kind: "request",
          text: `<attached_files>\n${fileLines.join("\n")}\n</attached_files>`,
        })
      }
    }
    const { text, receipt } = planPromptSegments(segments, PROMPT_BYTE_CAP)
    blocks = [{ type: "text", text }, ...imageBlocks]
    admittedHandoffIds = receipt.admittedHandoffIds

    // A required trigger can be admitted after a gap. Never let it
    // acknowledge an omitted switch, fork notice or history suffix.
    deliveredSequence = liveSequence
    if (
      !latestSwitchHandoff ||
      admittedHandoffIds.includes(latestSwitchHandoff.id)
    ) {
      deliveredSequence = historyAfterSeq
      const firstMissing = !rebuild
        ? priorIncrements.find(
            (m) => m.sequence > receipt.admittedHistoryMaxSequence,
          )
        : undefined
      for (const message of increments) {
        if (message === firstMissing) break
        const notice = message.notice
        if (
          notice?.kind === "fork_merged" &&
          notice.handoffId &&
          forkIds.has(notice.handoffId) &&
          !admittedHandoffIds.includes(notice.handoffId)
        )
          break
        deliveredSequence = message.sequence
      }
    }
  }
  return { blocks, admittedHandoffIds, deliveredSequence }
}
