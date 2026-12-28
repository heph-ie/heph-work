import { realpath } from "node:fs/promises"
import path from "node:path"
import { defineHostPlugin, type HephHostContext } from "@heph/plugin-sdk/host"
import { z } from "zod"
import {
  externalApp,
  type Launcher,
  launchExternal,
  listExternalApps,
} from "./external-apps.js"

const input = z.object({
  workspaceId: z.string().min(1),
  threadId: z.string().min(1).optional(),
  path: z.string().min(1).optional(),
  app: externalApp,
})

async function resolveTarget(root: string, value: string) {
  if (path.isAbsolute(value) || value.split(/[\\/]/).includes(".."))
    throw new Error("Invalid path")
  const base = await realpath(root)
  const target = await realpath(path.resolve(base, value))
  const relative = path.relative(base, target)
  if (path.isAbsolute(relative) || relative.split(path.sep)[0] === "..")
    throw new Error("Path outside root")
  return target
}

export function createOpenIn(launch: Launcher = launchExternal) {
  return defineHostPlugin((ctx: HephHostContext) => {
    ctx.rpc.register({
      method: "workspace.listExternalApps",
      handler: listExternalApps,
    })
    ctx.rpc.register({
      method: "workspace.openIn",
      handler: async (raw) => {
        const { workspaceId, threadId, app, path } = input.parse(raw)
        const { rootPath } = (await ctx.rpc.dispatch("workspace.resolveRoot", {
          workspaceId,
          threadId,
        })) as { rootPath: string }
        await launch(app, await resolveTarget(rootPath, path ?? "."))
        return { ok: true }
      },
    })
  })
}

export default createOpenIn()
