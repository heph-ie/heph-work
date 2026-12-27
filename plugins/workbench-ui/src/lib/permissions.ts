import type {
  AgentProfile,
  HostToolsPolicy,
  PermissionPolicy,
} from "@heph/protocol"
import type { Dictionary } from "../i18n/index.js"

export type AccessLevel = PermissionPolicy

export const ACCESS_LEVELS: readonly AccessLevel[] = [
  "readonly",
  "ask",
  "accept_edits",
  "full_access",
] as const

export const DEFAULT_ACCESS_LEVEL_STORAGE_KEY = "heph.defaultAccessLevel"
export const AGENT_SESSION_PREFS_STORAGE_KEY = "heph.agentSessionPrefs"

export function accessLevelFromAgent(
  agent: Pick<AgentProfile, "permissionPolicy">,
): AccessLevel {
  return agent.permissionPolicy
}

export function agentFieldsFromAccessLevel(level: AccessLevel): {
  permissionPolicy: PermissionPolicy
} {
  return { permissionPolicy: level }
}

export function accessLevelLabel(
  level: AccessLevel,
  t: Pick<
    Dictionary,
    "accessReadonly" | "accessAsk" | "accessAcceptEdits" | "accessFullAccess"
  >,
): string {
  switch (level) {
    case "readonly":
      return t.accessReadonly
    case "ask":
      return t.accessAsk
    case "accept_edits":
      return t.accessAcceptEdits
    case "full_access":
      return t.accessFullAccess
  }
}

export function readDefaultAccessLevel(): AccessLevel {
  try {
    const raw = window.localStorage.getItem(DEFAULT_ACCESS_LEVEL_STORAGE_KEY)
    if (
      raw === "readonly" ||
      raw === "ask" ||
      raw === "accept_edits" ||
      raw === "full_access"
    ) {
      return raw
    }
  } catch {
    // Ignore storage restrictions.
  }
  return "ask"
}

export function writeDefaultAccessLevel(level: AccessLevel): void {
  try {
    window.localStorage.setItem(DEFAULT_ACCESS_LEVEL_STORAGE_KEY, level)
  } catch {
    // Ignore storage restrictions.
  }
}

const DEFAULT_HOST_TOOLS_KEY = "heph.defaultHostToolsPolicy"

export function readDefaultHostToolsPolicy(): HostToolsPolicy {
  try {
    return window.localStorage.getItem(DEFAULT_HOST_TOOLS_KEY) === "host"
      ? "host"
      : "agent"
  } catch {
    return "agent"
  }
}

export function writeDefaultHostToolsPolicy(policy: HostToolsPolicy): void {
  try {
    window.localStorage.setItem(DEFAULT_HOST_TOOLS_KEY, policy)
  } catch {
    // Storage may be disabled.
  }
}

function normalizeProvider(providerId: string): string {
  return providerId.trim().toLowerCase()
}

function pickAvailable(
  candidates: readonly string[],
  availableModeIds: readonly string[],
): string | undefined {
  if (availableModeIds.length === 0) {
    return undefined
  }
  const byLower = new Map(availableModeIds.map((id) => [id.toLowerCase(), id]))
  for (const candidate of candidates) {
    const exact = byLower.get(candidate.toLowerCase())
    if (exact) {
      return exact
    }
  }
  return undefined
}

/**
 * Maps Heph Work's unified 4-tier AccessLevel onto each ACP CLI's native
 * permission mode when the CLI advertises a matching mode id.
 */
