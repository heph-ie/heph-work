import type { SessionBinding, SessionRegistry } from "../sessions/index.js"
import { createChatTargetStore } from "./chat-target-store.js"
import type {
  ChatProfile,
  ConversationStores,
  UiConversationService,
} from "./types.js"

export function createUiConversation({
  registry,
  stores,
  profile = "dsh-0.1.7",
}: {
  registry: SessionRegistry
  stores: ConversationStores
  profile?: ChatProfile
}): UiConversationService {
  const targets = new Map<
    SessionBinding,
    ReturnType<typeof createChatTargetStore>
  >()
  let disposed = false
  const stop = registry.list.subscribe(() => {
    for (const [binding, chat] of targets) {
      if (registry.binding(binding.sessionId) !== binding) {
        targets.delete(binding)
        chat.dispose()
      }
    }
  })
  return {
    binding(sessionId) {
      const binding = registry.binding(sessionId)
      if (!binding) throw new Error(`Session "${sessionId}" is not retained`)
      return {
        target(name) {
          if (disposed || registry.binding(sessionId) !== binding)
            throw new Error("Conversation binding released")
          if (name !== "chat")
            throw new Error(`Unsupported conversation target "${name}"`)
          let target = targets.get(binding)
          if (!target) {
            target = createChatTargetStore(binding, stores, profile)
            targets.set(binding, target)
          }
          return target
        },
      }
    },
    dispose() {
      disposed = true
      stop()
      for (const chat of targets.values()) chat.dispose()
      targets.clear()
    },
  }
}
