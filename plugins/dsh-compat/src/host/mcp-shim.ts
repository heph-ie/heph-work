import type { McpServerSpec } from "@heph/kernel"
import { type Context, Service } from "cordis"

export class DshMcpManager extends Service {
  constructor(ctx: Context) {
    super(ctx, "mcpManager")
  }
  registerServer(spec: McpServerSpec) {
    this.ctx.mcpRegistry.register(structuredClone(spec))
  }
  listServers() {
    return structuredClone(this.ctx.mcpRegistry.listAll())
  }
}
declare module "cordis" {
  interface Context {
    mcpManager: DshMcpManager
  }
}
