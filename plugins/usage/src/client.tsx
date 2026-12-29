import {
  defineClientPlugin,
  type HephClientContext,
} from "@heph/plugin-sdk/client"
import { mountReactSlot } from "@heph/plugin-sdk/react-slot"
import { BarChart3 } from "lucide-react"
import { UsageView } from "./UsageView.js"
import "./usage.css"

export default defineClientPlugin((ctx: HephClientContext) => {
  const id = "heph.usage.dashboard"
  const getLabel = () =>
    ctx.workbench.getSnapshot().locale === "zh-CN"
      ? "用量与活跃度"
      : "Usage & Activity"
  const view = {
    id,
    order: 22,
    getLabel,
    title: getLabel(),
  }
  let sidebarButton: HTMLButtonElement | null = null
  ctx.ui.register("sidebarItem", {
    ...view,
    mainViewId: id,
    icon: "BarChart3",
    iconMount(container) {
      const button = container.closest("button")
      sidebarButton = button
      const dispose = mountReactSlot(
        ctx.runtime,
        container,
        <BarChart3 aria-hidden size={16} strokeWidth={1.75} />,
      )
      return () => {
        if (sidebarButton === button) sidebarButton = null
        dispose()
      }
    },
  })
  ctx.ui.register("mainView", {
    ...view,
    get title() {
      return getLabel()
    },
    mount: (container) =>
      mountReactSlot(ctx.runtime, container, <UsageView ctx={ctx} />),
  })
  ctx.ui.register("command", {
    id: "heph.usage.open",
    get label() {
      return getLabel()
    },
    // Only the shell can set mainViewId. Reuse its sidebar navigation.
    when: () => Boolean(sidebarButton?.isConnected),
    run: () => sidebarButton?.click(),
  })
})
