export const BRANDED_PRESET_IDS = [
  "claude-code",
  "codex",
  "opencode",
  "pi",
  "antigravity",
] as const

interface AgentIdentityInput {
  id?: string
  providerId?: string
  name?: string
  label?: string
}

/** A display name or profile ID never establishes the provider's brand. */
export function resolveAgentIdentity({
  id: profileId,
  providerId,
  name,
  label: fallback,
}: AgentIdentityInput = {}) {
  const label =
    name?.trim() || fallback?.trim() || profileId || providerId || "?"
  const brandId = BRANDED_PRESET_IDS.find((id) => id === providerId)
  const fallbackInitial = Array.from(label)[0].toUpperCase()
  return { profileId, providerId, label, brandId, fallbackInitial }
}
