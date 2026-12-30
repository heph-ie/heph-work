import type {
  AcpCapabilities,
  AcpPermissionOption,
  ContextUsage,
  ExecutionConfig,
  PermissionPolicy,
  PromptBlock,
  Turn,
} from "@heph/protocol"

/**
 * Transport-level contract between `@core/acp-runtime` and its consumers
 * (channel-bus, workbench-ui). These types live in the plugin
 * because they describe the plugin's ACP-facing surface; persistence
 * shapes (`TurnEvent`, `DecisionGate`) stay canonical in `@heph/protocol`.
 */

export type ToolIntent =
  | "read"
  | "edit"
  | "delete"
  | "move"
  | "search"
  | "execute"
  | "think"
  | "fetch"
  | "switch_mode"
  | "other"

export type { AcpPermissionOption }
export type PermissionOptionKind = AcpPermissionOption["kind"]

/** A permission request surfaced by the agent mid-turn. */
export interface PermissionRequest {
  sessionId: string
  intent: ToolIntent
  title: string
  options: AcpPermissionOption[]
  /** Full ACP `session/request_permission` params, for audit trails. */
  raw: unknown
}

/** How a permission request was settled and by whom. */
export interface PermissionDecision {
  outcome: PermissionOptionKind | "cancelled"
  optionId?: string
  resolvedBy: "auto_policy" | "human_gate"
}

/**
 * Streaming process event for one turn. Consumers persist these as
 * `TurnEvent` rows; `kind` matches the protocol `TurnEventSchema` kinds.
 */
export interface TurnEventInput {
  kind:
    | "text_delta"
    | "tool_call"
    | "tool_result"
    | "diff"
    | "plan_step"
    | "thinking"
    | "error"
  payload: unknown
  parentId?: string
}

export interface PromptResult {
  stopReason: string
  turnId?: string
  text: string
  tokenUsage?: Turn["tokenUsage"]
  contextUsage?: ContextUsage
  durationMs: number
  compaction?: {
    compacted: boolean
    trigger?: "manual" | "auto"
    summary?: string
    beforeTokens?: number
    afterTokens?: number
  }
}

export type AcpSessionStatus =
  "connected" | "running" | "waiting_gate" | "held" | "closed"

export type AcpSessionHandle = OwnedSessionHandle | ForkSessionReference

export interface OwnedSessionHandle extends SessionIdentity {
  readonly kind: "owned"
  readonly availableCommands?: readonly AcpAvailableCommand[]
}

export interface ForkSessionReference extends SessionIdentity {
  readonly kind: "fork_reference"
}

interface SessionIdentity {
  handleId: string
  providerId: string
  acpSessionId: string
  workspaceId?: string
  threadId?: string
  permissionPolicy: PermissionPolicy
  capabilities: AcpCapabilities
  status: AcpSessionStatus
  /** MCP specs dropped because the agent cannot attach them. */
  mcpSkippedCount: number
}

/** Payload a human (or timeout fallback) resolves a permission gate with. */
export interface GateResolution {
  outcome: PermissionOptionKind | "cancelled"
  optionId?: string
}

export interface SendPromptOptions {
  /** The choices captured by the caller for this turn, before warm admission. */
  executionConfig?: ExecutionConfig
  blocks: PromptBlock[]
  turnId?: string
  /** Transfer this turn's writer lease to a surviving background task. */
  takeWriteLease?(): (() => void) | undefined
  onEvent?: (ev: TurnEventInput) => void
  /**
   * Notified for every permission request before it is settled. Only
   * invoked when a decision is NOT fully resolved by policy — readonly
   * auto-denial never calls it.
   */
  onPermission?: (req: PermissionRequest) => void
}

export interface AcpConfigOptionValue {
  value: string
  name: string
  description?: string
}

export interface AcpConfigOption {
  id: string
  name: string
  category?: string
  type?: string
  currentValue?: string
  options: AcpConfigOptionValue[]
}

export interface AcpModeOption {
  id: string
  name: string
  description?: string
}

export interface AcpModelOption {
  modelId: string
  name: string
  description?: string
}

export interface AcpAvailableCommand {
  name: string
  description?: string
  inputHint?: string
}

export interface AcpSessionMeta {
  providerId: string
  handleId?: string
  acpSessionId?: string
  configOptions: AcpConfigOption[]
  modes: { currentModeId?: string; availableModes: AcpModeOption[] } | null
  models: { currentModelId?: string; availableModels: AcpModelOption[] } | null
  availableCommands: AcpAvailableCommand[]
}

export interface AcpSessionConfigPatch {
  configId?: string
  value?: string
  modeId?: string
  modelId?: string
}
