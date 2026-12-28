import path from "node:path"
import { resolveContainedPath } from "@heph/node-kit/fs"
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

function resolveTarget(root: string, value: string) {
  if (path.win32.isAbsolute(value) || /^[a-z]:/i.test(value))
    throw new Error("Invalid path")
  return resolveContainedPath(root, value, "workspace_existing_target")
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
        await launch(app, resolveTarget(rootPath, path ?? "."))
        return { ok: true }
      },
    })
  })
}

export default createOpenIn()
