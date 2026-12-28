import {
  defineClientPlugin,
  type HephClientContext,
} from "@heph/plugin-sdk/client"
import { mountReactSlot } from "@heph/plugin-sdk/react-slot"
import { FilesDrawer } from "./FilesDrawer.js"
import { mountFilesIcon } from "./slots.js"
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
      return mountFilesIcon(ctx, container)
    },
    mount(container, params) {
      return mountReactSlot(
        ctx.runtime,
        container,
        <div className="heph-files">
          <FilesDrawer ctx={ctx} params={params} />
        </div>,
      )
    },
  })
})
