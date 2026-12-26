import { createAvatar } from "@dicebear/core"
import * as notionists from "@dicebear/notionists"
import type {
  AgentAvatar as AgentAvatarModel,
  MorandiAvatarTone,
} from "@heph/protocol"
import { memo, useMemo } from "react"
import { useOptionalApp } from "../app-context.js"
import { AgentIcon } from "./AgentIcon.js"

export const MORANDI_AVATAR_TONES: readonly MorandiAvatarTone[] = [
  "violet",
  "blush",
  "almond",
  "parchment",
  "teal",
  "moss",
  "steel",
  "greige",
] as const

export type AgentAvatarSize = "xs" | "sm" | "md" | "lg"

const SIZE_SPECS: Record<
  AgentAvatarSize,
  { px: number; badgePx: number; iconPx: number; offsetPx: number }
> = {
  xs: { px: 16, badgePx: 0, iconPx: 0, offsetPx: 0 },
  sm: { px: 22, badgePx: 10, iconPx: 7, offsetPx: -1 },
  md: { px: 28, badgePx: 12, iconPx: 8, offsetPx: -1 },
  lg: { px: 40, badgePx: 16, iconPx: 11, offsetPx: -1 },
}

const NOTIONISTS_CACHE_LIMIT = 500
const notionistsDataUriCache = new Map<string, string>()

/** Deterministic FNV-1a mapping from a seed/name to one of 8 Morandi tones. */
export function hashTone(value: string): MorandiAvatarTone {
  let hash = 0x811c9dc5
  for (let i = 0; i < value.length; i += 1) {
    hash ^= value.charCodeAt(i)
    hash = Math.imul(hash, 0x01000193)
  }
  const index = (hash >>> 0) % MORANDI_AVATAR_TONES.length
  return MORANDI_AVATAR_TONES[index]
}

export function avatarToneVar(tone: MorandiAvatarTone): string {
  return `var(--avatar-${tone})`
}

/** Resolves explicit avatar config or produces the deterministic Notion fallback. */
export function resolveAgentAvatar(
  avatar: AgentAvatarModel | undefined,
  name: string,
): AgentAvatarModel {
  if (avatar) {
    return avatar
  }
  return {
    kind: "notionists",
    seed: name.trim() || "agent",
    bgTone: hashTone(name),
  }
}

function getNotionistsDataUri(seed: string): string {
  const cached = notionistsDataUriCache.get(seed)
  if (cached !== undefined) {
    return cached
  }
  const uri = createAvatar(notionists, { seed }).toDataUri()
  if (notionistsDataUriCache.size >= NOTIONISTS_CACHE_LIMIT) {
    const oldest = notionistsDataUriCache.keys().next().value
    if (oldest !== undefined) {
      notionistsDataUriCache.delete(oldest)
    }
  }
  notionistsDataUriCache.set(seed, uri)
  return uri
}

export interface AgentAvatarProps {
  avatar?: AgentAvatarModel
  providerId: string
  name: string
  size?: AgentAvatarSize
  /** Cutout ring color matching the surrounding container background. */
  ringBg?: string
  className?: string
}

/**
 * Two-layer agent identity avatar: Notion-style hand-drawn portrait (offline
 * CC0 `@dicebear/notionists` or uploaded image) on a Morandi pastel circle,
 * paired with a bottom-right official CLI brand badge (`sm` / `md` / `lg`).
 */
export const AgentAvatar = memo(function AgentAvatar({
  avatar,
  providerId,
  name,
  size = "md",
  ringBg = "var(--bg-surface)",
  className = "",
}: AgentAvatarProps) {
  const app = useOptionalApp()
  const resolved = useMemo(
    () => resolveAgentAvatar(avatar, name),
    [avatar, name],
  )
  const spec = SIZE_SPECS[size]
  const bgTone = resolved.bgTone
  const bgColor = bgTone ? avatarToneVar(bgTone) : "var(--bg-subtle)"

  const src = useMemo(() => {
    if (resolved.kind === "uploaded") {
      return app?.client?.avatarUrl
        ? app.client.avatarUrl(resolved.avatarId)
        : `/api/avatars/${encodeURIComponent(resolved.avatarId)}`
    }
    return getNotionistsDataUri(resolved.seed)
  }, [app, resolved])

  return (
    <span
      className={`relative inline-flex shrink-0 select-none ${className}`}
      data-avatar-kind={resolved.kind}
      data-avatar-tone={bgTone ?? "none"}
      data-size={size}
      data-testid="agent-avatar"
      style={{ width: spec.px, height: spec.px }}
    >
      <span
        className="flex h-full w-full items-center justify-center overflow-hidden rounded-full"
        style={{
          backgroundColor: bgColor,
          boxShadow: "0 0 0 0.5px var(--border-hairline)",
        }}
      >
        <img
          alt={name}
          className="h-full w-full object-cover"
          draggable={false}
          src={src}
        />
      </span>
      {size !== "xs" ? (
        <span
          className="absolute flex items-center justify-center overflow-hidden rounded-full"
          data-testid="agent-avatar-badge"
          style={{
            width: spec.badgePx,
            height: spec.badgePx,
            right: spec.offsetPx,
            bottom: spec.offsetPx,
            backgroundColor: ringBg,
            boxShadow: `0 0 0 1.5px ${ringBg}`,
          }}
        >
          <AgentIcon agentId={providerId} label={name} size={spec.iconPx} />
        </span>
      ) : null}
    </span>
  )
})
