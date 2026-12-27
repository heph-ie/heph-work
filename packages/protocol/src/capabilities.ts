import { z } from "zod"

/**
 * Read-only result of ACP capability negotiation. Upper layers branch on
 * these flags (e.g. lazy logical fork when `supportsNativeFork` is
 * false); they never renegotiate them.
 */
export const AcpCapabilitiesSchema = z.object({
  supportsNativeFork: z.boolean(),
  supportsStreamingDiff: z.boolean(),
  supportsModes: z.boolean(),
  supportsMcpAttach: z.boolean(),
})
export type AcpCapabilities = z.infer<typeof AcpCapabilitiesSchema>

/** An MCP server the daemon launches and attaches to ACP agents. */
export const McpServerSpecSchema = z.object({
  id: z.string().min(1),
  command: z.string().min(1),
  args: z.array(z.string()),
  env: z.record(z.string(), z.string()).optional(),
  cwd: z.string().optional(),
})
export type McpServerSpec = z.infer<typeof McpServerSpecSchema>

export interface PluginCapabilityGap {
  side: "host" | "client"
  capability: string
  reason?: string
}

export interface PluginRuntimeHealth {
  host: "pending" | "active" | "blocked" | "failed"
  client: "absent" | "pending" | "mounted" | "failed"
  missingServices: string[]
  capabilityGaps: PluginCapabilityGap[]
  contributions: string[]
  hostOnly?: boolean
  error?: string
}
