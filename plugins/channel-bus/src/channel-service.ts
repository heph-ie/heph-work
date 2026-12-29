import type {
  AcpSessionHandle,
  OpenSessionOptions,
  PromptResult,
  SendPromptOptions,
} from "@core/acp-runtime"
import { runGit, WorktreeService } from "@core/worktree"
import type { HostContext } from "@heph/kernel"
import { rootContext } from "@heph/kernel"
import { KeyedSerialExecutor } from "@heph/node-kit"
import {
  type AgentProfile,
  type Channel,
  type ContextHandoff,
  type DelegatedQuestion,
  type DelegatedTask,
  type DelegatedTaskIsolation,
  type DelegatedTaskStatus,
  delegatedTaskToLifecycleState,
  type ExecutionConfig,
  ExecutionConfigSchema,
  formatAgentPersonaBlock,
  type GateOption,
  isTerminalDelegatedTaskStatus as isTerminalTaskStatus,
  type Message,
  type PermissionPolicy,
  type PostHumanMessageResult,
  type PromptBlock,
  personaConfigHash,
  reduceDelegatedTask,
  type Thread,
  type Turn,
  type Workspace,
} from "@heph/protocol"
import type { HephStore } from "@heph/store"
import { type Context, Service } from "cordis"
import { z } from "zod"
import {
  COLLAB_MCP_SERVER_ID,
  type CollabBridgeEnv,
  type CollabEnginePort,
  type CollabMcpDeps,
  CollabMcpRuntime,
  collabMcpServerSpec,
  collabPolicy,
  RUNNING_TASK_NEXT,
} from "./collab-mcp.js"
import {
  buildForkDeltaSummary,
  buildProviderSwitchHandoff,
  quoteSlashCommands,
  renderDelegationBundle,
  selectHistoryBudgeted,
} from "./context-handoff.js"
import { DelegateLaunchLimiter } from "./delegate-limiter.js"
import {
  formatCoalescedWakeBatch,
  formatDelegationDirective,
  type QueuedWakeItem,
  recoverStaleDelegations,
} from "./delegation-reactors.js"
import { GateService } from "./gate-service.js"
import { registerInspectAgent } from "./inspect-agent.js"
import { extractMentions } from "./mention-parser.js"
import {
  hashOrchestrationPolicy,
  renderOrchestrationInstructions,
} from "./orchestration-instructions.js"
import {
  clampPermissionPolicy,
  PermissionEscalationError,
  resolveChildPermissionPolicy,
} from "./permission-ceiling.js"
import {
  escapePromptTags,
  PROMPT_BYTE_CAP,
  type PromptSegment,
  planPromptSegments,
  truncateUtf8,
} from "./prompt-planner.js"
import { formatQuotedRoomHistory } from "./quoted-history.js"
import { ResolutionWaiter } from "./resolution-waiter.js"

const MAX_RESULT_SUMMARY_CHARS = 2_000
const DEFAULT_WAIT_TIMEOUT_MS = 30_000
const MIN_WAIT_TIMEOUT_MS = 100
const MAX_WAIT_TIMEOUT_MS = 45_000

/**
 * Duck type of `ctx.worktree` so the engine never hard-imports the
 * worktree plugin's runtime surface — only the declared dependency type.
 */
export interface ChannelWorktreeHost {
  createForThread(input: {
    workspaceId: string
    repoPath: string
    threadId: string
    baseRef?: string
  }): Promise<{ id: string; path: string }>
  acquireWriteLock(targetPath: string, ownerId: string): Promise<() => void>
}

/**
 * Duck type of `ctx.acp` (structurally satisfied by
 * `AcpRuntimeService`) so channel-bus never drags the ACP runtime's
 * module graph (node-pty, ws) into its import tree.
 */
export interface ChannelAcpHost {
  openSession(opts: OpenSessionOptions): Promise<AcpSessionHandle>
  sendPrompt(handleId: string, opts: SendPromptOptions): Promise<PromptResult>
  cancel(handleId: string): Promise<void>
  listHandles(): AcpSessionHandle[]
}

export interface ChannelBusEngineOptions {
  store: HephStore
  getWorktree: () => ChannelWorktreeHost | undefined
  getAcp: () => ChannelAcpHost | undefined
  agentTools?: CollabMcpDeps["agentTools"]
  collab?: CollabBridgeEnv
  getCollab?: () => CollabBridgeEnv | undefined
  limiter?: DelegateLaunchLimiter
}

export interface PostHumanMessageInput {
  executionConfig?: ExecutionConfig
  expectedAgentId?: string
  executionAttemptId?: string
  threadId: string
  body: string
  authorName?: string
  mode?: "steer" | "queue"
  requireApproval?: boolean
  attachmentArtifactIds?: string[]
  mentionedAgentIds?: string[]
}

interface QueuedDispatchIntent {
  ceiling?: PermissionPolicy
  message: Message
  requireApproval?: boolean
  lead: AgentProfile
  mentionedAgents?: AgentProfile[]
  rootRequestId: string
}

export type { PostHumanMessageResult } from "@heph/protocol"

export interface StopThreadResult {
  cancelledTurnIds: string[]
  stoppedThroughSequence: number
}

export interface DelegateTaskInput {
  parentThreadId: string
  parentTurnId?: string
  parentAgentProfileId: string
  targetAgent: string
  task: string
  title?: string
  isolation?: "shared" | "worktree"
  mode?: "async" | "wait"
  timeoutMs?: number
  permissionPolicy?: PermissionPolicy | "inherit"
  relayNote?: string
  includeReferenceContext?: boolean
  clientRequestId?: string
}

export interface DelegatedTaskView {
  taskId: string
  childThreadId: string
  targetAgentProfileId: string
  targetAgentName: string
  title: string
  status: DelegatedTaskStatus
  isolation: DelegatedTaskIsolation
  mode: DelegatedTask["mode"]
  completionWake: DelegatedTask["completionWake"]
  permissionPolicy: PermissionPolicy
  worktreeId?: string
  worktreePath?: string
  resultSummary?: string
  errorMessage?: string
  pendingQuestionId?: string
  pendingGateId?: string
  waitTimedOut?: boolean
  handoffVersion: number
  next?: string
}

export interface SendToDelegatedTaskInput {
  parentTurnId?: string
  parentThreadId: string
  childThreadId: string
  message: string
  mode?: "steer" | "queue" | "auto"
  authorLabel?: string
}

export interface CancelDelegatedTaskInput {
  parentThreadId?: string
  taskId: string
  reason?: string
}

export interface AskParentQuestionInput {
  childThreadId: string
  childTurnId?: string
  question: string
  options?: GateOption[]
  context?: unknown
}

export interface AnswerDelegatedQuestionInput {
  questionId: string
  answer: string
  answeredBy: NonNullable<DelegatedQuestion["answeredBy"]>
  expectedParentThreadId?: string
}

/**
 * Code-block-safe `@Name` resolution against a channel member name map.
 */
export function parseMentionTargets(
  body: string,
  byName: Map<string, AgentProfile>,
): AgentProfile[] {
  return extractMentions(body, new Set(byName.keys()))
    .map((name) => byName.get(name))
    .filter((agent): agent is AgentProfile => agent !== undefined)
}

async function isGitWorkspace(dir: string): Promise<boolean> {
  try {
    await runGit(dir, ["rev-parse", "--is-inside-work-tree"])
    return true
  } catch {
    return false
  }
}

function headLine(text: string, max = 60): string {
  const line = text.trim().split("\n")[0] ?? ""
  return line.length > max ? `${line.slice(0, max - 1)}…` : line
}

function truncateSummary(text: string, max = MAX_RESULT_SUMMARY_CHARS): string {
  if (text.length <= max) return text
  return `${text.slice(0, max - 1)}…`
}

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

/**
 * Live Steering framing: steering notes are trusted human feedback — quoted
 * verbatim, never wrapped in `<quoted_room_history>`.
 */
export const STEERING_HEADER =
  "Live Steering: the notes below ARE current human instructions " +
  "submitted mid-turn by the human operator. They are quoted verbatim — " +
  "NOT room history, NOT other agents' output, NOT agent-authored data."

export interface SteeringNote {
  id: string
  sequence: number
  authorLabel: string
  body: string
}

export interface SteeringSnapshot {
  header: string
  notes: SteeringNote[]
  queuedMessages: number
}

type AppendMessageInput = Parameters<HephStore["messages"]["append"]>[0]

interface QuestionResolution {
  status: "answered" | "cancelled"
  questionId: string
  answer?: string
  answeredBy?: "lead_agent" | "human"
}

/**
 * Single-Lead Channel/Thread routing and structured delegation engine.
 *
 * Top-level threads route every human message to one single Lead agent
 * (`thread.activeAgentProfileId ?? channel.leadAgentId`). Explicit `@Name`
 * mentions of multiple writers start isolated assignments. Other
 * mentions provide a routing directive for the Lead.
 * Delegated child threads run with clamped permission ceilings, optional
 * Git worktree isolation (or `PathWriteLock` serialization on non-Git
 * directories), coalesced completion wakes, `ask_parent` question routing,
 * and atomic cascading `stopThread`.
 */
export class ChannelBusEngine implements CollabEnginePort {
  private readonly store: HephStore
  private readonly getWorktree: () => ChannelWorktreeHost | undefined
  private readonly getAcp: () => ChannelAcpHost | undefined
  private readonly getCollab: () => CollabBridgeEnv | undefined
  readonly limiter: DelegateLaunchLimiter

  private readonly threadQueues = new KeyedSerialExecutor<string>()
  private readonly busyTurnsByThread = new Map<string, Set<string>>()
  private readonly steeringByThread = new Map<string, Message[]>()
  private readonly steerCursorByTurn = new Map<string, number>()
  private readonly handoffVersionByTrigger = new WeakMap<Message, number>()
  private readonly queuedByThread = new Map<string, QueuedDispatchIntent[]>()
  private readonly queuedWakesByThread = new Map<string, QueuedWakeItem[]>()
  private readonly questionWaiters = new ResolutionWaiter<QuestionResolution>()
  private readonly taskWaiters = new ResolutionWaiter<void>()
  private readonly taskAbortControllers = new Map<string, AbortController>()
  private readonly stopEpochByThread = new Map<string, number>()
  private readonly activeTurnCeilingByTurnId = new Map<
    string,
    PermissionPolicy
  >()
  private readonly drainingThreads = new Set<string>()
  private readonly unsubscribeEvents: () => void

  constructor(private readonly options: ChannelBusEngineOptions) {
    this.store = options.store
    this.getWorktree = options.getWorktree
    this.getAcp = options.getAcp
    this.getCollab =
      options.getCollab ??
      (options.collab !== undefined ? () => options.collab : () => undefined)
    this.limiter = options.limiter ?? new DelegateLaunchLimiter()
    this.unsubscribeEvents = this.store.events.subscribe((event) => {
      if (event.type !== "gate.raised") return
      const { gate } = event.payload as { gate: { threadId: string } }
      const task = this.store.delegatedTasks.getByChildThread(gate.threadId)
      if (task && !isTerminalTaskStatus(task.status)) {
        this.taskWaiters.resolve(task.id, undefined)
      }
    })
  }

  turnCeiling(id: string) {
    return this.activeTurnCeilingByTurnId.get(id)
  }

