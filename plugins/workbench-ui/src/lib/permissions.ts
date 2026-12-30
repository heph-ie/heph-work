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
