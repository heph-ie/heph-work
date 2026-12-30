import type { HostContext } from "@heph/kernel"
import { defineAgentTool } from "@heph/plugin-sdk/host"
import {
  EngineProbeSchema,
  ExecutionConfigSchema,
  isAgentAvailable,
  projectAcpOptions,
} from "@heph/protocol"
import { z } from "zod"

const provider = z.string().trim().min(1).max(256)
const input = z
  .strictObject({
    agentProfileId: z.string().min(1).optional(),
    engine: provider.optional(),
    providerId: provider.optional(),
    model: ExecutionConfigSchema.shape.model,
  })
  .refine(
    ({ agentProfileId, engine, providerId }) =>
      [agentProfileId, engine, providerId].filter(Boolean).length <= 1,
    "Specify at most one agentProfileId, engine or providerId",
  )

const probes = z.array(EngineProbeSchema)

export async function listEnabledEngines(ctx: HostContext) {
  if (!ctx.rpc.has("acp.probePresets")) return []
  const result = await ctx.rpc.dispatch("acp.probePresets", {})
  return probes
    .parse(result)
    .filter(({ available, enabled }) => available && enabled !== false)
    .map(({ available: _available, enabled: _enabled, ...engine }) => engine)
}

export function registerInspectAgent(ctx: HostContext) {
  ctx.agentTools.register(
    defineAgentTool({
      name: "inspect_agent",
      description:
        "List workspace agents and installed, enabled engines. Inspect supported models and reasoning options for self (default), agentProfileId or engine (provider ID). Pass model to probe its options.",
      risk: "read",
      roleScope: "all",
      inputJsonSchema: z.toJSONSchema(input, { io: "input" }),
      parseInput: (raw) => input.parse(raw),
      async handler({ agentProfileId, model, engine, providerId }, caller) {
        const engines = await listEnabledEngines(ctx)
        const requested = engine ?? providerId
        const self = ctx.store.agents.get(caller.agentProfileId)
        if (!isAgentAvailable(self, caller.workspaceId))
          throw new Error("Agent unavailable for inspection")
        const agents = ctx.store.agents
          .listByWorkspace(caller.workspaceId, { includeArchived: false })
          .filter((a) => a.kind !== "engine")
          .map(({ id, name, providerId, permissionPolicy }) => ({
            id,
            name,
            providerId,
            permissionPolicy,
            isSelf: id === caller.agentProfileId,
          }))
        let target: {
          agentProfileId?: string
          name: string
          providerId: string
        }
        if (requested) {
          const preset = engines.find(({ id }) => id === requested)
          if (!preset || (caller.isSubagent && self.providerId !== requested))
            throw new Error("Engine unavailable for inspection")
          target = { providerId: preset.id, name: preset.label }
        } else {
          const agent =
            !agentProfileId || agentProfileId === self.id
              ? self
              : agents.find((a) => a.id === agentProfileId)
          if (!agent || (caller.isSubagent && agent.id !== self.id))
            throw new Error("Agent unavailable for inspection")
          target = {
            agentProfileId: agent.id,
            name: agent.name,
            providerId: agent.providerId,
          }
        }
        const workspace = ctx.store.workspaces.get(caller.workspaceId)
        if (!workspace) throw new Error("Workspace not found")
        const meta = await ctx.rpc
          .dispatch("acp.describeOptions", {
            providerId: target.providerId,
            cwd: workspace.rootPath,
            modelId: model,
          })
          .catch(() => undefined)
        return {
          agents,
          engines: engines.map(({ id, label }) => ({ id, label })),
          inspected: {
            ...target,
            ...projectAcpOptions(meta),
          },
        }
      },
    }),
    "@core/channel-bus",
  )
}