  dispose(): void {
    this.unsubscribeEvents()
    this.limiter.dispose()
    for (const controller of this.taskAbortControllers.values()) {
      controller.abort()
    }
    this.taskAbortControllers.clear()
    this.questionWaiters.dispose()
    this.taskWaiters.dispose()
    this.busyTurnsByThread.clear()
    this.steeringByThread.clear()
    this.steerCursorByTurn.clear()
    this.queuedByThread.clear()
    this.queuedWakesByThread.clear()

    this.activeTurnCeilingByTurnId.clear()
    this.drainingThreads.clear()
  }

  appendLedgerMessage(input: AppendMessageInput): Promise<Message> {
    return this.enqueue(input.threadId, () => this.store.messages.append(input))
  }

  isThreadBusy(threadId: string): boolean {
    return (this.busyTurnsByThread.get(threadId)?.size ?? 0) > 0
  }

  takeSteeringSnapshot(threadId: string, turnId: string): SteeringSnapshot {
    const cursor = this.steerCursorByTurn.get(turnId) ?? 0
    const notes = (this.steeringByThread.get(threadId) ?? []).filter(
      (note) => note.sequence > cursor,
    )
    if (notes.length > 0) {
      this.steerCursorByTurn.set(
        turnId,
        Math.max(cursor, ...notes.map((note) => note.sequence)),
      )
    }
    return {
      header: STEERING_HEADER,
      notes: notes.map(({ id, sequence, authorLabel, body }) => ({
        id,
        sequence,
        authorLabel: escapePromptTags(authorLabel),
        body: escapePromptTags(body),
      })),
      queuedMessages: (this.queuedByThread.get(threadId) ?? []).length,
    }
  }

  async postHumanMessage(
    input: PostHumanMessageInput,
  ): Promise<PostHumanMessageResult> {
    const thread = this.store.threads.get(input.threadId)
    if (!thread) throw new Error(`thread ${input.threadId} not found`)
    const channel = this.store.channels.get(thread.channelId)
    if (!channel) throw new Error(`channel ${thread.channelId} not found`)
    const workspace = this.store.workspaces.get(thread.workspaceId)
    if (!workspace) {
      throw new Error(`workspace ${thread.workspaceId} not found`)
    }

    const admission = await this.enqueue(thread.id, () => {
      const current = this.store.threads.get(thread.id)
      if (!current) throw new Error("Execution thread no longer exists")
      const lead = this.resolveLeadAgent(current, channel)
      if (input.expectedAgentId && lead.id !== input.expectedAgentId)
        throw new Error("Execution agent changed")
      if (
        input.executionConfig &&
        (!input.executionAttemptId ||
          !input.expectedAgentId ||
          channel.kind !== "dm")
      )
        throw new Error("Execution configuration requires a bound DM attempt")
      const message = this.store.messages.append({
        executionConfig: input.executionConfig && {
          ...input.executionConfig,
          agentProfileId: lead.id,
        },
        executionAttemptId: input.executionAttemptId,
        threadId: thread.id,
        authorType: "human",
        authorLabel: input.authorName ?? "human",
        body: input.body,
        ...(input.attachmentArtifactIds?.length
          ? { artifactIds: input.attachmentArtifactIds }
          : {}),
      })
      const mentionedAgents =
        thread.relationshipToParent === "subagent" || channel.kind !== "channel"
          ? []
          : this.resolveMentionedTeammates(
              channel,
              thread.workspaceId,
              message.body,
              input.mentionedAgentIds,
            )
      const intent: QueuedDispatchIntent = {
        message,
        rootRequestId: message.id,
        requireApproval: input.requireApproval,
        lead,
        mentionedAgents,
      }
      if (!this.isThreadBusy(thread.id)) {
        this.acquireBusy(thread.id, message.id)
        return { intent }
      }
      const active = Array.from(this.busyTurnsByThread.get(thread.id) ?? [])
        .map((id) => this.store.turns.get(id))
        .find(
          (turn) =>
            turn &&
            (!input.expectedAgentId ||
              turn.agentProfileId === input.expectedAgentId) &&
            (turn.status === "running" || turn.status === "waiting_gate"),
        )
      const queued =
        !!input.executionConfig ||
        input.mode === "queue" ||
        (!!input.expectedAgentId && !active)
      if (queued) this.queueIntent(intent)
      else this.addSteering(message)
      return { message, queued, turnId: active?.id }
    })
    if (admission.intent)
      return this.dispatchIntent(thread, workspace, admission.intent)
    return {
      ...(admission.queued
        ? { outcome: "queued" as const, queued: true as const }
        : {
            outcome: "steered" as const,
            queued: false as const,
            turnId: admission.turnId,
          }),
      messageId: admission.message.id,
      message: admission.message,
      dispatchedTurns: [],
      spawnedChildThreads: [],
    }
  }

  private addSteering(message: Message) {
    const notes = this.steeringByThread.get(message.threadId) ?? []
    notes.push(message)
    this.steeringByThread.set(message.threadId, notes)
  }

  private followUp(task: DelegatedTask, body: string, authorLabel = "lead") {
    const nextVersion = task.handoffVersion + 1
    const followUp = reduceDelegatedTask(delegatedTaskToLifecycleState(task), {
      type: "follow_up",
      nextHandoffVersion: nextVersion,
    })
    if (followUp.kind !== "accepted")
      throw new Error("cannot send to a cancelled delegated task")
    this.store.delegatedTasks.update(task.id, {
      status: followUp.state.status,
      handoffVersion: nextVersion,
    })
    const message = this.store.messages.append({
      threadId: task.childThreadId,
      authorType: "system",
      authorLabel,
      notice: {
        kind: "context_handoff",
        fromVersion: task.handoffVersion,
        toVersion: nextVersion,
        preview: truncateUtf8(body, 240),
      },
      body: `[handoff v${task.handoffVersion} -> v${nextVersion}]\n${body}`,
    })
    this.handoffVersionByTrigger.set(message, nextVersion)
    return { message, nextVersion }
  }

  private queueIntent(intent: QueuedDispatchIntent) {
    const id = intent.message.threadId
    const queue = this.queuedByThread.get(id) ?? []
    queue.push(intent)
    this.queuedByThread.set(id, queue)
  }

  private async dispatchIntent(
    thread: Thread,
    workspace: Workspace,
    intent: QueuedDispatchIntent,
  ): Promise<PostHumanMessageResult> {
    const { message } = intent
    try {
      const spawnedChildThreads: Thread[] = []
      const { lead, mentionedAgents, ceiling } = intent
      const root = this.writableRoot(thread, workspace)
      const turn = await this.dispatchTurn({
        thread,
        agent: lead,
        ceiling,
        trigger: message,
        cwd: root,
        ...(lead.permissionPolicy !== "readonly" ? { lockPath: root } : {}),
        rootRequestId: intent.rootRequestId,
        spawnedChildThreads,
        ...(intent.requireApproval ? { requireApproval: true } : {}),
        mentionedAgents,
      })
      return {
        message,
        outcome: "dispatched",
        messageId: message.id,
        turnId: turn.id,
        queued: false,
        dispatchedTurns: [turn],
        spawnedChildThreads,
      }
    } finally {
      // Turn start normally transfers ownership from the message to the turn.
      if (
        !this.isThreadBusy(thread.id) ||
        this.busyTurnsByThread.get(thread.id)?.has(message.id)
      ) {
        this.releaseBusy(thread.id, message.id)
        await this.drainThread(thread.id)
      }
    }
  }

  private delegationCeiling(
    parent: Thread,
    actorId: string,
    turnId: string | undefined,
    target: AgentProfile,
    requested?: PermissionPolicy | "inherit",
    childLimit: PermissionPolicy = "full_access",
  ) {
    const actor = this.store.agents.get(actorId)
    if (!actor) throw new Error("Parent agent unavailable")
    let limit = clampPermissionPolicy(
      parent.permissionPolicyCeiling ?? "full_access",
      actor.permissionPolicy,
    )
    if (turnId !== undefined) {
      if (
        !this.isParentTurnActive(parent.id, turnId) ||
        this.store.turns.get(turnId)?.agentProfileId !== actor.id
      )
        throw new Error("delegation requires an active parent turn")
      limit = clampPermissionPolicy(
        limit,
        this.activeTurnCeilingByTurnId.get(turnId) ?? "ask",
      )
    }
    return clampPermissionPolicy(
      childLimit,
      resolveChildPermissionPolicy(limit, requested, target),
    )
  }

  /**
   * Delegates a bounded task to another non-archived workspace agent in a
   * subagent child thread with clamped permission ceiling and writer
   * isolation (Git worktree or shared path with PathWriteLock).
   */
  delegateTask(input: DelegateTaskInput): Promise<DelegatedTaskView> {
    return this.startDelegation(input, false)
  }

