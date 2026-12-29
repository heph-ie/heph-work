import {
  defineClientPlugin,
  type HephClientContext,
} from "@heph/plugin-sdk/client"
import { mountReactSlot } from "@heph/plugin-sdk/react-slot"
import { Clock } from "lucide-react"
import { AutomationsView } from "./AutomationsView.js"
import "./automations.css"

export default defineClientPlugin((ctx: HephClientContext) => {
  const zh = () => ctx.workbench.getSnapshot().locale === "zh-CN"
  let pending = false
  let showEditor: (() => void) | undefined
  function onReady(open: () => void) {
    showEditor = open
    if (pending) open()
    pending = false
    return () => {
      if (showEditor === open) showEditor = undefined
    }
  }
  const id = "heph.automations.schedules"
  const order = 21
  const getLabel = () => (zh() ? "自动化" : "Automations")
  // The SDK exposes main-view navigation on sidebar items only.
  let button: HTMLButtonElement | null = null
  function open() {
    button?.click()
  }
  ctx.ui.register("sidebarItem", {
    id,
    order,
    mainViewId: id,
    getLabel,
    title: getLabel(),
    iconMount(container) {
      button = container.closest("button")
      const dispose = mountReactSlot(
        ctx.runtime,
        container,
        <Clock size={16} strokeWidth={1.75} aria-hidden />,
      )
      return () => {
        button = null
        dispose()
      }
    },
  })
  ctx.ui.register("mainView", {
    id,
    order,
    getLabel,
    get title() {
      return getLabel()
    },
    mount: (container) =>
      mountReactSlot(
        ctx.runtime,
        container,
        <AutomationsView ctx={ctx} onReady={onReady} />,
      ),
  })
  ctx.ui.register("command", {
    id: `${id}.open`,
    get label() {
      return zh() ? "打开自动化" : "Open Automations"
    },
    run: open,
  })
  ctx.ui.register("command", {
    id: `${id}.new`,
    get label() {
      return zh() ? "新建自动化" : "New automation"
    },
    run() {
      if (showEditor) showEditor()
      else {
        pending = true
        open()
      }
    },
  })
})
