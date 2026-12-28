import {
  defineClientPlugin,
  type HephClientContext,
} from "@heph/plugin-sdk/client"
import { mountReactSlot } from "@heph/plugin-sdk/react-slot"
import { type ExternalApp, OpenInMenu, openItems } from "./OpenInMenu.js"
import "./open-in.css"

export default defineClientPlugin((ctx: HephClientContext) => {
  const listeners = new Set<() => void>()
  let apps: ExternalApp[] = []
  let pending: Promise<void> | undefined
  let lastSuccess = 0
  async function probe() {
    try {
      const inventory = await ctx.rpc.call<ExternalApp[]>(
        "workspace.listExternalApps",
        {},
      )
      apps = inventory.filter((app) => app.available)
      lastSuccess = Date.now()
    } catch {
      // Keep the last successful inventory available during a daemon outage.
    } finally {
      for (const notify of listeners) notify()
    }
  }
  function refresh() {
    pending ??= probe().finally(() => {
      pending = undefined
    })
    return pending
  }
  function refreshIfStale() {
    if (lastSuccess && Date.now() - lastSuccess > 60_000) void refresh()
  }
  const inventory = {
    getSnapshot: () => apps,
    subscribe(listener: () => void) {
      listeners.add(listener)
      return () => {
        listeners.delete(listener)
      }
    },
    refresh,
  }
  ctx.ui.register("projectMenuItem", {
    id: "heph.open-in/project-menu",
    order: 20,
    getItems(target) {
      refreshIfStale()
      if (!apps.length)
        return [
          {
            id: "refresh",
            label:
              ctx.workbench.getSnapshot().locale === "zh-CN"
                ? "刷新外部应用"
                : "Refresh external apps",
            onSelect: refresh,
          },
        ]
      return openItems(ctx, apps, target, true)
    },
  })
  ctx.ui.register("fileAction", {
    id: "heph.open-in/file-action",
    order: 90,
    mount(container, target) {
      refreshIfStale()
      return mountReactSlot(
        ctx.runtime,
        container,
        <OpenInMenu ctx={ctx} inventory={inventory} target={target} />,
      )
    },
  })
  void refresh()
})