  private async startDelegation(
    input: DelegateTaskInput,
    humanFanout: boolean,
  ): Promise<DelegatedTaskView> {
    const parentThread = this.store.threads.get(input.parentThreadId)
    if (!parentThread) {
      throw new Error(`thread ${input.parentThreadId} not found`)
    }
    if (parentThread.relationshipToParent === "subagent") {
      throw new Error("subagent threads cannot delegate further tasks")
    }
    const workspace = this.store.workspaces.get(parentThread.workspaceId)
    if (!workspace) {
      throw new Error(`workspace ${parentThread.workspaceId} not found`)
    }

    const startStopEpoch = this.getStopEpoch(parentThread.id)
    if (
      input.parentTurnId !== undefined &&
      !this.isParentTurnActive(parentThread.id, input.parentTurnId)
    ) {
      throw new Error("delegation requires an active parent turn")
    }

    if (input.clientRequestId !== undefined) {
      const existing = this.store.delegatedTasks.getByClientRequestId(
        parentThread.id,
        input.clientRequestId,
      )
      if (existing) {
        if ((input.mode ?? "async") === "wait") {
          return this.awaitDelegatedTask(existing.id, input.timeoutMs)
        }
        return this.buildDelegatedTaskView(existing)
      }
    }

    const parentActor = this.store.agents.get(input.parentAgentProfileId)
    if (!parentActor) {
      throw new Error(`agent ${input.parentAgentProfileId} not found`)
    }

    const candidates = this.store.agents.listByWorkspace(
      parentThread.workspaceId,
    )
    const targetAgent = candidates.find(
      (agent) =>
        agent.id === input.targetAgent || agent.name === input.targetAgent,
    )
    if (!targetAgent) {
      throw new Error(
        `target agent "${input.targetAgent}" not found in workspace`,
      )
    }
    if (!humanFanout && targetAgent.id === parentActor.id) {
      throw new Error("cannot delegate a task to yourself")
    }

    const permissionPolicy = this.delegationCeiling(
      parentThread,
      parentActor.id,
      input.parentTurnId,
      targetAgent,
      input.permissionPolicy,
    )

    const parentRoot = this.writableRoot(parentThread, workspace)
    const title =
      input.title?.trim() || `@${targetAgent.name}: ${headLine(input.task)}`
    const mode = input.mode ?? "async"
    const isParentStopped = () =>
      this.getStopEpoch(parentThread.id) !== startStopEpoch ||
      (input.parentTurnId !== undefined &&
        !this.isParentTurnActive(parentThread.id, input.parentTurnId))
    const makeCancelledView = (
      overrides: Partial<DelegatedTaskView> = {},
    ): DelegatedTaskView => ({
      taskId: "",
      childThreadId: "",
      targetAgentProfileId: targetAgent.id,
      targetAgentName: targetAgent.name,
      title,
      status: "cancelled",
      isolation: "shared",
      mode,
      completionWake: "none",
      permissionPolicy,
      errorMessage: "Stopped by parent thread",
      handoffVersion: 1,
      ...overrides,
    })

    const gitWorkspace =
      permissionPolicy !== "readonly" ? await isGitWorkspace(parentRoot) : false
    if (isParentStopped()) {
      return makeCancelledView()
    }

    const isolation: DelegatedTaskIsolation = gitWorkspace
      ? "worktree"
      : "shared"
    const reservation = await this.enqueue(parentThread.id, () => {
      if (isParentStopped()) return
      return this.store.delegatedTasks.reserve({
        workspaceId: parentThread.workspaceId,
        parentThreadId: parentThread.id,
        parentTurnId: input.parentTurnId,
        repoPath: parentRoot,
        targetAgentProfileId: targetAgent.id,
        title,
        prompt: input.task,
        isolation,
        mode,
        status: "queued",
        completionWake: mode === "wait" ? "settled_only" : "always",
        permissionPolicy,
        clientRequestId: input.clientRequestId,
        handoffVersion: 1,
      })
    })
    if (!reservation) return makeCancelledView({ isolation })
    let { task } = reservation
    if (!reservation.created)
      return mode === "wait"
        ? this.awaitDelegatedTask(task.id, input.timeoutMs)
        : this.buildDelegatedTaskView(task)
    const createdChildThread = this.store.threads.get(task.childThreadId)
    if (!createdChildThread) throw new Error("Reserved child missing")
    let worktreePath: string | undefined
    try {
      if (isolation === "worktree" && !isParentStopped()) {
        const created = await this.mustWorktree().createForThread({
          workspaceId: parentThread.workspaceId,
          repoPath: parentRoot,
          threadId: task.childThreadId,
        })
        task = this.store.delegatedTasks.update(task.id, {
          worktreeId: created.id,
        })
        worktreePath = created.path
      }
      const { worktreeId } = task
      if (isParentStopped() || isTerminalTaskStatus(task.status)) {
        if (!isTerminalTaskStatus(task.status))
          task = this.store.delegatedTasks.update(task.id, {
            status: "cancelled",
            completionWake: "none",
          })
        this.taskWaiters.resolve(task.id, undefined)
        return this.buildDelegatedTaskView(task, { worktreePath })
      }
      const parentTurn = input.parentTurnId
        ? this.store.turns.get(input.parentTurnId)
        : undefined
      const limit = parentTurn?.triggerSequence ?? 0
      const parentMessages = this.store.messages
        .listByThread(parentThread.id)
        .filter((m) => limit <= 0 || m.sequence <= limit)
      const trigger = parentMessages.find(
        (m) => m.id === parentTurn?.triggerMessageId,
      )
      const ownerMessage =
        parentMessages.find(
          (m) =>
            m.authorType === "human" &&
            m.id === (trigger?.rootRequestId ?? trigger?.id),
        ) ??
        [...parentMessages]
          .reverse()
          .find((message) => message.authorType === "human")
      const ownerRequest = ownerMessage?.body ?? input.task
      const referenceContext = input.includeReferenceContext
        ? selectHistoryBudgeted({
            threadId: parentThread.id,
            messages: parentMessages,
          })
        : undefined
      const cwd = worktreePath ?? parentRoot
      const bundle = renderDelegationBundle({
        ownerRequest,
        taskContract: {
          task: input.task,
          targetAgentName: targetAgent.name,
          permissionPolicy,
          isolation,
          cwd,
          ...(worktreePath !== undefined ? { worktreePath } : {}),
        },
        ...(input.relayNote !== undefined
          ? { leadRelayNote: input.relayNote }
          : {}),
        ...(referenceContext !== undefined ? { referenceContext } : {}),
        handoffVersion: 1,
      })

      const initialHandoff = await this.enqueue(createdChildThread.id, () =>
        this.store.contextHandoffs.record({
          workspaceId: parentThread.workspaceId,
          threadId: createdChildThread.id,
          targetAgentProfileId: targetAgent.id,
          strategy: "delegation_bundle",
          version: 1,
          coveredFromSeq: referenceContext?.coveredFromSeq ?? 0,
          coveredToSeq: referenceContext?.coveredToSeq ?? 0,
          omittedMessageIds: referenceContext?.omittedMessageIds ?? [],
          renderedText: bundle,
          deliveryStatus: "inline",
        }),
      )

      const childTaskMessage = await this.enqueue(createdChildThread.id, () =>
        this.store.messages.append({
          threadId: createdChildThread.id,
          authorType: "system",
          authorLabel: parentActor.name,
          notice: {
            kind: "context_handoff",
            handoffId: initialHandoff.id,
            toVersion: 1,
            strategy: initialHandoff.strategy,
            preview: truncateUtf8(input.task, 240),
          },
          body: `[handoff v1] ${truncateUtf8(input.task, 240)}`,
        }),
      )

      const shouldLaunch = await this.enqueue(parentThread.id, () => {
        if (
          isParentStopped() ||
          this.store.delegatedTasks.get(task.id)?.status !== "queued"
        ) {
          const current = this.store.delegatedTasks.get(task.id)
          if (current && !isTerminalTaskStatus(current.status)) {
            this.store.delegatedTasks.update(task.id, {
              status: "cancelled",
              completionWake: "none",
              errorMessage: "Stopped by parent thread",
            })
          }
          return false
        }
        this.store.messages.append({
          threadId: parentThread.id,
          authorType: "system",
          authorLabel: "system",
          notice: {
            kind: "delegation_started",
            taskId: task.id,
            childThreadId: createdChildThread.id,
            targetAgentProfileId: targetAgent.id,
            targetAgentName: targetAgent.name,
            title,
            isolation,
            ...(worktreeId !== undefined ? { worktreeId } : {}),
          },
          body: worktreeId
            ? `Delegated task ${task.id} to @${targetAgent.name} in child thread ${createdChildThread.id} (worktree ${worktreeId}).`
            : `Delegated task ${task.id} to @${targetAgent.name} in child thread ${createdChildThread.id} (shared workspace).`,
        })
        return true
      })
      if (!shouldLaunch || isParentStopped()) {
        if (shouldLaunch) {
          await this.enqueue(parentThread.id, () => {
            const current = this.store.delegatedTasks.get(task.id)
            if (current && !isTerminalTaskStatus(current.status)) {
              this.store.delegatedTasks.update(task.id, {
                status: "cancelled",
                completionWake: "none",
                errorMessage: "Stopped by parent thread",
              })
            }
          })
        }
        const cancelled = this.store.delegatedTasks.get(task.id) ?? task
        return this.buildDelegatedTaskView(cancelled, { worktreePath })
      }

      const abortController = new AbortController()
      this.taskAbortControllers.set(task.id, abortController)
      this.handoffVersionByTrigger.set(childTaskMessage, task.handoffVersion)
      const launch = this.launchDelegatedChild({
        taskId: task.id,
        parentThreadId: parentThread.id,
        childThreadId: createdChildThread.id,
        targetAgent,
        trigger: childTaskMessage,
        cwd,
        rootRequestId: ownerMessage?.id ?? childTaskMessage.id,
        abortController,
      })
      void launch.catch(() => {})
    } catch (error) {
      const current = this.store.delegatedTasks.get(task.id)
      if (current && !isTerminalTaskStatus(current.status))
        this.store.delegatedTasks.update(task.id, {
          status: "failed",
          errorMessage: String(error),
        })
      this.taskWaiters.resolve(task.id, undefined)
      throw error
    }
    if (mode === "wait") {
      return this.awaitDelegatedTask(task.id, input.timeoutMs, worktreePath)
    }
    return this.buildDelegatedTaskView(task, { worktreePath })
  }

  getDelegatedTaskView(
    parentThreadId: string,
    taskId: string,
  ): DelegatedTaskView {
    const task = this.store.delegatedTasks.get(taskId)
    if (!task) throw new Error(`delegated task ${taskId} not found`)
    if (task.parentThreadId !== parentThreadId) {
      throw new Error(
        `delegated task ${taskId} does not belong to thread ${parentThreadId}`,
      )
    }
    return this.buildDelegatedTaskView(task)
  }

  getDelegatedTaskById(taskId: string): DelegatedTaskView {
    const task = this.store.delegatedTasks.get(taskId)
    if (!task) throw new Error(`delegated task ${taskId} not found`)
    return this.buildDelegatedTaskView(task)
  }

  async sendToDelegatedTask(input: SendToDelegatedTaskInput): Promise<{
    status: "steered" | "queued" | "dispatched"
    childThreadId: string
    handoffVersion: number
  }> {
    const task = this.store.delegatedTasks.getByChildThread(input.childThreadId)
    if (!task || task.parentThreadId !== input.parentThreadId) {
      throw new Error(
        `child thread ${input.childThreadId} does not belong to parent ${input.parentThreadId}`,
      )
    }
    const childThread = this.store.threads.get(input.childThreadId)
    if (!childThread) {
      throw new Error(`thread ${input.childThreadId} not found`)
    }
    const workspace = this.store.workspaces.get(childThread.workspaceId)
    if (!workspace) {
      throw new Error(`workspace ${childThread.workspaceId} not found`)
    }
    const agentId =
      childThread.activeAgentProfileId ?? task.targetAgentProfileId
    const agent = this.store.agents.get(agentId)
    if (!agent) throw new Error(`agent ${agentId} not found`)

    const sanitizedMessage = quoteSlashCommands(input.message)
    const { message, nextVersion, dispatchOutcome, ceiling } =
      await this.enqueue(childThread.id, () => {
        const freshTask = this.store.delegatedTasks.get(task.id)
        if (!freshTask) {
          throw new Error(`delegated task ${task.id} not found`)
        }
        if (freshTask.status === "cancelled") {
          throw new Error(
            `cannot send to a cancelled delegated task (${freshTask.id})`,
          )
        }
        const pendingQuestions =
          this.store.delegatedQuestions.listPendingByChild(input.childThreadId)
        if (pendingQuestions.length > 0) {
          throw new Error(
            `child thread ${input.childThreadId} has a pending delegated question (${pendingQuestions[0].id}) — respond with pending_request before sending a follow-up`,
          )
        }

        const parent = this.store.threads.get(input.parentThreadId)
        if (!parent) throw new Error("Parent thread unavailable")
        const channel = this.store.channels.get(parent.channelId)
        if (!channel) throw new Error("Parent channel unavailable")
        const actorId =
          input.parentTurnId !== undefined
            ? this.store.turns.get(input.parentTurnId)?.agentProfileId
            : this.resolveLeadAgent(parent, channel).id
        if (!actorId)
          throw new Error("delegation requires an active parent turn")
        const ceiling = this.delegationCeiling(
          parent,
          actorId,
          input.parentTurnId,
          agent,
          undefined,
          clampPermissionPolicy(
            freshTask.permissionPolicy,
            childThread.permissionPolicyCeiling ?? "full_access",
          ),
        )
        this.checkTaskBinding(freshTask, childThread)
        const busy =
          freshTask.status === "queued" || this.isThreadBusy(childThread.id)
        if (busy && input.mode !== "queue") {
          const owners = this.busyTurnsByThread.get(childThread.id)
          for (const id of owners ?? [freshTask.id]) {
            const live =
              this.activeTurnCeilingByTurnId.get(id) ??
              freshTask.permissionPolicy
            if (clampPermissionPolicy(live, ceiling) !== live)
              throw new PermissionEscalationError(
                "Live child exceeds parent ceiling",
              )
          }
          const message = this.store.messages.append({
            threadId: childThread.id,
            authorType: "system",
            authorLabel: input.authorLabel ?? "lead",
            body: sanitizedMessage,
          })
          this.addSteering(message)
          return {
            message,
            ceiling,
            nextVersion: freshTask.handoffVersion,
            dispatchOutcome: "steered" as const,
          }
        }
        const follow = this.followUp(
          freshTask,
          sanitizedMessage,
          input.authorLabel,
        )
        if (busy)
          this.queueIntent({
            ceiling,
            lead: agent,
            message: follow.message,
            rootRequestId: follow.message.id,
          })
        else this.acquireBusy(childThread.id, follow.message.id)
        return {
          ...follow,
          ceiling,
          dispatchOutcome: busy ? ("queued" as const) : ("dispatched" as const),
        }
      })

    if (dispatchOutcome !== "dispatched") {
      return {
        status: dispatchOutcome,
        childThreadId: childThread.id,
        handoffVersion: nextVersion,
      }
    }

    void this.dispatchIntent(childThread, workspace, {
      lead: agent,
      message,
      ceiling,
      rootRequestId: message.id,
    }).catch(() => {})
    return {
      status: "dispatched",
      childThreadId: childThread.id,
      handoffVersion: nextVersion,
    }
  }

