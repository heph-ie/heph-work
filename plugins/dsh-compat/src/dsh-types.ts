import type { UiConversationService } from "./suites/conversation/index.js"
import type { SessionRegistry } from "./suites/sessions/index.js"
import type { FrameAdapter } from "./suites/shell/index.js"
import type { WorkspaceSuite } from "./suites/workspace/index.js"

/**
 * Structural contracts for the DSH compatibility shims.
 *
 * These types are deliberately LOCAL: the shapes are pinned against what
 * the golden `dsh-synapse` plugin actually reads (`{ seq, type, data }`
 * session events; `header.cwd`; `inheritedEventCount` as the durable
 * fork cut), not against installed `@deepseek-ai/*` packages — the
 * dependency set stays offline/CI-safe and the boundary check keeps the
 * whole DSH adaptation quarantined inside this package.
 *
 * This module must stay browser-safe: zero `node:*` and zero React
 * imports, so both the Node `.` entry and the `./client` entry can share
 * it.
 */

/** DSH session event envelope (`session-bodies` reads seq/type/data). */
export interface DshSessionEvent {
  /** 0-based per-session ordinal; `inheritedEventCount` is the fork cut. */
  seq: number
  type: string
  data?: unknown
  /**
   * ISO timestamp of the underlying record. The golden projection reads
   * it unguarded (`new Date(event.time).toISOString()`), so every
   * projected event must carry it.
   */
  time?: string
}

/**
 * DSH session event `type` values the translation table emits, pinned to
 * what the golden `dsh-synapse` projection consumes (its `bodyOf` switch
 * plus the tool-correlation reads). Unknown types degrade gracefully in
 * the plugin's default branch.
 */
export const DSH_SESSION_EVENT_TYPE = {
  USER_MESSAGE: "user/message",
  ASSISTANT_MESSAGE: "assistant/message",
  THINKING: "thinking",
  TOOL_CALL: "tool/call",
  TOOL_RESULT: "tool/result",
  TODO_WRITE: "todo/write",
  TURN_END: "turn/end",
  DIFF: "diff",
} as const

export interface DshSessionHeader {
  cwd?: string
  parentSession?: string
}

/** Serializable session summary (RPC list payload). */
export interface DshSessionSnapshot {
  id: string
  title?: string
  header: DshSessionHeader
  inheritedEventCount: number
  /** Parent fork session (`thread.parentThreadId`), when forked. */
  parentId?: string
  /** True when the session has no projected events yet. */
  blank: boolean
  /** True when the thread has a turn still queued/running/waiting. */
  running: boolean
}

/** Live session view handed to DSH host plugins (`ctx.sessions`). */
export interface DshCompatSession extends DshSessionSnapshot {
  snapshotEvents(): DshSessionEvent[]
}

export type {
  SessionBinding as DshSessionBinding,
  SessionReference as DshSessionReference,
} from "./suites/sessions/index.js"
export type DshSessionController = Pick<
  SessionRegistry,
  "list" | "retain" | "binding" | "create" | "fork"
>
export type DshWorkspaceController = WorkspaceSuite["workspaces"]
export type DshUiWorkspace = WorkspaceSuite["uiWorkspace"]
export type DshUiConversation = Pick<UiConversationService, "binding">
export type DshUiLayout = FrameAdapter["layout"]
