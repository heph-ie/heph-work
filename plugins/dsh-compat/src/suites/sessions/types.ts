export interface PromptBlock {
  type: "text"
  text: string
}
export type RemoteResult<T> =
  | { ok: true; value: T }
  | { ok: false; error: { code: string; message: string } }
export interface Listenable<T> {
  getSnapshot(): T
  subscribe(listener: () => void): () => void
}
export interface SessionEventSource {
  getEvents(): readonly unknown[]
  subscribe(listener: () => void): () => void
  loadThrough(seq: number): Promise<void>
}
export interface SessionRuntimeSnapshot {
  id: string
  running: boolean
  displayTitle?: string
  cwd?: string | null
  parentId?: string | null
  blank?: boolean
  error?: string
}
export interface DshClientSession extends Listenable<SessionRuntimeSnapshot> {
  readonly sessionId: string
  prompt(
    blocks: readonly PromptBlock[],
    mode?: "queue" | "steer",
  ): Promise<RemoteResult<{ accepted: true }>>
  loadThrough(seq: number): Promise<void>
}
export interface SessionBinding {
  readonly sessionId: string
  readonly id: string
  readonly session: DshClientSession
  readonly eventSource: SessionEventSource
  readonly ctx: { readonly sessionId: string }
}
export interface SessionReference {
  readonly sessionId: string
  readonly ready: Promise<SessionBinding>
  readonly binding: SessionBinding
  release(): void
  [Symbol.dispose](): void
}
export interface SessionListRow extends SessionRuntimeSnapshot {
  retainedBy: Record<string, number>
}
export interface SessionListSnapshot {
  ids: string[]
  byId: Record<string, SessionListRow>
}
export interface SessionRpcClient {
  call(method: string, params?: unknown): Promise<unknown>
}
export interface SessionRegistryConfig {
  client: SessionRpcClient
  stores: {
    thread: Listenable<readonly { id: string; channelId: string }[]>
    turn: Listenable<readonly unknown[]>
    turnEvent?: Listenable<readonly { turnId: string }[]>
  }
  nav?: {
    route?: Listenable<{
      kind: string
      threadId?: string
      channelId?: string
    } | null>
  }
}
