import { type Context, Service } from "cordis"
import { z } from "zod"

const request = z
  .object({
    capabilities: z.object({ skills: z.boolean().optional() }).optional(),
    workspaceId: z.string().optional(),
    threadId: z.string().optional(),
  })
  .default({})
type SkillContext = z.infer<typeof request>
interface Provider {
  resolve(context: SkillContext): unknown[] | Promise<unknown[]>
}
export class DshSkills extends Service {
  private readonly providers = new Set<Provider>()
  constructor(ctx: Context) {
    super(ctx, "skills")
    ctx.rpc.register({
      method: "dsh.skills.list",
      inputSchema: request,
      handler: (params) => this.resolve(params as SkillContext),
    })
  }
  registerProvider(provider: Provider) {
    if (this.providers.has(provider))
      throw new Error("Duplicate skill provider")
    return this.ctx.effect(() => {
      this.providers.add(provider)
      return () => {
        this.providers.delete(provider)
      }
    })
  }
  listProviders() {
    return [...this.providers]
  }
  async resolve(context: SkillContext = {}) {
    if (context.capabilities?.skills !== true) return []
    return (
      await Promise.all(this.listProviders().map((p) => p.resolve(context)))
    ).flat()
  }
}
declare module "cordis" {
  interface Context {
    skills: DshSkills
  }
}
