import {
  defineClientPlugin,
  type HephClientContext,
} from "@heph/plugin-sdk/client"
import { mountReactSlot } from "@heph/plugin-sdk/react-slot"
import { Clock, ListTodo } from "lucide-react"
import { AutomationsView } from "./AutomationsView.js"
import { TasksView } from "./TasksView.js"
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
  for (const [key, order, Icon, en, cn] of [
    ["tasks", 20, ListTodo, "Tasks", "任务"],
    ["schedules", 21, Clock, "Automations", "自动化"],
  ] as const) {
    const id = `heph.automations.${key}`
    const getLabel = () => (zh() ? cn : en)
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
          <Icon size={16} strokeWidth={1.75} aria-hidden />,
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
          key === "tasks" ? (
            <TasksView ctx={ctx} onReady={onReady} />
          ) : (
            <AutomationsView ctx={ctx} />
          ),
        ),
    })
    ctx.ui.register("command", {
      id: `${id}.open`,
      get label() {
        return zh() ? `打开${cn}` : `Open ${en}`
      },
      run: open,
    })
    if (key === "tasks")
      ctx.ui.register("command", {
        id: `${id}.new`,
        get label() {
          return zh() ? "新建任务" : "New task"
        },
        run() {
          if (showEditor) showEditor()
          else {
            pending = true
            open()
          }
        },
      })
  }
})
