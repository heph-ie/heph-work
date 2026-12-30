import {
  defineClientPlugin,
  type HephClientContext,
} from "@heph/plugin-sdk/client"
import { mountReactSlot } from "@heph/plugin-sdk/react-slot"
import {
  type DiscoveryState,
  type ExternalApp,
  OpenInMenu,
  openItems,
} from "./OpenInMenu.js"
import "./open-in.css"

const retryDelay = 5_000
const inventoryLifetime = 60_000

export default defineClientPlugin((ctx: HephClientContext) => {
  const listeners = new Set<() => void>()
  let state: DiscoveryState = { status: "loading", apps: [] }
  let pending: Promise<void> | undefined
  let lastAttempt = 0
  function publish(next: DiscoveryState) {
    state = next
    for (const notify of listeners) notify()
  }
  async function probe() {
    lastAttempt = Date.now()
    publish({ status: "loading", apps: state.apps })
    try {
      const inventory = await ctx.rpc.call<ExternalApp[]>(
        "workspace.listExternalApps",
        {},
      )
      const apps = inventory.filter((app) => app.available)
      publish({ status: apps.length ? "available" : "empty", apps })
    } catch {
      // Keep the last successful inventory available during a daemon outage.
      publish({ status: "failed", apps: state.apps })
    }
  }
  function refresh() {
    pending ??= probe().finally(() => {
      pending = undefined
    })
    return pending
  }
  function refreshIfStale() {
    if (state.status === "loading") return
    const delay = state.status === "failed" ? retryDelay : inventoryLifetime
    if (Date.now() - lastAttempt >= delay) void refresh()
  }
  const inventory = {
    getSnapshot: () => state,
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
      if (!state.apps.length)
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
      return openItems(ctx, state.apps, target, true)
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
