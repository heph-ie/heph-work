import type { PermissionPolicy } from "./entities.js"

type NativeModes = Record<PermissionPolicy, readonly string[]>

const modesByProvider = new Map<string, NativeModes>([
  [
    "claude-code",
    {
      readonly: ["plan", "default"],
      ask: ["default"],
      accept_edits: ["acceptedits", "accept_edits"],
      full_access: ["bypasspermissions", "bypass_permissions", "dontask"],
    },
  ],
  [
    "codex",
    {
      readonly: ["read-only", "readonly"],
      ask: ["on-request", "read-only", "default"],
      accept_edits: ["auto", "workspace-write"],
      full_access: ["full-access", "danger-full-access"],
    },
  ],
  [
    "antigravity",
    {
      readonly: ["default"],
      ask: ["default"],
      accept_edits: ["auto_edit", "auto"],
      full_access: ["yolo"],
    },
  ],
])

function normalize(id: string) {
  return id.trim().toLowerCase()
}

/** Prefer aliases in policy order, preserving the first advertised spelling. */
export function mapAccessLevelToNativeMode(
  providerId: string,
  level: PermissionPolicy,
  availableModeIds: readonly string[],
): string | undefined {
  const modes = modesByProvider.get(normalize(providerId))
  if (!modes || !Object.hasOwn(modes, level)) return undefined
  for (const candidate of modes[level]) {
    const match = availableModeIds.find((id) => normalize(id) === candidate)
    if (match !== undefined) return match
  }
  return undefined
}

// Hide permission tiers across providers, including display-only aliases.
// Plan remains an interaction mode even when selected for readonly access.
const permissionModeIds = new Set([
  "accept-edits",
  "dont_ask",
  "auto-edit",
  "full_access",
])
for (const modes of modesByProvider.values()) {
  for (const id of Object.values(modes).flat()) {
    if (id !== "plan") permissionModeIds.add(id)
  }
}

export function isPermissionNativeMode(
  _providerId: string,
  modeId: string,
): boolean {
  return permissionModeIds.has(normalize(modeId))
}

export const READONLY_NATIVE_MODE_IDS: readonly string[] = Object.freeze([
  "read-only",
  "plan",
  "readonly",
  "ask-only",
])

export function isReadonlyNativeMode(modeId: string): boolean {
  return READONLY_NATIVE_MODE_IDS.includes(normalize(modeId))
}
