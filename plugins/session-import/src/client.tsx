import {
  defineClientPlugin,
  type HephClientContext,
  type Store,
} from "@heph/plugin-sdk/client"
import { FolderInput } from "lucide-react"
import { createRoot } from "react-dom/client"
import { SessionImportModal } from "./SessionImportModal.js"
import "./session-import.css"

export default defineClientPlugin((ctx: HephClientContext) => {
  let workspaceId: string | null = null
  const listeners = new Set<() => void>()
  function open(target: string | null) {
    workspaceId = target
    for (const notify of listeners) notify()
  }
  const modalStore: Store<boolean> = {
    getSnapshot: () => workspaceId !== null,
    subscribe(listener) {
      listeners.add(listener)
      return () => listeners.delete(listener)
    },
    set(update) {
      open(
        update(workspaceId !== null)
          ? (workspaceId ?? ctx.workbench.getSnapshot().activeWorkspaceId)
          : null,
      )
    },
  }
  const label = () =>
    ctx.workbench.getSnapshot().locale === "zh-CN"
      ? "导入本地会话…"
      : "Import local sessions…"
  ctx.ui.register("projectMenuItem", {
    id: "heph.session-import/project-menu",
    order: 30,
    getItems(target) {
      return [
        {
          id: "import-local-sessions",
          label: label(),
          icon: <FolderInput aria-hidden size={14} />,
          onSelect: () => open(target.workspaceId),
        },
      ]
    },
  })
  ctx.ui.register("command", {
    id: "heph.session-import/open",
    get label() {
      return label()
    },
    when: (snapshot) => !!snapshot.activeWorkspaceId,
    run: () => open(ctx.workbench.getSnapshot().activeWorkspaceId),
  })

  ctx.ui.register("overlay", {
    id: "heph.session-import/modal",
    active: modalStore,
    mount(container) {
      const root = createRoot(container)
      const render = () =>
        root.render(
          workspaceId && (
            <SessionImportModal
              key={workspaceId}
              ctx={ctx}
              workspaceId={workspaceId}
              close={() => open(null)}
            />
          ),
        )
      render()
      const unsubscribe = modalStore.subscribe(render)
      return () => {
        unsubscribe()
        queueMicrotask(() => root.unmount())
      }
    },
  })
})