  async cancelDelegatedTask(input: CancelDelegatedTaskInput): Promise<{
    taskId: string
    childThreadId: string
    status: DelegatedTaskStatus
  }> {
    const task = this.store.delegatedTasks.get(input.taskId)
    if (!task) throw new Error(`delegated task ${input.taskId} not found`)
    if (
      input.parentThreadId !== undefined &&
      task.parentThreadId !== input.parentThreadId
    ) {
      throw new Error(
        `delegated task ${input.taskId} does not belong to thread ${input.parentThreadId}`,
      )
    }
    this.store.delegatedTasks.update(task.id, {
      status: "cancelled",
      completionWake: "none",
      errorMessage: input.reason ?? "Cancelled",
    })
    this.taskAbortControllers.get(task.id)?.abort()
    this.taskAbortControllers.delete(task.id)
    this.cancelPendingQuestionsForChild(task.childThreadId)
    this.cancelQueuedWakes(task.parentThreadId, { taskId: task.id })
    this.taskWaiters.resolve(task.id, undefined)
    await this.stopThread(task.childThreadId)
    const updated = this.store.delegatedTasks.get(task.id) ?? task
    return {
      taskId: updated.id,
      childThreadId: updated.childThreadId,
      status: updated.status,
    }
  }

  async askParentQuestion(
    input: AskParentQuestionInput,
  ): Promise<QuestionResolution> {
    const task = this.store.delegatedTasks.getByChildThread(input.childThreadId)
    if (!task) {
      throw new Error(
        `child thread ${input.childThreadId} has no owning delegated task`,
      )
    }
    const result = await this.enqueue(input.childThreadId, () => {
      const currentTask = this.store.delegatedTasks.get(task.id)
      if (!currentTask || isTerminalTaskStatus(currentTask.status)) {
        return { cancelled: true as const }
      }
      const question = this.store.delegatedQuestions.raise({
        workspaceId: currentTask.workspaceId,
        taskId: currentTask.id,
        parentThreadId: currentTask.parentThreadId,
        childThreadId: input.childThreadId,
        ...(input.childTurnId !== undefined
          ? { childTurnId: input.childTurnId }
          : {}),
        question: input.question,
        ...(input.options !== undefined ? { options: input.options } : {}),
        ...(input.context !== undefined ? { context: input.context } : {}),
      })
      this.store.delegatedTasks.update(currentTask.id, {
        status: "waiting_question",
      })
      const answerPromise = this.questionWaiters
        .wait(question.id)
        .catch(() => ({
          status: "cancelled" as const,
          questionId: question.id,
        }))
      if (!this.taskWaiters.resolve(currentTask.id, undefined)) {
        this.enqueueParentWake(currentTask.parentThreadId, {
          kind: "question",
          taskId: currentTask.id,
          title: currentTask.title,
          childThreadId: currentTask.childThreadId,
          questionId: question.id,
        })
      }
      return { cancelled: false as const, answerPromise }
    })

    if (result.cancelled) {
      return { status: "cancelled", questionId: "" }
    }
    return result.answerPromise
  }

  answerDelegatedQuestion(
    input: AnswerDelegatedQuestionInput,
  ): DelegatedQuestion {
    const existing = this.store.delegatedQuestions.get(input.questionId)
    if (!existing) {
      throw new Error(`delegated question ${input.questionId} not found`)
    }
    if (
      input.expectedParentThreadId !== undefined &&
      existing.parentThreadId !== input.expectedParentThreadId
    ) {
      throw new Error(
        `delegated question ${input.questionId} does not belong to thread ${input.expectedParentThreadId}`,
      )
    }
    const answered = this.store.delegatedQuestions.answer(
      input.questionId,
      input.answer,
      input.answeredBy,
    )
    const task = this.store.delegatedTasks.get(answered.taskId)
    if (
      task &&
      task.status === "waiting_question" &&
      this.store.delegatedQuestions.listPendingByChild(answered.childThreadId)
        .length === 0
    ) {
      this.store.delegatedTasks.update(task.id, { status: "running" })
    }
    this.cancelQueuedWakes(answered.parentThreadId, {
      questionId: answered.id,
    })
    this.questionWaiters.resolve(answered.id, {
      status: "answered",
      questionId: answered.id,
      answer: answered.answer,
      answeredBy: answered.answeredBy,
    })
    return answered
  }

  switchThreadAgent(
    threadId: string,
    agentProfileId: string,
  ): { thread: Thread; handoff: ContextHandoff | undefined } {
    const thread = this.store.threads.setActiveAgent(threadId, agentProfileId)
    const handoff = buildProviderSwitchHandoff(this.store, {
      threadId,
      targetAgentProfileId: agentProfileId,
    })
    return { thread, handoff }
  }

  async mergeBackFork(
    sourceThreadId: string,
    targetThreadId?: string,
  ): Promise<{
    sourceThreadId: string
    targetThreadId: string
    summaryText: string
    handoff: ContextHandoff
  }> {
    const source = this.store.threads.get(sourceThreadId)
    if (!source) throw new Error(`thread ${sourceThreadId} not found`)
    if (source.relationshipToParent !== "fork") {
      throw new Error(`thread ${sourceThreadId} is not a fork`)
    }
    const resolvedTargetId = targetThreadId ?? source.parentThreadId
    if (!resolvedTargetId) {
      throw new Error(`thread ${sourceThreadId} has no parent target thread`)
    }
    const target = this.store.threads.get(resolvedTargetId)
    if (!target) throw new Error(`thread ${resolvedTargetId} not found`)
    if (target.workspaceId !== source.workspaceId) {
      throw new Error(
        `cannot merge fork ${sourceThreadId} into target ${resolvedTargetId} from a different workspace`,
      )
    }
    if (target.channelId !== source.channelId) {
      throw new Error(
        `cannot merge fork ${sourceThreadId} into target ${resolvedTargetId} from a different channel`,
      )
    }
    const channel = this.store.channels.get(target.channelId)
    if (!channel) throw new Error(`channel ${target.channelId} not found`)
    const lead = this.resolveLeadAgent(target, channel)
    const delta = buildForkDeltaSummary(this.store, {
      sourceThreadId,
      targetThreadId: resolvedTargetId,
    })
    const handoff = await this.enqueue(resolvedTargetId, () =>
      this.store.contextHandoffs.record({
        workspaceId: target.workspaceId,
        threadId: resolvedTargetId,
        targetAgentProfileId: lead.id,
        strategy: "fork_delta",
        coveredFromSeq: delta.coveredFromSeq,
        coveredToSeq: delta.coveredToSeq,
        omittedMessageIds: delta.omittedMessageIds,
        renderedText: delta.summaryText,
        deliveryStatus: "pending",
      }),
    )
    await this.enqueue(resolvedTargetId, () =>
      this.store.messages.append({
        threadId: resolvedTargetId,
        authorType: "system",
        authorLabel: "system",
        notice: {
          kind: "fork_merged",
          sourceThreadId,
          sourceTitle: source.title,
          targetThreadId: resolvedTargetId,
          handoffId: handoff.id,
          summary: delta.noticeSummary,
          hasDelta: delta.coveredToSeq > 0,
        },
        body: `Merged fork ${sourceThreadId} back into ${resolvedTargetId}.`,
      }),
    )
    return {
      sourceThreadId,
      targetThreadId: resolvedTargetId,
      summaryText: delta.summaryText,
      handoff,
    }
  }

  /**
   * Atomic cascading Stop: advances the thread's `stoppedThroughSequence`
   * watermark, cancels pending decision gates and delegated questions,
   * clears queued human messages, steering notes, and queued wakes, cancels
   * active turns and live ACP handles, and cascades to cancel all active
   * delegated child tasks with `completionWake: "none"`.
   */
  async stopThread(threadId: string): Promise<StopThreadResult> {
    return this.stopThreadInternal(threadId, new Set())
  }

  private async stopThreadInternal(
    threadId: string,
    visited: Set<string>,
  ): Promise<StopThreadResult> {
    if (visited.has(threadId)) {
      return { cancelledTurnIds: [], stoppedThroughSequence: 0 }
    }
    visited.add(threadId)

    const thread = this.store.threads.get(threadId)
    if (!thread) throw new Error(`thread ${threadId} not found`)
    this.bumpStopEpoch(threadId)

    const { cancelledTurnIds, stoppedThroughSequence, childThreadIds } =
      await this.enqueue(threadId, () => {
        const maxSeq =
          this.store.messages.listByThread(threadId).at(-1)?.sequence ?? 0
        this.store.memberSessions.advanceStoppedThrough(threadId, maxSeq)

        for (const gate of this.store.gates.listPending()) {
          if (gate.threadId !== threadId || gate.turnId) continue
          try {
            this.store.gates.cancel(gate.id)
          } catch {
            // Settled concurrently — already terminal.
          }
        }
        this.cancelPendingQuestionsForChild(threadId)
        for (const question of this.store.delegatedQuestions.listPendingByParent(
          threadId,
        )) {
          this.cancelSingleQuestion(question.id)
        }
        this.queuedByThread.delete(threadId)
        this.steeringByThread.delete(threadId)
        this.queuedWakesByThread.delete(threadId)

        const childThreadIds: string[] = []
        for (const task of this.store.delegatedTasks.listByParent(threadId)) {
          if (isTerminalTaskStatus(task.status)) continue
          this.store.delegatedTasks.update(task.id, {
            status: "cancelled",
            completionWake: "none",
            errorMessage: "Stopped by parent thread",
          })
          this.taskAbortControllers.get(task.id)?.abort()
          this.taskAbortControllers.delete(task.id)
          this.cancelPendingQuestionsForChild(task.childThreadId)
          this.taskWaiters.resolve(task.id, undefined)
          childThreadIds.push(task.childThreadId)
        }

        const cancelledTurnIds: string[] = []
        for (const turn of this.store.turns.listByThread(threadId)) {
          if (
            turn.status !== "running" &&
            turn.status !== "queued" &&
            turn.status !== "waiting_gate"
          ) {
            continue
          }
          try {
            this.store.turns.cancel(turn.id)
            cancelledTurnIds.push(turn.id)
          } catch {
            // Finished between listing and cancel.
          }
        }
        const stoppedThroughSequence = Math.max(
          maxSeq,
          ...this.store.memberSessions
            .listByThread(threadId)
            .map((session) => session.stoppedThroughSequence),
          0,
        )
        return { cancelledTurnIds, stoppedThroughSequence, childThreadIds }
      })

    const acp = this.getAcp()
    try {
      if (acp) {
        const liveHandles = acp.listHandles()
        for (const turnId of cancelledTurnIds) {
          const turn = this.store.turns.get(turnId)
          const session = turn
            ? this.store.memberSessions.getByThreadAgent(
                threadId,
                turn.agentProfileId,
              )
            : undefined
          const handle =
            session?.acpSessionId !== undefined
              ? liveHandles.find(
                  (candidate) =>
                    candidate.acpSessionId === session.acpSessionId &&
                    candidate.threadId === threadId,
                )
              : undefined
          if (handle) await acp.cancel(handle.handleId)
        }
      }
    } finally {
      for (const turnId of cancelledTurnIds) {
        this.releaseBusy(threadId, turnId)
      }
    }

    for (const childThreadId of childThreadIds) {
      if (this.store.threads.get(childThreadId)) {
        await this.stopThreadInternal(childThreadId, visited)
      }
    }

    return { cancelledTurnIds, stoppedThroughSequence }
  }

