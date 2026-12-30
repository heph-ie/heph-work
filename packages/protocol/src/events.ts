import { type ZodRawShape, z } from "zod"
import { MessageDeliverySchema } from "./delivery.js"
import {
  AgentProfileSchema,
  ArtifactRefSchema,
  ChannelSchema,
  ContextHandoffSchema,
  DecisionGateSchema,
  DelegatedQuestionSchema,
  DelegatedTaskSchema,
  MemberSessionSchema,
  MessageSchema,
  ThreadRuntimeHoldSchema,
  ThreadSchema,
  TurnEventSchema,
  TurnSchema,
  WorkspaceSchema,
  WorktreeSchema,
} from "./entities.js"
import {
  BotCheckInStateSchema,
  BotSuggestionSchema,
  MemoryEntrySchema,
} from "./memory.js"

const eventEnvelopeFields = {
  id: z.string().min(1),
  seq: z.number().int().min(1),
  workspaceId: z.string().min(1),
  createdAt: z.string(),
}

function event<const T extends string, S extends ZodRawShape>(
  type: T,
  payload: S,
) {
  return z.object({
    ...eventEnvelopeFields,
    type: z.literal(type),
    payload: z.object(payload),
  })
}

/**
 * Domain events the store orchestrator commits inside its transaction
 * and the effect workers consume. Payloads embed the entity snapshot so
 * consumers never re-derive shapes from table rows. Tombstones
 * (`*.removed` / `*.cancelled`) carry identifiers instead of snapshots.
 * Shell PTY frames are transport traffic, not domain events, and are
 * excluded here by design.
 */
export const StoreDomainEventSchema = z.discriminatedUnion("type", [
  event("acp.commands_changed", {
    threadId: z.string().min(1),
    agentProfileId: z.string().min(1),
  }),
  event("acp.hold_changed", { hold: ThreadRuntimeHoldSchema }),
  // Plugin lists fetch their own snapshots. Notes and runs invalidate
  // the parent todo or automation, respectively.
  event("work_todo.changed", { entityId: z.string().min(1) }),
  event("automation.changed", { entityId: z.string().min(1) }),
  event("workspace.created", { workspace: WorkspaceSchema }),
  event("workspace.updated", { workspace: WorkspaceSchema }),
  event("workspace.deleted", { workspaceId: z.string().min(1) }),
  event("agent_profile.added", { agentProfile: AgentProfileSchema }),
  event("agent_profile.updated", { agentProfile: AgentProfileSchema }),
  event("agent_profile.removed", { agentProfile: AgentProfileSchema }),
  event("memory_entry.upserted", { memoryEntry: MemoryEntrySchema }),
  event("memory_entry.deleted", {
    id: z.string().min(1),
    agentProfileId: z.string().min(1).optional(),
    workspaceId: z.string().min(1).optional(),
  }),
  event("bot_suggestion.upserted", { botSuggestion: BotSuggestionSchema }),
  event("bot_check_in.updated", { botCheckIn: BotCheckInStateSchema }),
  event("channel.created", { channel: ChannelSchema }),
  event("channel.updated", { channel: ChannelSchema }),
  event("channel.deleted", {
    workspaceId: z.string().min(1),
    channelId: z.string().min(1),
  }),
  event("thread.created", { thread: ThreadSchema }),
  event("thread.updated", { thread: ThreadSchema }),
  event("thread.deleted", {
    threadId: z.string().min(1),
    channelId: z.string().min(1),
  }),
  event("member_session.upserted", { memberSession: MemberSessionSchema }),
  event("member_session.removed", { memberSessionId: z.string().min(1) }),
  event("delivery.updated", { delivery: MessageDeliverySchema }),
  event("message.appended", { message: MessageSchema }),
  event("turn.started", { turn: TurnSchema }),
  event("turn.updated", { turn: TurnSchema }),
  event("turn_event.appended", { turnEvent: TurnEventSchema }),
  event("turn.completed", { turn: TurnSchema, error: z.string().optional() }),
  event("gate.raised", { gate: DecisionGateSchema }),
  event("decision_gate.updated", { gate: DecisionGateSchema }),
  event("gate.resolved", { gate: DecisionGateSchema }),
  event("gate.cancelled", { gateId: z.string().min(1) }),
  event("worktree.created", { worktree: WorktreeSchema }),
  event("worktree.updated", { worktree: WorktreeSchema }),
  event("worktree.removed", { worktree: WorktreeSchema }),
  event("artifact.attached", { artifactRef: ArtifactRefSchema }),
  event("artifact.updated", { artifactRef: ArtifactRefSchema }),
  event("delegated_task.created", { delegatedTask: DelegatedTaskSchema }),
  event("delegated_task.updated", { delegatedTask: DelegatedTaskSchema }),
  event("delegated_question.updated", {
    delegatedQuestion: DelegatedQuestionSchema,
  }),
  event("delegated_question.raised", {
    delegatedQuestion: DelegatedQuestionSchema,
  }),
  event("delegated_question.answered", {
    delegatedQuestion: DelegatedQuestionSchema,
  }),
  event("delegated_question.cancelled", {
    delegatedQuestionId: z.string().min(1),
    parentThreadId: z.string().min(1),
    childThreadId: z.string().min(1),
  }),
  event("context_handoff.recorded", { contextHandoff: ContextHandoffSchema }),
  event("context_handoff.updated", { contextHandoff: ContextHandoffSchema }),
])
export type StoreDomainEvent = z.infer<typeof StoreDomainEventSchema>
