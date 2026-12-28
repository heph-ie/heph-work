import {
  defineClientPlugin,
  type HephClientContext,
} from "@heph/plugin-sdk/client"
import { Files } from "lucide-react"
import { createRoot } from "react-dom/client"
import { FilesDrawer } from "./FilesDrawer.js"
import "./files.css"

export default defineClientPlugin((ctx: HephClientContext) => {
  ctx.ui.register("inspectorTab", {
    id: "heph.files/files",
    kind: "files",
    priority: "builtin",
    order: 50,
    keepAlive: true,
    customHeader: true,
    title: "Files",
    getLabel: () =>
      ctx.workbench.getSnapshot().locale === "zh-CN" ? "文件" : "Files",
    patterns: ["heph://file/**"],
    iconMount(container) {
      const root = createRoot(container)
      root.render(<Files size={15} strokeWidth={1.75} />)
      return () => queueMicrotask(() => root.unmount())
    },
    mount(container, params) {
      const root = createRoot(container)
      root.render(
        <div className="heph-files">
          <FilesDrawer ctx={ctx} params={params} />
        </div>,
      )
      return () => queueMicrotask(() => root.unmount())
    },
  })
})
