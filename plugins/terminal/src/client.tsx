import {
  defineClientPlugin,
  type HephClientContext,
  type ReadonlyWorkbenchSnapshot,
} from "@heph/plugin-sdk/client"
import { mountReactSlot } from "@heph/plugin-sdk/react-slot"
import { Terminal } from "lucide-react"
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
      if (ctx.rpc.signal?.aborted) return
      const dispose = mountReactSlot(
        ctx.runtime,
        container,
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
        dispose()
      }
    },
  })
  ui.register("rightEdgeAction", {
    id,
    title: text().terminal,
    getLabel: () => text().toggle,
    testId: "inspector-terminal-button",
    iconMount(container) {
      return mountReactSlot(
        ctx.runtime,
        container,
        <Terminal size={16} strokeWidth={1.75} />,
      )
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
