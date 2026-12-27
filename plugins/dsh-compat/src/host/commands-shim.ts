import type { CommandSpec } from "@heph/kernel"
import type { Context } from "cordis"

// Use the adopted fiber's registry proxy so the kernel's register effect
// follows that plugin's lifetime. Attribute commands to the manifest owner.
export function commandsShim(ctx: Context, pluginId: string) {
  return {
    register(spec: CommandSpec) {
      ctx.commands.register({ ...spec, pluginId })
    },
  }
}
