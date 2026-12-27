import {
  lookupContract,
  resolveClientModule,
  VERIFIED_PLUGIN_EVIDENCE,
} from "../contracts/registry.js"

export interface PluginCompatibilityAssessment {
  level: "supported" | "partial" | "unsupported" | "unverified"
  verified?: boolean
  reason?: string
  missingCapabilities?: string[]
  recommendedSpec?: string
}

export function assessCapabilities(
  host: string[],
  client: string[],
  external: string[],
): PluginCompatibilityAssessment {
  const missing = new Set<string>()
  let level: PluginCompatibilityAssessment["level"] = "unverified"
  const requirements = [
    ...host.map((token) => ({
      token,
      contract: lookupContract("host", "service", token),
    })),
    ...client.map((token) => ({
      token,
      contract:
        lookupContract("client", "service", token) ??
        resolveClientModule(token),
    })),
    ...external.map((token) => ({
      token,
      contract: resolveClientModule(token),
    })),
  ]
  for (const { token, contract } of requirements) {
    if (!contract || contract.status === "unsupported") missing.add(token)
    else if (level !== "partial") level = contract.status
  }
  if (!missing.size) return { level }
  return {
    level: "unsupported",
    missingCapabilities: [...missing],
    reason: `不支持以下能力 / Unsupported capabilities: ${[...missing].join(", ")}`,
  }
}

export function missingCapabilities(
  host: string[],
  client: string[],
  external: string[],
) {
  return assessCapabilities(host, client, external).missingCapabilities ?? []
}

export function assessMetadata(
  id: string,
  version: unknown,
): PluginCompatibilityAssessment {
  const verified = VERIFIED_PLUGIN_EVIDENCE.some(
    (entry) => entry.id === id && entry.version === version,
  )
  return { level: "unverified", ...(verified ? { verified: true } : {}) }
}
