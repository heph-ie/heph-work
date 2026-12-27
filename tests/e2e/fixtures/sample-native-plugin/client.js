import { defineClientPlugin } from "@heph/plugin-sdk/client"
import { Button } from "@heph/ui"
import React from "react"
import { createRoot } from "react-dom/client"

export default defineClientPlugin((ctx) => {
  const id = "sample-native"
  const title = "Sample Native Plugin"
  function Sample() {
    const snapshot = React.useSyncExternalStore(ctx.workbench.subscribe, () =>
      ctx.workbench.getSnapshot(),
    )
    const [count, setCount] = React.useState(null)
    React.useEffect(() => {
      ctx.rpc.call("sample.count").then(setCount)
    }, [])
    async function run() {
      const result = await ctx.rpc.call("commands.execute", {
        name: "/sample",
        args: "",
      })
      setCount(result.ok ? result.text : result.error)
    }
    return React.createElement(
      React.Fragment,
      null,
      React.createElement(
        "p",
        { "data-testid": "sample-snapshot" },
        `${snapshot.locale} ${snapshot.appearance}`,
      ),
      React.createElement("output", { "data-testid": "sample-count" }, count),
      React.createElement(
        Button,
        { onClick: run, disabled: count === null },
        "Run /sample",
      ),
    )
  }
  ctx.ui.register("sidebarItem", { id, title, mainViewId: id })
  ctx.ui.register("mainView", {
    id,
    title,
    mount(container) {
      const root = createRoot(container)
      root.render(React.createElement(Sample))
      return () => root.unmount()
    },
  })
})
