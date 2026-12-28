import {
  defineClientPlugin,
  type HephClientContext,
  type ReadonlyWorkbenchSnapshot,
} from "@heph/plugin-sdk/client"
import { Terminal } from "lucide-react"
import { createRoot } from "react-dom/client"
import {
  BottomTerminalDrawer,
  labels,
  terminalTarget,
} from "./BottomTerminalDrawer.js"
import "@xterm/xterm/css/xterm.css"
import "./terminal.css"

const id = "heph.terminal"

export default defineClientPlugin((ctx: HephClientContext) => {
  const { bottomPanel, workbench, ui } = ctx
  const text = () => labels[workbench.getSnapshot().locale]
  let hasTabs = false
  const isVisible = (s: ReadonlyWorkbenchSnapshot) =>
    !!s.activeChannelId && (hasTabs || !!terminalTarget(s))
  const toggle = () => {
    if (isVisible(workbench.getSnapshot())) bottomPanel.toggle(id)
  }
  ui.register("bottomPanel", {
    id,
    get title() {
      return text().terminal
    },
    defaultHeight: 240,
    minHeight: 160,
    maxHeight: 520,
    keepAlive: true,
    visibleWhen: "thread",
    mount(container) {
      const root = createRoot(container)
      root.render(
        <BottomTerminalDrawer
          ctx={ctx}
          panelId={id}
          onTabsChange={(value) => {
            hasTabs = value
          }}
        />,
      )
      return () => {
        hasTabs = false
        queueMicrotask(() => root.unmount())
      }
    },
  })
  ui.register("rightEdgeAction", {
    id,
    title: text().terminal,
    getLabel: () => text().toggle,
    testId: "inspector-terminal-button",
    iconMount(container) {
      const root = createRoot(container)
      root.render(<Terminal size={16} strokeWidth={1.75} />)
      return () => queueMicrotask(() => root.unmount())
    },
    getActive: () => bottomPanel.isOpen(id),
    isVisible,
    onClick: toggle,
  })
  ui.register("command", {
    id: "panel:terminal",
    get label() {
      return text().toggle
    },
    shortcut: "Control+`",
    when: isVisible,
    run: toggle,
  })
  for (const chord of ["Control+`", "Mod+j"]) {
    ui.register("keybinding", {
      id: `${id}:${chord}`,
      chord,
      when: "thread",
      allowInInput: true,
      run: toggle,
    })
  }
  ui.register("slashCommand", {
    id,
    name: "terminal",
    get description() {
      return text().open
    },
    run() {
      if (isVisible(workbench.getSnapshot())) bottomPanel.open(id)
    },
  })
})
