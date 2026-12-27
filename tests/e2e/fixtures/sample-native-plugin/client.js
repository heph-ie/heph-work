export default function apply(ctx, config) {
  ctx.ui.register("topbarPill", {
    id: "sample-hello-pill",
    label: "Hello Plugin",
    onToggle: () => ctx.nav.setMainView("sample-hello-view"),
  })
  ctx.ui.register("mainView", {
    id: "sample-hello-view",
    title: "Hello Plugin",
    mount(container) {
      const greeting = document.createElement("p")
      greeting.dataset.testid = "sample-hello-greeting"
      container.append(greeting)
      config.client.call("sample.hello").then(
        (result) => {
          greeting.textContent = result.greeting
        },
        (error) => {
          greeting.textContent = String(error)
        },
      )
      return () => greeting.remove()
    },
  })
}