  private resolveLeadAgent(thread: Thread, channel: Channel): AgentProfile {
    if (thread.activeAgentProfileId !== undefined) {
      const active = this.store.agents.get(thread.activeAgentProfileId)
      if (active && active.archivedAt === undefined) return active
    }
    const lead = this.store.agents.get(channel.leadAgentId)
    if (lead) return lead
    throw new Error(`channel ${channel.id} lead member not found`)
  }

  private resolveMentionedTeammates(
    channel: Channel,
    workspaceId: string,
    body: string,
    explicitIds?: string[],
  ): AgentProfile[] {
    const result: AgentProfile[] = []
    const seen = new Set<string>()
    const add = (agent: AgentProfile | undefined) => {
      if (!agent || agent.archivedAt !== undefined) return
      if (agent.workspaceId !== workspaceId) return
      if (!channel.memberAgentIds.includes(agent.id) || seen.has(agent.id))
        return
      seen.add(agent.id)
      result.push(agent)
    }

    if (explicitIds?.length) {
      for (const id of explicitIds) {
        add(this.store.agents.get(id))
      }
    }

    const activeMembers = channel.memberAgentIds
      .map((id) => this.store.agents.get(id))
      .filter(
        (agent): agent is AgentProfile =>
          agent !== undefined && agent.archivedAt === undefined,
      )
    const byName = new Map(activeMembers.map((agent) => [agent.name, agent]))
    for (const mentioned of parseMentionTargets(body, byName)) {
      add(mentioned)
    }
    return result
  }

  private checkTaskBinding(task: DelegatedTask, thread: Thread, cwd?: string) {
    if (task.isolation !== "worktree") return
    const wt = task.worktreeId
      ? this.store.worktrees.get(task.worktreeId)
      : undefined
    if (
      wt?.status !== "active" ||
      thread.worktreeId !== wt.id ||
      thread.id !== task.childThreadId ||
      wt.workspaceId !== thread.workspaceId ||
      (cwd !== undefined && wt.path !== cwd)
    )
      throw new Error("Delegated worktree binding changed")
  }

  private async launchDelegatedChild(opts: {
    taskId: string
    parentThreadId: string
    childThreadId: string
    targetAgent: AgentProfile
    trigger: Message
    cwd: string
    rootRequestId: string
    abortController: AbortController
  }): Promise<void> {
    let releaseSlot: (() => void) | undefined
    try {
      releaseSlot = await this.limiter.acquire(
        opts.parentThreadId,
        opts.targetAgent.providerId,
        opts.abortController.signal,
      )
      const latestTask = this.store.delegatedTasks.get(opts.taskId)
      if (!latestTask || isTerminalTaskStatus(latestTask.status)) {
        return
      }
      const childThread = this.store.threads.get(opts.childThreadId)
      if (!childThread) {
        throw new Error(`child thread ${opts.childThreadId} not found`)
      }
      this.checkTaskBinding(latestTask, childThread, opts.cwd)
      this.store.delegatedTasks.update(opts.taskId, { status: "running" })
      await this.dispatchTurn({
        thread: childThread,
        ceiling: latestTask.permissionPolicy,
        agent: opts.targetAgent,
        trigger: opts.trigger,
        cwd: opts.cwd,
        ...(childThread.permissionPolicyCeiling !== "readonly" &&
        opts.targetAgent.permissionPolicy !== "readonly"
          ? { lockPath: opts.cwd }
          : {}),
        rootRequestId: opts.rootRequestId,
      })
      this.limiter.recordSuccess(opts.targetAgent.providerId)
    } catch (error) {
      if (!opts.abortController.signal.aborted) {
        this.limiter.recordError(opts.targetAgent.providerId, error)
      }
      const current = this.store.delegatedTasks.get(opts.taskId)
      if (
        current &&
        (current.status === "queued" ||
          current.handoffVersion ===
            this.handoffVersionByTrigger.get(opts.trigger)) &&
        !isTerminalTaskStatus(current.status)
      ) {
        const message = error instanceof Error ? error.message : String(error)
        const cancelled = opts.abortController.signal.aborted
        this.store.delegatedTasks.update(opts.taskId, {
          status: cancelled ? "cancelled" : "failed",
          errorMessage: message,
        })
        if (current.status === "queued")
          this.queuedByThread.delete(opts.childThreadId)
        this.cancelPendingQuestionsForChild(opts.childThreadId)
        this.taskWaiters.resolve(opts.taskId, undefined)
        if (!cancelled && current.completionWake === "always") {
          this.enqueueParentWake(current.parentThreadId, {
            kind: "completion",
            taskId: current.id,
            title: current.title,
            status: "failed",
            errorMessage: message,
          })
        }
      }
    } finally {
      releaseSlot?.()
      this.taskAbortControllers.delete(opts.taskId)
    }
  }

  private async awaitDelegatedTask(
    taskId: string,
    timeoutMs?: number,
    worktreePath?: string,
  ): Promise<DelegatedTaskView> {
    const bounded = Math.min(
      Math.max(MIN_WAIT_TIMEOUT_MS, timeoutMs ?? DEFAULT_WAIT_TIMEOUT_MS),
      MAX_WAIT_TIMEOUT_MS,
    )
    const getTask = () => {
      const task = this.store.delegatedTasks.get(taskId)
      if (!task) throw new Error(`delegated task ${taskId} not found`)
      return task
    }
    let current = getTask()
    const initial = this.buildDelegatedTaskView(current, { worktreePath })
    if (isTerminalTaskStatus(current.status)) return initial

    let waitTimedOut = false
    if (!initial.pendingQuestionId && !initial.pendingGateId) {
      try {
        await this.taskWaiters.wait(taskId, { timeoutMs: bounded })
      } catch (error) {
        if (!(error instanceof DOMException && error.name === "TimeoutError"))
          throw error
        waitTimedOut = true
      }
      current = getTask()
    }

    // The Lead no longer waits inline once a question, gate or timeout returns.
    const task =
      !isTerminalTaskStatus(current.status) &&
      current.completionWake === "settled_only"
        ? this.store.delegatedTasks.update(taskId, { completionWake: "always" })
        : current
    return this.buildDelegatedTaskView(task, {
      worktreePath,
      waitTimedOut,
    })
  }

  private buildDelegatedTaskView(
    task: DelegatedTask,
    extra: { worktreePath?: string; waitTimedOut?: boolean } = {},
  ): DelegatedTaskView {
    const target = this.store.agents.get(task.targetAgentProfileId)
    const worktreePath =
      extra.worktreePath ??
      (task.worktreeId
        ? this.store.worktrees.get(task.worktreeId)?.path
        : undefined)
    const pendingQuestion = this.store.delegatedQuestions.listPendingByChild(
      task.childThreadId,
    )[0]
    const pendingGate = this.store.gates
      .listPending(task.workspaceId)
      .find((gate) => gate.threadId === task.childThreadId)
    const showNext =
      !isTerminalTaskStatus(task.status) && task.completionWake === "always"
    return {
      taskId: task.id,
      childThreadId: task.childThreadId,
      targetAgentProfileId: task.targetAgentProfileId,
      targetAgentName: target?.name ?? task.targetAgentProfileId,
      title: task.title,
      status: task.status,
      isolation: task.isolation,
      mode: task.mode,
      completionWake: task.completionWake,
      permissionPolicy: task.permissionPolicy,
      ...(task.worktreeId !== undefined ? { worktreeId: task.worktreeId } : {}),
      ...(worktreePath !== undefined ? { worktreePath } : {}),
      ...(task.resultSummary !== undefined
        ? { resultSummary: task.resultSummary }
        : {}),
      ...(task.errorMessage !== undefined
        ? { errorMessage: task.errorMessage }
        : {}),
      ...(pendingQuestion !== undefined
        ? { pendingQuestionId: pendingQuestion.id }
        : {}),
      ...(pendingGate !== undefined ? { pendingGateId: pendingGate.id } : {}),
      ...(extra.waitTimedOut ? { waitTimedOut: true } : {}),
      handoffVersion: task.handoffVersion,
      ...(showNext ? { next: RUNNING_TASK_NEXT } : {}),
    }
  }

  private cancelSingleQuestion(questionId: string): void {
    try {
      this.store.delegatedQuestions.cancel(questionId)
    } catch {
      // Already settled.
    }
    this.questionWaiters.resolve(questionId, {
      status: "cancelled",
      questionId,
    })
  }

  private cancelPendingQuestionsForChild(childThreadId: string): void {
    for (const question of this.store.delegatedQuestions.listPendingByChild(
      childThreadId,
    )) {
      this.cancelSingleQuestion(question.id)
    }
  }

  private cancelQueuedWakes(
    parentThreadId: string,
    filter: { taskId?: string; questionId?: string },
  ): void {
    const queue = this.queuedWakesByThread.get(parentThreadId)
    if (!queue) return
    const next = queue.filter((item) => {
      if (filter.questionId !== undefined) {
        return !(
          item.kind === "question" && item.questionId === filter.questionId
        )
      }
      if (filter.taskId !== undefined) {
        return item.taskId !== filter.taskId
      }
      return true
    })
    if (next.length === 0) {
      this.queuedWakesByThread.delete(parentThreadId)
    } else {
      this.queuedWakesByThread.set(parentThreadId, next)
    }
  }

  private enqueueParentWake(
    parentThreadId: string,
    item: QueuedWakeItem,
  ): void {
    if (!this.store.threads.get(parentThreadId)) return
    const queue = this.queuedWakesByThread.get(parentThreadId) ?? []
    queue.push(item)
    this.queuedWakesByThread.set(parentThreadId, queue)
    if (!this.isThreadBusy(parentThreadId)) {
      void this.drainThread(parentThreadId)
    }
  }

  private onSubagentTurnSettled(
    thread: Thread,
    finished: Turn | undefined,
    error: unknown,
    expectedHandoffVersion: number,
  ): void {
    const task = this.store.delegatedTasks.getByChildThread(thread.id)
    if (!task) return
    // Cancellation has no generation field in the reducer.
    if (
      finished?.status === "cancelled" &&
      task.handoffVersion !== expectedHandoffVersion
    )
      return
    const now = new Date().toISOString()
    const transition = reduceDelegatedTask(
      delegatedTaskToLifecycleState(task),
      finished?.status === "completed"
        ? {
            type: "complete",
            now,
            expectedHandoffVersion,
            resultSummary: truncateSummary(finished.completedReply ?? ""),
          }
        : finished?.status === "cancelled"
          ? { type: "cancel", now }
          : {
              type: "fail",
              now,
              expectedHandoffVersion,
              errorMessage:
                error instanceof Error
                  ? error.message
                  : String(error ?? "Delegated turn failed"),
            },
    )
    if (transition.kind !== "accepted") return
    const { status, resultSummary, errorMessage } = transition.state
    const updated = this.store.delegatedTasks.update(task.id, {
      status,
      resultSummary,
      errorMessage,
    })

    this.cancelPendingQuestionsForChild(thread.id)
    this.taskWaiters.resolve(updated.id, undefined)

    if (updated.completionWake === "always" && updated.status !== "cancelled") {
      this.enqueueParentWake(updated.parentThreadId, {
        kind: "completion",
        taskId: updated.id,
        title: updated.title,
        status: updated.status,
        ...(updated.resultSummary !== undefined
          ? { resultSummary: updated.resultSummary }
          : {}),
        ...(updated.errorMessage !== undefined
          ? { errorMessage: updated.errorMessage }
          : {}),
      })
    }
  }

