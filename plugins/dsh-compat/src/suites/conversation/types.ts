import type { Listenable } from "../sessions/index.js"
export type ChatProfile = "dsh-0.1.7" | "dsh-0.4"
export interface ConversationNode {
  readonly key: string
  readonly anchorSeq?: number
  readonly kind:
    | "user"
    | "assistant"
    | "tool_call"
    | "tool_result"
    | "thinking"
    | "status"
  readonly text?: string
  readonly turnId?: string
  readonly createdAt?: string
}
export interface PartialAssistantView {
  readonly blocks: readonly { readonly kind: "text"; readonly text: string }[]
}
export interface ChatSnapshot {
  readonly order: readonly string[]
  readonly nodes: ReadonlyMap<string, ConversationNode>
  readonly partial?: PartialAssistantView
  readonly legacy: { readonly partial?: PartialAssistantView }
}
export interface ChatTargetStore extends Listenable<ChatSnapshot | undefined> {
  loadThrough?(seq: number): Promise<void>
}
export interface ConversationStores {
  message?: Listenable<readonly unknown[]>
  turn: Listenable<readonly unknown[]>
  turnEvent?: Listenable<readonly unknown[]>
}
export interface UiConversationService {
  binding(sessionId: string): { target(name: string): ChatTargetStore }
  dispose(): void
}
