import {
  defineClientPlugin,
  type HephClientContext,
} from "@heph/plugin-sdk/client"
import { mountReactSlot } from "@heph/plugin-sdk/react-slot"
import { Kanban } from "lucide-react"
import { BoardView } from "./BoardView.js"
import type { CreateDraft } from "./view.js"
import "./todos.css"

export default defineClientPlugin((ctx: HephClientContext) => {
  const zh = () => ctx.workbench.getSnapshot().locale === "zh-CN"
  const id = "heph.todos.board"
  const getLabel = () => (zh() ? "任务看板" : "Tasks")
  let pending: CreateDraft | string | undefined
  type Show = (target: CreateDraft | string) => void
  let editor: Show | undefined
  function onReady(show: Show) {
    editor = show
    if (pending) show(pending)
    pending = undefined
    return () => {
      if (editor === show) editor = undefined
    }
  }
  // The client SDK exposes main view navigation through the sidebar item.
  let button: HTMLButtonElement | null = null
  const open = () => button?.click()
  ctx.ui.register("sidebarItem", {
    id,
    order: 20,
    mainViewId: id,
    getLabel,
    title: getLabel(),
    iconMount(container) {
      button = container.closest("button")
      const dispose = mountReactSlot(
        ctx.runtime,
        container,
        <Kanban size={16} strokeWidth={1.75} aria-hidden />,
      )
      return () => {
        button = null
        dispose()
      }
    },
  })
  ctx.ui.register("mainView", {
    id,
    order: 20,
    getLabel,
    get title() {
      return getLabel()
    },
    mount: (container) =>
      mountReactSlot(
        ctx.runtime,
        container,
        <BoardView ctx={ctx} onReady={onReady} />,
      ),
  })
  ctx.ui.register("command", {
    id: "heph.todos.open",
    get label() {
      return zh() ? "打开任务看板" : "Open Tasks Board"
    },
    run: open,
  })
  function show(target: CreateDraft | string) {
    if (editor) editor(target)
    else {
      pending = target
      open()
    }
  }
  ctx.actions.register("todos.openDetail", (id) => {
    if (typeof id === "string" && id) show(id)
  })
  ctx.actions.register("todos.openCreateModal", (payload) => {
    const draft: CreateDraft = {}
    if (payload && typeof payload === "object") {
      for (const key of [
        "title",
        "prompt",
        "workspaceId",
        "sourceChannelId",
        "sourceThreadId",
      ] as const) {
        const value = Reflect.get(payload, key)
        if (typeof value === "string") draft[key] = value
      }
    }
    show(draft)
  })
  ctx.ui.register("command", {
    id: "heph.todos.new",
    get label() {
      return zh() ? "新建任务" : "New Task"
    },
    run: () => show({}),
  })
})
