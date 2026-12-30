import type {
  AgentProfile,
  HostToolsPolicy,
  PermissionPolicy,
} from "@heph/protocol"
import type { Dictionary } from "../i18n/index.js"
import type { DaemonRpcClient } from "../rpc-client.js"
import { TypedStorage } from "./async-resource.js"

export type AccessLevel = PermissionPolicy

export const ACCESS_LEVELS: readonly AccessLevel[] = [
  "readonly",
  "ask",
  "accept_edits",
  "full_access",
] as const

export const DEFAULT_ACCESS_LEVEL_STORAGE_KEY = "heph.defaultAccessLevel"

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

export async function updateAgentAccess(
  client: DaemonRpcClient,
  agent: AgentProfile,
  permissionPolicy: PermissionPolicy,
): Promise<AgentProfile> {
  if (agent.kind !== "engine") {
    return client.call<AgentProfile>("agent.update", {
      agentId: agent.id,
      permissionPolicy,
    })
  }
  // A delegated run has a fixed, workspace-scoped permission policy.
  if (agent.workspaceId) return agent
  await client.call("acp.updateAgentConfig", {
    id: agent.providerId,
    permissionPolicy,
  })
  return { ...agent, permissionPolicy }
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
  return TypedStorage.get<AccessLevel>(
    DEFAULT_ACCESS_LEVEL_STORAGE_KEY,
    (raw) =>
      raw === "readonly" || raw === "accept_edits" || raw === "full_access"
        ? raw
        : "ask",
    "ask",
  )
}

export function writeDefaultAccessLevel(level: AccessLevel): void {
  TypedStorage.set(DEFAULT_ACCESS_LEVEL_STORAGE_KEY, level)
}

const DEFAULT_HOST_TOOLS_KEY = "heph.defaultHostToolsPolicy"

export function readDefaultHostToolsPolicy(): HostToolsPolicy {
  return TypedStorage.get<HostToolsPolicy>(
    DEFAULT_HOST_TOOLS_KEY,
    (raw) => (raw === "host" ? "host" : "agent"),
    "agent",
  )
}

export function writeDefaultHostToolsPolicy(policy: HostToolsPolicy): void {
  TypedStorage.set(DEFAULT_HOST_TOOLS_KEY, policy)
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
