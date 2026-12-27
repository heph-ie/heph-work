import type { ChatProfile, ChatSnapshot } from "./types.js"
export function attachLegacyChatCompat(
  baseSnapshot: Omit<ChatSnapshot, "legacy">,
  profile: ChatProfile,
): ChatSnapshot {
  return {
    ...baseSnapshot,
    legacy:
      profile === "dsh-0.1.7" && baseSnapshot.partial
        ? { partial: baseSnapshot.partial }
        : {},
  }
}
