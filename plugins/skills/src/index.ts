import { defineHostPlugin, type RpcMethodSpec } from "@heph/plugin-sdk/host"
import { z } from "zod/v4"

import { listInstalledSkills } from "./skills-scan.js"

const inputSchema = z
  .object({
    workspaceId: z.string().min(1).optional(),
    threadId: z.string().min(1).optional(),
  })
  .optional()

export default defineHostPlugin((ctx) => {
  ctx.rpc.register({
    method: "skills.list",
    // The SDK types target a newer Zod 4. RPC dispatch only calls parse.
    inputSchema: inputSchema as unknown as RpcMethodSpec["inputSchema"],
    async handler(params) {
      const { workspaceId, threadId } =
        (params as z.infer<typeof inputSchema>) ?? {}
      if (!workspaceId) return listInstalledSkills()
      let workspaceRoot: string
      try {
        const result = await ctx.rpc.dispatch("workspace.resolveRoot", {
          workspaceId,
          threadId,
        })
        workspaceRoot = z
          .object({ rootPath: z.string() })
          .parse(result).rootPath
      } catch (error) {
        if (
          error instanceof Error &&
          error.message === `workspace ${workspaceId} not found`
        )
          return listInstalledSkills()
        throw error
      }
      return listInstalledSkills({ workspaceRoot })
    },
  })
})
