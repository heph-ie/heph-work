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

export interface DshSessionReference {
  release(): void
}

/** `@deepseek-ai/dsh-api-session-controller` (short alias `sessions`). */
export interface DshSessionController {
  list(): Promise<DshSessionSnapshot[]>
  binding(id: string): { id: string } | undefined
  create(input: { cwd?: string; workspaceId?: string }): Promise<{ id: string }>
  fork(input: {
    sessionId: string
    atSeq: number
    increaseTitle?: boolean
  }): Promise<{ id: string; inheritedEventCount: number }>
  retain(id: string, options?: { source?: string }): DshSessionReference
}

/** `@deepseek-ai/dsh-api-workspace-controller` (short alias `workspaces`). */
export interface DshWorkspaceController {
  list(): Promise<unknown[]>
  getActive(): unknown
}

/** `@deepseek-ai/dsh-client-ui-workspace` (short alias `uiWorkspace`). */
export interface DshUiWorkspace {
  openSession(sessionId: string): void
}

/** `@deepseek-ai/dsh-client-ui-conversation` (short alias `uiConversation`). */
export interface DshUiConversation {
  binding(id: string): { target(view: string): void }
}

/** `@deepseek-ai/dsh-client-ui-layout` (short alias `layout`). */
export interface DshUiLayout {
  toggleSidebar(): void
  registerMainView(spec: Record<string, unknown>): void
  registerTopbarToggle(spec: Record<string, unknown>): void
}
