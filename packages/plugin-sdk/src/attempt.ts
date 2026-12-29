import {
  type AgentProfile,
  type ExecutionBinding,
  isAgentAvailable,
  type MessageDelivery,
  reconcileExecution,
  type Turn,
} from "@heph/protocol"
import type { HephHostContext } from "./host.js"

export async function requireExecutionAgent(
  ctx: HephHostContext,
  workspaceId: string,
  agentProfileId?: string,
) {
  const agents = (await ctx.rpc.dispatch("agent.list", {
    workspaceId,
  })) as AgentProfile[]
  const agent = agents.find((item) => item.id === agentProfileId)
  if (!isAgentAvailable(agent, workspaceId))
    throw new Error("Select an active agent in this workspace")
  return agent
}

/** A committed turn takes precedence over an ACP rejection or queue receipt. */
export async function inspectExecution(
  ctx: HephHostContext,
  binding: ExecutionBinding,
  turnId = binding.executionTurnId,
) {
  const { threadId, executionAgentId, executionMessageId } = binding
  if (!threadId || !executionAgentId || (!turnId && !executionMessageId)) return
  const turns = (await ctx.rpc.dispatch("turn.listByThread", {
    threadId,
  })) as Turn[]
  const attempt = { ...binding, executionTurnId: turnId }
  const state = reconcileExecution(attempt, turns)
  if (state || !executionMessageId) return state
  const deliveries = (await ctx.rpc.dispatch("delivery.list", {
    threadId,
  })) as MessageDelivery[]
  return reconcileExecution(attempt, [], deliveries)
}
