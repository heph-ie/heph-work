import {
  defineClientPlugin,
  type HephClientContext,
} from "@heph/plugin-sdk/client"
import { createRoot } from "react-dom/client"
import { type ExternalApp, OpenInMenu, openItems } from "./OpenInMenu.js"
import "./open-in.css"

export default defineClientPlugin(async (ctx: HephClientContext) => {
  // Project menu providers are synchronous. Resolve availability once per daemon.
  const apps = (
    await ctx.rpc.call<ExternalApp[]>("workspace.listExternalApps", {})
  ).filter((app) => app.available)
  ctx.ui.register("projectMenuItem", {
    id: "heph.open-in/project-menu",
    order: 20,
    getItems(target) {
      return openItems(ctx, apps, target, true)
    },
  })
  ctx.ui.register("fileAction", {
    id: "heph.open-in/file-action",
    order: 90,
    mount(container, target) {
      const root = createRoot(container)
      root.render(<OpenInMenu ctx={ctx} apps={apps} target={target} />)
      return () => queueMicrotask(() => root.unmount())
    },
  })
})
