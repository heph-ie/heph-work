import { createAvatar } from "@dicebear/core"
import * as notionists from "@dicebear/notionists"
import type {
  AgentAvatar as AgentAvatarModel,
  MorandiAvatarTone,
} from "@heph/protocol"
import { memo, useMemo } from "react"
import { useOptionalApp } from "../app-context.js"
import type { ContextUsageInfo } from "../lib/context-usage.js"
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
  kind?: "engine" | "role"
  avatar?: AgentAvatarModel
  /** Plugin slots can mount in an independent React root. */
  uploadedAvatarUrl?: string
  providerId: string
  name: string
  size?: AgentAvatarSize
  /** Cutout ring color matching the surrounding container background. */
  ringBg?: string
  contextUsage?: ContextUsageInfo
  className?: string
}

const ringColors = {
  normal: "var(--status-run-dot)",
  warn: "var(--status-warn-dot)",
  critical: "var(--status-fail-dot)",
}

function ContextRing({
  size,
  usage,
}: {
  size: AgentAvatarSize
  usage?: ContextUsageInfo
}) {
  if (size === "xs" || !usage || usage.used <= 0 || usage.size <= 0) return null
  // The centerline is 3px beyond the avatar, leaving 2px inside the stroke.
  const diameter = SIZE_SPECS[size].px + 8
  const center = diameter / 2
  const radius = center - 1
  const length = 2 * Math.PI * radius
  return (
    <svg
      aria-hidden="true"
      className="pointer-events-none absolute"
      style={{ inset: -4 }}
      data-context-percent={usage.percent}
      width={diameter}
      height={diameter}
      fill="none"
      strokeWidth={2}
    >
      <circle
        cx={center}
        cy={center}
        r={radius}
        stroke="var(--border-hairline)"
        strokeOpacity={0.5}
      />
      <circle
        className="transition-[stroke-dashoffset] duration-300 motion-reduce:transition-none"
        cx={center}
        cy={center}
        r={radius}
        transform={`rotate(-90 ${center} ${center})`}
        stroke={ringColors[usage.tone]}
        strokeLinecap="round"
        strokeDasharray={length}
        strokeDashoffset={length * (1 - usage.ratio)}
      />
    </svg>
  )
}

export const AgentAvatar = memo(function AgentAvatar(props: AgentAvatarProps) {
  if (props.kind !== "engine") return <RoleAvatar {...props} />

  const { providerId, name, size = "md", className = "" } = props
  const { px } = SIZE_SPECS[size]
  return (
    <span
      className={`relative inline-flex shrink-0 select-none items-center justify-center rounded-full bg-subtle ${className}`}
      data-avatar-kind="engine"
      data-size={size}
      data-testid="agent-avatar"
      style={{
        width: px,
        height: px,
        boxShadow: "0 0 0 0.5px var(--border-hairline)",
      }}
    >
      <ContextRing size={size} usage={props.contextUsage} />
      <AgentIcon
        agentId={providerId}
        label={name}
        size={Math.round(px * 0.72)}
      />
    </span>
  )
})

/**
 * Two-layer agent identity avatar: Notion-style hand-drawn portrait (offline
 * CC0 `@dicebear/notionists` or uploaded image) on a Morandi pastel circle,
 * paired with a bottom-right official CLI brand badge (`sm` / `md` / `lg`).
 */
function RoleAvatar({
  avatar,
  uploadedAvatarUrl,
  contextUsage,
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
      if (uploadedAvatarUrl) return uploadedAvatarUrl
      return app?.client?.avatarUrl
        ? app.client.avatarUrl(resolved.avatarId)
        : `/api/avatars/${encodeURIComponent(resolved.avatarId)}`
    }
    return getNotionistsDataUri(resolved.seed)
  }, [app, resolved, uploadedAvatarUrl])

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
      <ContextRing size={size} usage={contextUsage} />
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
}