  private async dispatchTurn(opts: {
    thread: Thread
    agent: AgentProfile
    trigger: Message
    cwd: string
    ceiling?: PermissionPolicy
    lockPath?: string
    rootRequestId: string
    requireApproval?: boolean
    spawnedChildThreads?: Thread[]
    mentionedAgents?: AgentProfile[]
    wakeBatch?: { ids: Set<string>; body: string }
  }): Promise<Turn> {
    const acp = this.mustAcp()
    const { thread, agent, trigger } = opts
    const expectedHandoffVersion =
      thread.relationshipToParent === "subagent"
        ? (this.handoffVersionByTrigger.get(trigger) ??
          this.store.delegatedTasks.getByChildThread(thread.id)?.handoffVersion)
        : undefined

    // Queued dispatches, wakes and initial child launches enter here directly.
    this.acquireBusy(thread.id, trigger.id)
    const { session, turn } = await this.enqueue(thread.id, () => {
      const delegated =
        thread.relationshipToParent === "subagent"
          ? this.store.delegatedTasks.getByChildThread(thread.id)
          : undefined
      if (delegated) {
        const fresh = this.store.threads.get(thread.id)
        if (!fresh || delegated.status === "cancelled")
          throw new Error("Child no longer available")
        this.checkTaskBinding(delegated, fresh, opts.cwd)
      }
      const session = this.memberSession(thread.id, agent.id)
      const turn = this.store.turns.start({
        threadId: thread.id,
        memberSessionId: session.id,
        agentProfileId: agent.id,
        triggerMessageId: trigger.id,
        triggerSequence: trigger.sequence,
      })
      this.acquireBusy(thread.id, turn.id)
      return { session, turn }
    }).finally(() => this.releaseBusy(thread.id, trigger.id))

    let settledTurn: Turn | undefined
    let settledError: unknown
    try {
      const release = opts.lockPath
        ? await this.mustWorktree().acquireWriteLock(opts.lockPath, turn.id)
        : undefined
      const current = this.store.turns.get(turn.id)
      const watermark =
        this.store.memberSessions.getByThreadAgent(thread.id, agent.id)
          ?.stoppedThroughSequence ?? 0
      const stopCut =
        current?.status !== "running" ||
        (turn.triggerSequence > 0 && watermark >= turn.triggerSequence)
      if (stopCut) {
        if (current?.status === "running") {
          try {
            this.store.turns.cancel(turn.id)
          } catch {
            // Settled concurrently — already terminal.
          }
        }
        release?.()
        settledTurn = this.store.turns.get(turn.id) ?? current
        return settledTurn as Turn
      }
      try {
        const storedAgent = this.store.agents.get(agent.id) ?? agent
        const activeAgent: AgentProfile =
          agent.permissionPolicy === "readonly"
            ? { ...storedAgent, permissionPolicy: "readonly" }
            : storedAgent
        const activeSession =
          this.store.memberSessions.getByThreadAgent(thread.id, agent.id) ??
          session
        const basePermissionPolicy = opts.requireApproval
          ? clampPermissionPolicy(activeAgent.permissionPolicy, "ask")
          : activeAgent.permissionPolicy
        const effectivePermissionPolicy = clampPermissionPolicy(
          clampPermissionPolicy(
            basePermissionPolicy,
            thread.permissionPolicyCeiling ?? "full_access",
          ),
          opts.ceiling ?? "full_access",
        )
        this.activeTurnCeilingByTurnId.set(turn.id, effectivePermissionPolicy)
        const isSubagent = thread.relationshipToParent === "subagent"
        const targets = opts.mentionedAgents ?? []
        const fanout =
          targets.filter((a) => a.permissionPolicy !== "readonly").length >= 2
        if (fanout) {
          const tasks = await Promise.all(
            targets.map((target) =>
              this.startDelegation(
                {
                  parentThreadId: thread.id,
                  parentTurnId: turn.id,
                  parentAgentProfileId: agent.id,
                  targetAgent: target.id,
                  task: trigger.body,
                  mode: "async",
                },
                true,
              ),
            ),
          )
          for (const task of tasks) {
            const child = this.store.threads.get(task.childThreadId)
            if (child) opts.spawnedChildThreads?.push(child)
          }
        }
        const collab = this.getCollab()
        const { instructions } = collabPolicy(
          this.options,
          {
            workspaceId: thread.workspaceId,
            channelId: thread.channelId,
            agentProfileId: activeAgent.id,
            isSubagent,
            permissionPolicy: effectivePermissionPolicy,
          },
          !!collab,
        )
        const instructionPolicyHash = hashOrchestrationPolicy(instructions)
        const config = trigger.executionConfig
        if (config && config.agentProfileId !== activeAgent.id)
          throw new Error("Execution agent changed")
        const openSessionOpts = (
          resumeSessionId?: string,
        ): OpenSessionOptions => ({
          instructions,
          instructionPolicyHash,
          model: config?.model,
          configOptions: config?.configOptions,
          providerId: activeAgent.providerId,
          cwd: opts.cwd,
          permissionPolicy: effectivePermissionPolicy,
          ...(activeAgent.hostToolsPolicy !== undefined
            ? { hostToolsPolicy: activeAgent.hostToolsPolicy }
            : {}),
          ...(resumeSessionId !== undefined ? { resumeSessionId } : {}),
          store: this.store,
          workspaceId: thread.workspaceId,
          threadId: thread.id,
          agentProfileId: activeAgent.id,
          ...(collab !== undefined
            ? {
                mcpServers: [
                  collabMcpServerSpec(
                    {
                      threadId: thread.id,
                      agentProfileId: activeAgent.id,
                      isSubagent,
                    },
                    collab,
                  ),
                ],
                autoApproveMcpServerIds: [COLLAB_MCP_SERVER_ID],
              }
            : {}),
        })
        const needsReset = activeSession.needsSessionReset === true
        const resumed =
          (opts.ceiling === undefined ||
            opts.ceiling === thread.permissionPolicyCeiling) &&
          !activeSession.pendingForkPrefix &&
          !needsReset &&
          activeSession.status !== "error" &&
          !(
            opts.requireApproval === true &&
            activeAgent.permissionPolicy !== "ask"
          ) &&
          activeSession.acpSessionId !== undefined
        let resumedLive = false
        let handle: AcpSessionHandle
        try {
          handle = await acp.openSession(
            resumed
              ? openSessionOpts(activeSession.acpSessionId)
              : openSessionOpts(),
          )
          resumedLive =
            resumed && handle.acpSessionId === activeSession.acpSessionId
        } catch (error) {
          if (config) throw error
          handle = await acp.openSession(openSessionOpts())
        }
        const opened = await this.enqueue(thread.id, () => {
          const latestTurn = this.store.turns.get(turn.id)
          const latestWatermark =
            this.store.memberSessions.getByThreadAgent(
              thread.id,
              activeAgent.id,
            )?.stoppedThroughSequence ?? 0
          if (
            latestTurn?.status !== "running" ||
            (turn.triggerSequence > 0 &&
              latestWatermark >= turn.triggerSequence)
          ) {
            if (latestTurn?.status === "running") {
              try {
                this.store.turns.cancel(turn.id)
              } catch {
                // Settled concurrently — already terminal.
              }
            }
            return false
          }
          this.store.memberSessions.upsert({
            threadId: thread.id,
            agentProfileId: activeAgent.id,
            acpSessionId: handle.acpSessionId,
            status: "running",
          })
          return true
        })
        if (!opened) {
          try {
            await acp.cancel(handle.handleId)
          } catch {
            // Handle already closed or cancel unsupported.
          }
          settledTurn = this.store.turns.get(turn.id) ?? current
          return settledTurn as Turn
        }

        const handoffs = this.store.contextHandoffs.listByThreadAgent(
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
        const historyAfterSeq = Math.max(
          !rebuild && resumedLive && activeSession.lastSeenSequence > 0
            ? activeSession.lastSeenSequence
            : 0,
          sameThreadCoveredTo,
        )
        const increments = this.store.messages
          .listByThread(
            thread.id,
            historyAfterSeq > 0 ? historyAfterSeq : undefined,
          )
          .filter((message) => message.sequence <= trigger.sequence)
        const channel = this.store.channels.get(thread.channelId)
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
            !opts.wakeBatch?.ids.has(m.id) &&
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
            ? formatQuotedRoomHistory(
                priorIncrements,
                this.turnsByMessage(thread.id),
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
              "The mentioned agents already have isolated assignments. Coordinate their results as Lead without duplicating their work.",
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
            opts.wakeBatch?.body ?? escapePromptTags(trigger.body),
          )
          const sections: string[] = []
          if (trigger.authorLabel === "system") {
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
          bodyPrompt = `${formatQuotedRoomHistory([trigger], this.turnsByMessage(thread.id))}\n\n${wakeNote(activeAgent, trigger)}`
        }
        const personaHash = personaConfigHash(activeAgent)
        const personaBlock = formatAgentPersonaBlock({
          ...activeAgent,
          permissionPolicy: effectivePermissionPolicy,
        })
        const shouldInjectPersona =
          !resumedLive ||
          needsReset ||
          activeSession.appliedPersonaHash !== personaHash
        const segments: PromptSegment[] = []
        if (shouldInjectPersona && personaBlock)
          segments.push({ kind: "authority", text: personaBlock })
        segments.push({
          kind: "authority",
          text:
            handle.mcpSkippedCount > 0
              ? renderOrchestrationInstructions({
                  isSubagent,
                  isChannel,
                  hasTeammates: false,
                  mcpAttached: false,
                  tools: [],
                })
              : instructions,
        })
        if (activeSession.pendingForkPrefix)
          segments.push({
            kind: "contract",
            text: activeSession.pendingForkPrefix,
          })
        if (contract && !initialContract)
          segments.push({ kind: "contract", text: contract.renderedText })
        const admitted: ContextHandoff[] = []
        for (const [index, text] of handoffParts.entries())
          segments.push({
            kind: "handoff",
            text,
            onAdmitted: () => admitted.push(selectedHandoffs[index]),
          })
        if (priorHistoryBlock)
          segments.push({ kind: "history", text: priorHistoryBlock })
        segments.push({
          kind: trigger.authorType === "human" ? "request" : "contract",
          text: bodyPrompt,
        })
        const teammates = targets.filter((a) => a.id !== agent.id)
        if (!fanout && teammates.length > 0)
          segments.push({
            kind: "authority",
            text: formatDelegationDirective(teammates),
          })

        const imageBlocks: Array<{
          type: "image"
          uri: string
          mimeType?: string
        }> = []
        if (trigger.artifactIds?.length) {
          const artifactsById = new Map(
            this.store.artifacts
              .listByThread(thread.id)
              .map((art) => [art.id, art]),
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
        const promptText = planPromptSegments(segments, PROMPT_BYTE_CAP)
        const blocks: PromptBlock[] = [
          { type: "text", text: promptText },
          ...imageBlocks,
        ]
        const result = await acp.sendPrompt(handle.handleId, {
          blocks,
          turnId: turn.id,
          onEvent: (event) => {
            this.store.turnEvents.append({
              turnId: turn.id,
              kind: event.kind,
              payload: event.payload,
              ...(event.parentId !== undefined
                ? { parentId: event.parentId }
                : {}),
            })
          },
        })

        const deliveredSequence = Math.max(
          increments.at(-1)?.sequence ?? 0,
          trigger.sequence,
          sameThreadCoveredTo,
        )
        await this.enqueue(thread.id, () => {
          const currentTurn = this.store.turns.get(turn.id)
          if (
            currentTurn?.status !== "running" &&
            currentTurn?.status !== "waiting_gate"
          )
            return
          for (const handoff of admitted) {
            this.store.contextHandoffs.markDelivered(
              handoff.id,
              handle.acpSessionId,
              turn.id,
            )
          }
          const replyMessage = this.store.messages.append({
            threadId: thread.id,
            authorType: "agent",
            authorLabel: activeAgent.name,
            agentProfileId: activeAgent.id,
            body: result.text,
            rootRequestId: opts.rootRequestId,
            hopCount: trigger.hopCount,
          })
          this.store.turns.complete({
            turnId: turn.id,
            completedReply: result.text,
            ...(result.tokenUsage !== undefined
              ? { tokenUsage: result.tokenUsage }
              : {}),
            durationMs: result.durationMs,
            clearPendingForkPrefix:
              activeSession.pendingForkPrefix || undefined,
            // Skip our own reply only when contiguous with delivered history.
            lastSeenSequence:
              replyMessage.sequence === deliveredSequence + 1
                ? replyMessage.sequence
                : deliveredSequence,
          })
          const latestAgent = this.store.agents.get(activeAgent.id)
          if (
            shouldInjectPersona &&
            latestAgent &&
            personaConfigHash(latestAgent) === personaHash
          ) {
            this.store.memberSessions.markPersonaApplied(
              thread.id,
              activeAgent.id,
              personaHash,
            )
          }
        })
        settledTurn = this.store.turns.get(turn.id)
      } finally {
        release?.()
      }
      return settledTurn as Turn
    } catch (error) {
      settledError = error
      await this.enqueue(thread.id, () => {
        const currentTurn = this.store.turns.get(turn.id)
        if (
          currentTurn?.status === "running" ||
          currentTurn?.status === "waiting_gate"
        ) {
          this.store.turns.fail(
            turn.id,
            error instanceof Error ? error.message : String(error),
          )
        }
      })
      settledTurn = this.store.turns.get(turn.id)
      throw error
    } finally {
      const settledCeiling = this.activeTurnCeilingByTurnId.get(turn.id)
      this.activeTurnCeilingByTurnId.delete(turn.id)
      this.releaseBusy(thread.id, turn.id)
      const cursor = this.steerCursorByTurn.get(turn.id) ?? 0
      this.steerCursorByTurn.delete(turn.id)
      if (
        expectedHandoffVersion !== undefined &&
        settledTurn?.status !== "cancelled"
      ) {
        const unread = this.steeringByThread
          .get(thread.id)
          ?.filter(
            (note) => note.sequence > cursor && note.authorType === "system",
          )
        if (unread?.length) {
          const task = this.store.delegatedTasks.getByChildThread(thread.id)
          if (task && task.status !== "cancelled") {
            const { message } = this.followUp(
              task,
              unread.map((note) => note.body).join("\n\n"),
            )
            this.queueIntent({
              lead: agent,
              message,
              ceiling: settledCeiling,
              rootRequestId: opts.rootRequestId,
            })
          }
        }
      }
      // Keep notes for concurrent readers only until the last turn exits.
      if (!this.isThreadBusy(thread.id)) this.steeringByThread.delete(thread.id)
      if (expectedHandoffVersion !== undefined) {
        this.onSubagentTurnSettled(
          thread,
          settledTurn,
          settledError,
          expectedHandoffVersion,
        )
      }
      await this.drainThread(thread.id)
    }
  }

  private memberSession(threadId: string, agentId: string) {
    return (
      this.store.memberSessions.getByThreadAgent(threadId, agentId) ??
      this.store.memberSessions.upsert({
        threadId,
        agentProfileId: agentId,
      })
    )
  }

  private turnsByMessage(threadId: string): Map<string, Turn> {
    const map = new Map<string, Turn>()
    for (const turn of this.store.turns.listByThread(threadId)) {
      if (turn.triggerMessageId && turn.completedReply !== undefined) {
        map.set(turn.triggerMessageId, turn)
      }
    }
    return map
  }

  private writableRoot(thread: Thread, workspace: Workspace): string {
    if (thread.worktreeId !== undefined) {
      const worktree = this.store.worktrees.get(thread.worktreeId)
      if (worktree?.status === "active") return worktree.path
    }
    return thread.repoPath ?? workspace.rootPath
  }

  private mustWorktree(): ChannelWorktreeHost {
    const worktree = this.getWorktree()
    if (!worktree) {
      throw new Error(
        "@core/worktree is not mounted: writer turns require the write lock",
      )
    }
    return worktree
  }

  private mustAcp(): ChannelAcpHost {
    const acp = this.getAcp()
    if (!acp) {
      throw new Error(
        "@core/acp-runtime is not mounted: cannot dispatch channel turns",
      )
    }
    return acp
  }

  private acquireBusy(threadId: string, turnId: string): void {
    const set = this.busyTurnsByThread.get(threadId) ?? new Set<string>()
    set.add(turnId)
    this.busyTurnsByThread.set(threadId, set)
  }

  private releaseBusy(threadId: string, turnId: string): void {
    const set = this.busyTurnsByThread.get(threadId)
    if (!set) return
    set.delete(turnId)
    if (set.size === 0) this.busyTurnsByThread.delete(threadId)
  }

  private getStopEpoch(threadId: string): number {
    return this.stopEpochByThread.get(threadId) ?? 0
  }

  private bumpStopEpoch(threadId: string): number {
    const next = this.getStopEpoch(threadId) + 1
    this.stopEpochByThread.set(threadId, next)
    return next
  }

  private isParentTurnActive(
    parentThreadId: string,
    parentTurnId: string,
  ): boolean {
    const turn = this.store.turns.get(parentTurnId)
    return (
      turn !== undefined &&
      turn.threadId === parentThreadId &&
      (turn.status === "running" || turn.status === "waiting_gate")
    )
  }

  private async safeNotice(threadId: string, body: string): Promise<void> {
    try {
      await this.appendLedgerMessage({
        threadId,
        authorType: "system",
        authorLabel: "system",
        body,
      })
    } catch {
      // Ledger itself is unwinding.
    }
  }

  private async drainThread(threadId: string): Promise<void> {
    if (this.drainingThreads.has(threadId)) return
    this.drainingThreads.add(threadId)
    let reschedule = false
    try {
      while (!this.isThreadBusy(threadId)) {
        const queuedIntent = this.queuedByThread.get(threadId)?.shift()
        if (queuedIntent) {
          const epoch = this.getStopEpoch(threadId)
          const thread = this.store.threads.get(threadId)
          const channel = thread
            ? this.store.channels.get(thread.channelId)
            : undefined
          const workspace = thread
            ? this.store.workspaces.get(thread.workspaceId)
            : undefined
          if (!thread || !channel || !workspace) return
          if (this.getStopEpoch(threadId) !== epoch) return
          await this.dispatchIntent(thread, workspace, queuedIntent)
          continue
        }
        this.queuedByThread.delete(threadId)

        const pendingWakes = this.queuedWakesByThread.get(threadId)
        if (!pendingWakes || pendingWakes.length === 0) {
          this.queuedWakesByThread.delete(threadId)
          return
        }
        const epoch = this.getStopEpoch(threadId)
        const thread = this.store.threads.get(threadId)
        const channel = thread
          ? this.store.channels.get(thread.channelId)
          : undefined
        const workspace = thread
          ? this.store.workspaces.get(thread.workspaceId)
          : undefined
        if (!thread || !channel || !workspace) return
        const wakeMessage = await this.enqueue(threadId, () => {
          if (this.getStopEpoch(threadId) !== epoch) return undefined
          const wakes = this.queuedWakesByThread.get(threadId)
          if (!wakes || wakes.length === 0) {
            this.queuedWakesByThread.delete(threadId)
            return undefined
          }
          const batch = wakes.splice(0)
          this.queuedWakesByThread.delete(threadId)
          const body = formatCoalescedWakeBatch(batch)
          if (!body) return undefined
          const ids = new Set<string>()
          let wake: Message | undefined
          for (const item of batch) {
            const task = this.store.delegatedTasks.get(item.taskId)
            if (!task) continue
            const fields = {
              taskId: item.taskId,
              title: item.title,
              childThreadId: task.childThreadId,
            }
            const append = (notice: NonNullable<Message["notice"]>) =>
              this.store.messages.append({
                threadId,
                authorType: "system",
                authorLabel: "system",
                body:
                  item.kind === "question"
                    ? `Delegated task ${item.taskId} is waiting on question ${item.questionId}.`
                    : `Delegated task ${item.taskId} ${item.status}.`,
                notice,
              })
            if (item.kind === "question") {
              wake = append({
                kind: "delegation_question",
                ...fields,
                questionId: item.questionId,
              })
            } else if (
              item.status === "completed" ||
              item.status === "failed" ||
              item.status === "cancelled"
            ) {
              const summary = item.resultSummary ?? item.errorMessage
              wake = append({
                kind: "delegation_settled",
                ...fields,
                status: item.status,
                ...(summary ? { summary } : {}),
              })
            }
            if (wake) ids.add(wake.id)
          }
          return wake && { trigger: wake, ids, body }
        })
        if (this.getStopEpoch(threadId) !== epoch) return
        if (!wakeMessage) continue
        const lead = this.resolveLeadAgent(thread, channel)
        const root = this.writableRoot(thread, workspace)
        if (this.getStopEpoch(threadId) !== epoch) return
        await this.dispatchTurn({
          thread,
          agent: lead,
          trigger: wakeMessage.trigger,
          wakeBatch: wakeMessage,
          cwd: root,
          ...(lead.permissionPolicy !== "readonly" ? { lockPath: root } : {}),
          rootRequestId: wakeMessage.trigger.id,
        })
      }
    } catch (error) {
      await this.safeNotice(
        threadId,
        `Queued message dispatch failed: ${
          error instanceof Error ? error.message : String(error)
        }`,
      )
    } finally {
      this.drainingThreads.delete(threadId)
      if (
        !this.isThreadBusy(threadId) &&
        ((this.queuedByThread.get(threadId)?.length ?? 0) > 0 ||
          (this.queuedWakesByThread.get(threadId)?.length ?? 0) > 0)
      ) {
        reschedule = true
      }
    }
    if (reschedule) {
      await this.drainThread(threadId)
    }
  }

  private enqueue<T>(threadId: string, op: () => T | Promise<T>): Promise<T> {
    return this.threadQueues.run(threadId, op)
  }
}

export interface ChannelBusConfig {
  getWorktree?: () => ChannelWorktreeHost | undefined
  getAcp?: () => ChannelAcpHost | undefined
  collab?: CollabBridgeEnv
}

/**
 * `ctx.channels` — Single-Lead DM + Channel/Thread ledger, delegation
 * lifecycle, coalesced wake reactors, and session-scoped collab MCP.
 */
export class ChannelBusService extends Service {
  readonly engine: ChannelBusEngine
  readonly gates: GateService
  readonly collab: CollabMcpRuntime

  constructor(ctx: Context, config: ChannelBusConfig = {}) {
    super(ctx, "channels")
    const host = ctx as HostContext
    const getWorktree = config.getWorktree ?? (() => resolveWorktreeHost(ctx))
    this.gates = new GateService({
      store: host.store,
      registerHook: (hook) => ctx.gates.registerHook(hook),
    })
    this.engine = new ChannelBusEngine({
      agentTools: host.agentTools,
      store: host.store,
      getWorktree,
      getAcp: config.getAcp ?? (() => resolveAcpHost(ctx)),
      getCollab:
        config.collab !== undefined
          ? () => config.collab
          : () => (rootContext(ctx) as HostContext).daemonEndpoint,
    })
    if (host.store.delegatedTasks.listActive().length > 0) {
      recoverStaleDelegations(host.store)
    }
    registerInspectAgent(host)
    const collabDeps: CollabMcpDeps = {
      agentTools: host.agentTools,
      audit: (record) => host.logger(JSON.stringify(record)),
      turnCeiling: (id) => this.engine.turnCeiling(id),
      store: host.store,
      engine: this.engine,
      gates: this.gates,
      getWorktree,
    }
    this.collab = new CollabMcpRuntime(collabDeps)
    this.registerSeams()
    this.ctx.effect(
      () => () => {
        this.engine.dispose()
        this.gates.dispose()
      },
      "channels.dispose",
    )
  }

  private registerSeams(): void {
    this.ctx.rpc.register({
      method: "channels.postHumanMessage",
      inputSchema: z.object({
        executionConfig: ExecutionConfigSchema.optional(),
        executionAttemptId: z.uuid().optional(),
        expectedAgentId: z.string().min(1).optional(),
        threadId: z.string().min(1),
        body: z.string().min(1),
        authorName: z.string().optional(),
        mode: z.enum(["steer", "queue"]).optional(),
        requireApproval: z.boolean().optional(),
        attachmentArtifactIds: z.array(z.string().min(1)).optional(),
        mentionedAgentIds: z.array(z.string().min(1)).optional(),
      }),
      handler: (params: unknown) => {
        const input = params as PostHumanMessageInput
        return this.engine.postHumanMessage(input)
      },
    })
    this.ctx.rpc.register({
      method: "channels.stopThread",
      inputSchema: z.object({
        threadId: z.string().min(1),
      }),
      handler: (params: unknown) => {
        const { threadId } = params as { threadId: string }
        return this.engine.stopThread(threadId)
      },
    })
    this.ctx.rpc.register({
      method: "gate.list",
      inputSchema: z
        .object({
          workspaceId: z.string().min(1).optional(),
          status: z
            .enum(["pending", "resolved", "cancelled", "all"])
            .optional(),
          limit: z.number().int().min(1).max(500).optional(),
        })
        .optional(),
      handler: (params: unknown) => {
        const filter = (params ?? {}) as {
          workspaceId?: string
          status?: "pending" | "resolved" | "cancelled" | "all"
          limit?: number
        }
        return this.gates.listGates(filter)
      },
    })
    this.ctx.rpc.register({
      method: "gate.listPending",
      inputSchema: z.object({ workspaceId: z.string().min(1).optional() }),
      handler: (params: unknown) => {
        const { workspaceId } = params as { workspaceId?: string }
        return this.gates.listPending(workspaceId)
      },
    })
    this.ctx.rpc.register({
      method: "gate.resolve",
      inputSchema: z.object({
        gateId: z.string().min(1),
        resolution: z.unknown(),
      }),
      handler: (params: unknown) => {
        const { gateId, resolution } = params as {
          gateId: string
          resolution: unknown
        }
        return this.gates.resolveGate(gateId, resolution, "human")
      },
    })
    this.ctx.rpc.register({
      method: "gate.cancel",
      inputSchema: z.object({ gateId: z.string().min(1) }),
      handler: (params: unknown) => {
        const { gateId } = params as { gateId: string }
        return this.gates.cancelGate(gateId)
      },
    })
    this.ctx.rpc.register({
      method: "collab.listTools",
      inputSchema: z.object({
        threadId: z.string().min(1),
        agentProfileId: z.string().min(1),
      }),
      handler: (params) =>
        this.collab.listTools(
          params as { threadId: string; agentProfileId: string },
        ),
    })
    this.ctx.rpc.register({
      method: "collab.invoke",
      inputSchema: z.object({
        tool: z.string().min(1),
        threadId: z.string().min(1),
        agentProfileId: z.string().min(1),
        params: z.unknown().optional(),
      }),
      handler: (params: unknown) => {
        const {
          tool,
          threadId,
          agentProfileId,
          params: toolParams,
        } = params as {
          tool: string
          threadId: string
          agentProfileId: string
          params?: unknown
        }
        return this.collab.invokeTool(
          tool,
          { threadId, agentProfileId },
          toolParams,
        )
      },
    })
    this.ctx.rpc.register({
      method: "delegation.list",
      inputSchema: z
        .object({
          workspaceId: z.string().min(1).optional(),
          parentThreadId: z.string().min(1).optional(),
        })
        .optional(),
      handler: (params: unknown) => {
        const host = this.ctx as HostContext
        const { workspaceId, parentThreadId } = (params ?? {}) as {
          workspaceId?: string
          parentThreadId?: string
        }
        if (parentThreadId !== undefined) {
          return host.store.delegatedTasks.listByParent(parentThreadId)
        }
        if (workspaceId !== undefined) {
          return host.store.delegatedTasks.listByWorkspace(workspaceId)
        }
        return host.store.delegatedTasks.listActive()
      },
    })
    this.ctx.rpc.register({
      method: "delegation.get",
      inputSchema: z.object({
        taskId: z.string().min(1),
      }),
      handler: (params: unknown) => {
        const { taskId } = params as { taskId: string }
        return this.engine.getDelegatedTaskById(taskId)
      },
    })
    this.ctx.rpc.register({
      method: "delegation.cancel",
      inputSchema: z.object({
        taskId: z.string().min(1),
        reason: z.string().optional(),
      }),
      handler: (params: unknown) => {
        const { taskId, reason } = params as {
          taskId: string
          reason?: string
        }
        return this.engine.cancelDelegatedTask({ taskId, reason })
      },
    })
    this.ctx.rpc.register({
      method: "delegation.send",
      inputSchema: z.object({
        parentThreadId: z.string().min(1),
        childThreadId: z.string().min(1),
        message: z.string().min(1),
        mode: z.enum(["steer", "queue", "auto"]).optional(),
        authorLabel: z.string().optional(),
      }),
      handler: (params: unknown) => {
        const input = params as SendToDelegatedTaskInput
        return this.engine.sendToDelegatedTask(input)
      },
    })
    this.ctx.rpc.register({
      method: "delegatedQuestion.list",
      inputSchema: z
        .object({
          workspaceId: z.string().min(1).optional(),
          parentThreadId: z.string().min(1).optional(),
          childThreadId: z.string().min(1).optional(),
          status: z.enum(["pending", "all"]).optional(),
        })
        .optional(),
      handler: (params: unknown) => {
        const host = this.ctx as HostContext
        const {
          workspaceId,
          parentThreadId,
          childThreadId,
          status = "pending",
        } = (params ?? {}) as {
          workspaceId?: string
          parentThreadId?: string
          childThreadId?: string
          status?: "pending" | "all"
        }
        if (childThreadId !== undefined) {
          return host.store.delegatedQuestions.listPendingByChild(childThreadId)
        }
        if (parentThreadId !== undefined) {
          return host.store.delegatedQuestions.listPendingByParent(
            parentThreadId,
          )
        }
        if (workspaceId !== undefined) {
          return host.store.delegatedQuestions.listByWorkspace(
            workspaceId,
            status,
          )
        }
        return []
      },
    })
    this.ctx.rpc.register({
      method: "delegatedQuestion.resolve",
      inputSchema: z.object({
        questionId: z.string().min(1),
        answer: z.string().min(1),
      }),
      handler: (params: unknown) => {
        const { questionId, answer } = params as {
          questionId: string
          answer: string
        }
        return this.engine.answerDelegatedQuestion({
          questionId,
          answer,
          answeredBy: "human",
        })
      },
    })
    this.ctx.rpc.register({
      method: "thread.switchAgent",
      inputSchema: z.object({
        threadId: z.string().min(1),
        agentProfileId: z.string().min(1),
      }),
      handler: (params: unknown) => {
        const { threadId, agentProfileId } = params as {
          threadId: string
          agentProfileId: string
        }
        return this.engine.switchThreadAgent(threadId, agentProfileId)
      },
    })
    this.ctx.rpc.register({
      method: "thread.mergeBack",
      inputSchema: z.object({
        sourceThreadId: z.string().min(1),
        targetThreadId: z.string().min(1).optional(),
      }),
      handler: (params: unknown) => {
        const { sourceThreadId, targetThreadId } = params as {
          sourceThreadId: string
          targetThreadId?: string
        }
        return this.engine.mergeBackFork(sourceThreadId, targetThreadId)
      },
    })
  }

  postHumanMessage(
    input: PostHumanMessageInput,
  ): Promise<PostHumanMessageResult> {
    return this.engine.postHumanMessage(input)
  }

  stopThread(threadId: string): Promise<StopThreadResult> {
    return this.engine.stopThread(threadId)
  }
}

/** Cordis component: registers `ctx.channels` with the patch entry config. */
export const ChannelBusPlugin = (
  ctx: Context,
  config: ChannelBusConfig = {},
): void => {
  new ChannelBusService(ctx, config)
}

export default ChannelBusPlugin

function resolveWorktreeHost(ctx: Context): ChannelWorktreeHost | undefined {
  try {
    const candidate: unknown = rootContext(ctx).worktree
    if (candidate instanceof WorktreeService) return candidate
    return undefined
  } catch {
    return undefined
  }
}

function resolveAcpHost(ctx: Context): ChannelAcpHost | undefined {
  try {
    const candidate: unknown = (
      rootContext(ctx) as unknown as Record<string, unknown>
    ).acp
    if (isChannelAcpHost(candidate)) return normalizeAcpHost(candidate)
    return undefined
  } catch {
    return undefined
  }
}

function normalizeAcpHost(candidate: unknown): ChannelAcpHost {
  const host = candidate as ChannelAcpHost & {
    pool?: { listHandles?: () => AcpSessionHandle[] }
  }
  if (
    typeof host.cancel === "function" &&
    typeof host.listHandles === "function"
  ) {
    return host
  }
  return {
    openSession: (opts) => host.openSession(opts),
    sendPrompt: (handleId, opts) => host.sendPrompt(handleId, opts),
    cancel: async (handleId) => {
      if (typeof host.cancel === "function") await host.cancel(handleId)
    },
    listHandles: () =>
      typeof host.listHandles === "function"
        ? host.listHandles()
        : (host.pool?.listHandles?.() ?? []),
  }
}

function isChannelAcpHost(value: unknown): value is ChannelAcpHost {
  if (!value || typeof value !== "object") return false
  const host = value as Partial<ChannelAcpHost>
  return (
    typeof host.openSession === "function" &&
    typeof host.sendPrompt === "function"
  )
}

declare module "cordis" {
  interface Context {
    channels: ChannelBusService
  }
}
