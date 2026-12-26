import type { AgentProfile, PermissionPolicy } from "@heph/protocol"

export class PermissionEscalationError extends Error {
  readonly code = "permission_escalation_denied"
  constructor(message: string) {
    super(message)
    this.name = "PermissionEscalationError"
  }
}

export function permissionRank(policy: PermissionPolicy): number {
  switch (policy) {
    case "readonly":
      return -1
    case "ask":
      return 0
    case "accept_edits":
      return 1
    case "full_access":
      return 2
  }
}

export function clampPermissionPolicy(
  a: PermissionPolicy,
  b: PermissionPolicy,
): PermissionPolicy {
  return permissionRank(a) <= permissionRank(b) ? a : b
}

export function resolveChildPermissionPolicy(
  parentCeiling: PermissionPolicy,
  requested: PermissionPolicy | "inherit" | undefined,
  targetAgent: Pick<AgentProfile, "permissionPolicy">,
): PermissionPolicy {
  if (requested === undefined || requested === "inherit") {
    return clampPermissionPolicy(parentCeiling, targetAgent.permissionPolicy)
  }
  if (permissionRank(requested) > permissionRank(parentCeiling)) {
    throw new PermissionEscalationError(
      `Requested permission policy "${requested}" exceeds parent ceiling "${parentCeiling}".`,
    )
  }
  return clampPermissionPolicy(requested, targetAgent.permissionPolicy)
}