export function mapAccessLevelToNativeMode(
  providerId: string,
  level: AccessLevel,
  availableModeIds: readonly string[],
): string | undefined {
  const provider = normalizeProvider(providerId)
  if (provider === "claude-code" || provider.includes("claude")) {
    switch (level) {
      case "readonly":
        return pickAvailable(["plan", "default"], availableModeIds)
      case "ask":
        return pickAvailable(["default"], availableModeIds)
      case "accept_edits":
        return pickAvailable(["acceptEdits", "accept_edits"], availableModeIds)
      case "full_access":
        return pickAvailable(
          ["bypassPermissions", "bypass_permissions", "dontAsk"],
          availableModeIds,
        )
    }
  }
  if (provider === "codex" || provider.includes("codex")) {
    switch (level) {
      case "readonly":
        return pickAvailable(["read-only", "readonly"], availableModeIds)
      case "ask":
        return pickAvailable(
          ["on-request", "read-only", "default"],
          availableModeIds,
        )
      case "accept_edits":
        return pickAvailable(["auto", "workspace-write"], availableModeIds)
      case "full_access":
        return pickAvailable(
          ["full-access", "danger-full-access"],
          availableModeIds,
        )
    }
  }
  if (provider === "antigravity" || provider.includes("antigravity")) {
    switch (level) {
      case "readonly":
        return pickAvailable(["default"], availableModeIds)
      case "ask":
        return pickAvailable(["default"], availableModeIds)
      case "accept_edits":
        return pickAvailable(["auto_edit", "auto"], availableModeIds)
      case "full_access":
        return pickAvailable(["yolo"], availableModeIds)
    }
  }
  return undefined
}

const KNOWN_PERMISSION_MODE_IDS = new Set([
  "default",
  "acceptedits",
  "accept_edits",
  "accept-edits",
  "bypasspermissions",
  "bypass_permissions",
  "dontask",
  "dont_ask",
  "read-only",
  "readonly",
  "on-request",
  "workspace-write",
  "auto",
  "auto_edit",
  "auto-edit",
  "full-access",
  "full_access",
  "danger-full-access",
  "yolo",
])

/**
 * Returns true for native CLI modes that represent permission/approval tiers
 * (already governed by Heph Work's unified 4-tier Access selector) and false
 * for pure interaction modes like `plan` so the composer never shows two
 * competing permission dropdowns.
 */
export function isPermissionNativeMode(
  _providerId: string,
  modeId: string,
): boolean {
  const normalized = modeId.trim().toLowerCase()
  if (normalized === "plan") {
    return false
  }
  return KNOWN_PERMISSION_MODE_IDS.has(normalized)
}

export interface AgentSessionPrefs {
  modelId?: string
  thoughtLevel?: string
  interactionMode?: string
  configValues?: Record<string, string>
}

function readAllSessionPrefs(): Record<string, AgentSessionPrefs> {
  try {
    const raw = window.localStorage.getItem(AGENT_SESSION_PREFS_STORAGE_KEY)
    if (!raw) {
      return {}
    }
    const parsed = JSON.parse(raw) as unknown
    if (
      typeof parsed === "object" &&
      parsed !== null &&
      !Array.isArray(parsed)
    ) {
      return parsed as Record<string, AgentSessionPrefs>
    }
  } catch {
    // Ignore malformed or inaccessible storage.
  }
  return {}
}

export function readAgentSessionPrefs(agentId: string): AgentSessionPrefs {
  if (!agentId) {
    return {}
  }
  return readAllSessionPrefs()[agentId] ?? {}
}

export function writeAgentSessionPrefs(
  agentId: string,
  patch: Partial<AgentSessionPrefs>,
): void {
  if (!agentId) {
    return
  }
  try {
    const all = readAllSessionPrefs()
    const prev = all[agentId] ?? {}
    const nextConfigValues =
      patch.configValues !== undefined
        ? { ...(prev.configValues ?? {}), ...patch.configValues }
        : prev.configValues
    const merged: AgentSessionPrefs = {
      ...prev,
      ...patch,
      ...(nextConfigValues ? { configValues: nextConfigValues } : {}),
    }
    // Strip explicit undefined values cleanly
    for (const key of Object.keys(merged) as Array<keyof AgentSessionPrefs>) {
      if (merged[key] === undefined) {
        delete merged[key]
      }
    }
    all[agentId] = merged
    window.localStorage.setItem(
      AGENT_SESSION_PREFS_STORAGE_KEY,
      JSON.stringify(all),
    )
  } catch {
    // Ignore storage quota or private-mode errors.
  }
}

export function copyAgentSessionPrefs(
  sourceId: string,
  targetId: string,
): void {
  const source = readAgentSessionPrefs(sourceId)
  if (Object.keys(source).length > 0) {
    writeAgentSessionPrefs(targetId, source)
  }
}
