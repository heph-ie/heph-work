import {
  defineClientPlugin,
  type HephClientContext,
} from "@heph/plugin-sdk/client"
import { FileDiff } from "lucide-react"
import { useSyncExternalStore } from "react"
import { createRoot } from "react-dom/client"
import { DiffDrawer } from "./DiffDrawer.js"
import "./diff.css"

function Changes({ ctx, path }: { ctx: HephClientContext; path?: string }) {
  const { workbench } = ctx
  const worktreePath = useSyncExternalStore(
    workbench.subscribe,
    () => path ?? workbench.getSnapshot().activeWorktreePath,
  )
  return worktreePath ? (
    <DiffDrawer ctx={ctx} worktreePath={worktreePath} embedded />
  ) : null
}

export default defineClientPlugin((ctx: HephClientContext) => {
  const { ui, workbench } = ctx
  const chinese = () => workbench.getSnapshot().locale === "zh-CN"
  const open = () =>
    ctx.inspector.openTab("diff", {
      worktreePath: workbench.getSnapshot().activeWorktreePath ?? undefined,
    })
  ui.register("inspectorTab", {
    id: "heph.git-diff/diff",
    kind: "diff",
    priority: "builtin",
    order: 10,
    title: "Changes",
    getLabel: () => (chinese() ? "变更" : "Changes"),
    patterns: ["heph://diff/**"],
    iconMount(container) {
      const root = createRoot(container)
      root.render(<FileDiff size={15} strokeWidth={1.75} />)
      return () => queueMicrotask(() => root.unmount())
    },
    mount(container, params) {
      const root = createRoot(container)
      const path = params?.worktreePath
      root.render(
        <Changes
          ctx={ctx}
          path={typeof path === "string" ? path : undefined}
        />,
      )
      return () => queueMicrotask(() => root.unmount())
    },
  })
  ui.register("slashCommand", {
    id: "heph.git-diff/slash-diff",
    name: "diff",
    get description() {
      return chinese() ? "打开 Diff 检查面板" : "Open Diff inspector"
    },
    run: open,
  })
  ui.register("command", {
    id: "panel:diff",
    get label() {
      return chinese() ? "打开 Diff" : "Open Diff"
    },
    run: open,
  })
})
