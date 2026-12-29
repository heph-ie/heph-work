import type { HostContext } from "@heph/kernel"
import { defineAgentTool } from "@heph/plugin-sdk/host"
import { ExecutionConfigSchema, projectAcpOptions } from "@heph/protocol"
import { z } from "zod"

const input = z.strictObject({
  agentProfileId: z.string().min(1).optional(),
  model: ExecutionConfigSchema.shape.model,
})

export function registerInspectAgent(ctx: HostContext) {
  ctx.agentTools.register(
    defineAgentTool({
      name: "inspect_agent",
      description:
        "Inspect supported models and reasoning options before setting explicit execution configuration. Lists workspace agents and defaults to self. Pass model to probe its options.",
      risk: "read",
      roleScope: "all",
      inputJsonSchema: z.toJSONSchema(input, { io: "input" }),
      parseInput: (raw) => input.parse(raw),
      async handler({ agentProfileId, model }, caller) {
        const agents = ctx.store.agents
          .listByWorkspace(caller.workspaceId, { includeArchived: false })
          .map(({ id, name, providerId, permissionPolicy }) => ({
            id,
            name,
            providerId,
            permissionPolicy,
            isSelf: id === caller.agentProfileId,
          }))
        const target = agents.find(
          (a) => a.id === (agentProfileId ?? caller.agentProfileId),
        )
        if (!target || (caller.isSubagent && !target.isSelf))
          throw new Error("Agent unavailable for inspection")
        const workspace = ctx.store.workspaces.get(caller.workspaceId)
        if (!workspace) throw new Error("Workspace not found")
        const { id, name, providerId } = target
        const meta = await ctx.rpc
          .dispatch("acp.describeOptions", {
            providerId,
            cwd: workspace.rootPath,
            modelId: model,
          })
          .catch(() => undefined)
        if (!meta) return { agents }
        return {
          agents,
          inspected: {
            agentProfileId: id,
            name,
            providerId,
            ...projectAcpOptions(meta),
          },
        }
      },
    }),
    "@core/channel-bus",
  )
}
