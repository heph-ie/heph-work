window.__ModuleLoader__.load({
  id: "sample-dsh-react-plugin",
  factory: (require) => {
    const {
      useState,
      useEffect,
      useSyncExternalStore,
      createElement: h,
    } = require("react")
    const { jsx } = require("react/jsx-runtime")
    const { createPortal } = require("react-dom")
    const {
      Button,
      Input,
      Menu,
      Modal,
      Toast,
      Tooltip,
      DisclosureRow,
      IconSearchOutlineRegular,
      IconSparkle16,
    } = require("@deepseek-ai/dsh-client-ui-primitives")

    const style = document.createElement("style")
    style.dataset.plugin = "sample-dsh-react-plugin"
    style.textContent = ".sample-settings { color: rgb(45, 78, 90) }"
    document.head.append(style)

    function Settings() {
      const [count, setCount] = useState(0)
      const [open, setOpen] = useState(true)
      const [modal, setModal] = useState(false)
      const [toast, setToast] = useState(false)
      return h(
        "section",
        { className: "sample-settings", "data-testid": "sample-settings" },
        h(Button, { onClick: () => setCount(count + 1) }, `Count ${count}`),
        h(Menu, {
          trigger: "Sample menu",
          portal: true,
          items: [{ id: "modal", label: "Open modal" }],
          onSelect: () => setModal(true),
        }),
        h(
          DisclosureRow,
          {
            title: "Sample search",
            expandable: true,
            open,
            onToggle: () => setOpen(!open),
          },
          h(Tooltip, { label: "Search" }, h(IconSearchOutlineRegular)),
          h(Input, { placeholder: "Sample query" }),
        ),
        h(
          Modal,
          {
            title: "Sample modal",
            open: modal,
            onClose: () => setModal(false),
          },
          h(
            Button,
            {
              onClick() {
                setModal(false)
                setToast(true)
              },
            },
            "Show toast",
          ),
        ),
        toast &&
          h(Toast, { text: "Sample toast", onDone: () => setToast(false) }),
      )
    }

    return {
      apply({ slots, theme, locale }) {
        const id = "sample-dsh-react-plugin"
        function Overlay() {
          const [mounted, setMounted] = useState(false)
          useEffect(() => setMounted(true), [])
          const snapshot = useSyncExternalStore(
            theme.subscribe,
            theme.getSnapshot,
          )
          const language = useSyncExternalStore(
            locale.subscribe,
            locale.getSnapshot,
          )
          return (
            mounted &&
            createPortal(
              jsx("span", {
                hidden: true,
                "data-testid": "sample-portal",
                "data-theme": snapshot.resolved,
                "data-readonly":
                  Object.isFrozen(snapshot) && !("setTheme" in theme),
                "data-active": language.active,
                "data-locales": language.locales
                  .map((item) => item.id)
                  .join(","),
                "data-revision": language.revision,
              }),
              document.body,
            )
          )
        }

        slots.register(
          { name: "settings.section", id, label: "Sample settings" },
          Settings,
        )
        slots.register({ name: "settings.section.icon", id }, IconSparkle16)
        slots.register(
          { name: "sidebar.panellist", id, label: "Sample panel" },
          IconSearchOutlineRegular,
        )
        function openOverlay() {
          const close = slots.register(
            {
              name: "shell.overlay",
              id: "sample-compact",
              chromeMode: "shared-compact",
            },
            () => h(Button, { onClick: close }, "Close sample overlay"),
          )
        }
        slots.register({ name: "main", id }, () =>
          h(
            "section",
            null,
            h("h2", null, "Sample main"),
            h(Button, { onClick: openOverlay }, "Open sample overlay"),
          ),
        )
        slots.register({ name: "shell.overlay", id }, Overlay)
        slots.register(
          { name: "sidebar.right.pane.tab", id, label: "Sample inspector" },
          () => h("p", null, "Inspector content"),
        )
        slots.register({ name: "conversation.input.dock", id }, () =>
          h("span", null, "Sample dock"),
        )
        slots.register(
          { name: "conversation.chat.node", key: "writer" },
          ({ message }) =>
            h("p", { "data-testid": "sample-node" }, message.body),
        )
        slots.register(
          { name: "tool.call.toolview", key: "Background watcher" },
          ({ node }) => h("p", { "data-testid": "sample-tool" }, node.name),
        )
        slots.register(
          { name: "conversation.chat.commandview", key: "hello-dsh" },
          ({ node }) =>
            jsx("strong", {
              "data-testid": "sample-card",
              children: node.greeting,
            }),
        )
      },
    }
  },
})
