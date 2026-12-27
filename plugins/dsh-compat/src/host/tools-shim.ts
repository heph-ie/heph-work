import { type Context, Service } from "cordis"

interface ToolContext {
  readonly?: boolean
  capabilities?: { tools?: boolean }
  workspaceId?: string
  threadId?: string
}
interface Tool {
  name: string
  description?: string
  readonly?: boolean
  write?: boolean
  destructive?: boolean
  handler(args: unknown, context: ToolContext): unknown
}
function safe(tool: Tool) {
  return tool.readonly === true && !tool.write && !tool.destructive
}
export class DshTools extends Service {
  private readonly tools = new Map<string, Tool>()
  constructor(ctx: Context) {
    super(ctx, "tools")
  }
  register(tool: Tool) {
    const { name } = tool
    if (!name || this.tools.has(name))
      throw new Error("Invalid or duplicate tool")
    return this.ctx.effect(() => {
      this.tools.set(name, { ...tool })
      return () => {
        this.tools.delete(name)
      }
    })
  }
  list(context: ToolContext = {}) {
    if (context.capabilities?.tools !== true) return []
    return [...this.tools.values()]
      .filter(safe)
      .map(({ handler: _, ...spec }) => spec)
  }
  async invoke(name: string, args: unknown, context: ToolContext = {}) {
    const tool = this.tools.get(name)
    if (!tool) throw new Error("Unknown tool")
    // No kernel seam authorizes arbitrary plugin callbacks in a worktree.
    // Fail closed even for writers and never trust plugin-supplied approval.
    if (!safe(tool))
      throw new Error(
        context.readonly
          ? "Tool blocked in readonly context"
          : "Tool requires Worktree isolation and human DecisionGate approval",
      )
    if (context.capabilities?.tools !== true)
      throw new Error("ACP tools capability required")
    return tool.handler(args, context)
  }
}
declare module "cordis" {
  interface Context {
    tools: DshTools
  }
}
