import { withIcons } from "./icons.js"
import type { FrontendRuntime } from "./module-registry.js"

type Content = Parameters<FrontendRuntime["reactDOM"]["createPortal"]>[0]
type Props<K extends keyof FrontendRuntime["ui"]> =
  FrontendRuntime["ui"][K] extends (props: infer P) => unknown ? P : never
interface MenuEntry {
  id: string
  type?: "separator" | "label" | "group" | "item"
  label?: Content
  text?: string
  icon?: Content
  disabled?: boolean
  danger?: boolean
  submenu?: readonly MenuEntry[]
  items?: readonly MenuEntry[]
}
interface MenuProps {
  open?: boolean
  anchor?: Content
  trigger?: Content
  items: readonly MenuEntry[]
  footer?: readonly MenuEntry[]
  selectedId?: string
  selectedIds?: readonly string[]
  onSelect: (id: string) => void
  onClose?: () => void
  onOpenChange?: (open: boolean) => void
  align?: "start" | "end"
  side?: "bottom" | "right" | "top"
  portal?: boolean
  closeOnPointerLeave?: boolean
  dense?: boolean
  compact?: boolean
  className?: string
}
interface ToggleProps {
  label: string
  checked: boolean
  disabled?: boolean
  title?: string
  className?: string
  onChange: (next: boolean) => void
}
interface DisclosureProps {
  icon?: Content
  title: string
  open: boolean
  expandable: boolean
  onToggle: () => void
  expandOnRowClick?: boolean
  previewChevron?: boolean
  keepContentWhenOpen?: boolean
  collapsedContent?: Content
  children?: Content
  className?: string
  rowClassName?: string
  leadingClassName?: string
  chevronClassName?: string
  titleClassName?: string
}
export function createPrimitives(
  runtime: FrontendRuntime,
  portal: HTMLElement,
): Record<string, unknown> {
  const { react, ui, reactDOM } = runtime
  const h = react.createElement
  const overlay = (node: Content) => reactDOM.createPortal(node, portal)
  function Button({
    variant,
    icon,
    children,
    ...props
  }: Omit<Props<"Button">, "variant"> & {
    variant?: "primary" | "outline" | "ghost" | "toolbar"
    icon?: Content
  }) {
    return h(
      ui.Button,
      {
        ...props,
        variant:
          variant === "outline"
            ? "secondary"
            : variant === "toolbar"
              ? "ghost"
              : variant,
      },
      icon,
      children,
    )
  }
  function Input({
    icon,
    size,
    ...props
  }: Omit<Props<"Input">, "size"> & { icon?: Content; size?: number }) {
    // Host Input guards composition before invoking either key handler.
    const input = h(ui.Input, {
      ...props,
      style: size ? { width: `${size}ch`, ...props.style } : props.style,
    })
    return icon
      ? h(
          "span",
          { style: { display: "inline-flex", alignItems: "center", gap: 6 } },
          icon,
          input,
        )
      : input
  }
  function DisclosureRow(p: DisclosureProps) {
    const caption = h("span", { className: p.titleClassName }, p.title)
    const toggle = p.expandable
      ? h(
          "button",
          {
            type: "button",
            "aria-label": p.title,
            "aria-expanded": p.open,
            onClick: p.onToggle,
            className: p.rowClassName,
          },
          h("span", { className: p.chevronClassName }, p.open ? "⌄" : "›"),
          p.expandOnRowClick && caption,
        )
      : null
    const label = h(
      "span",
      { className: p.leadingClassName },
      p.icon,
      toggle,
      (!p.expandOnRowClick || !p.expandable) && caption,
    )
    return h(
      "div",
      { className: p.className },
      h(ui.SettingsRow, {
        label,
        control: (!p.open || p.keepContentWhenOpen) && p.collapsedContent,
      }),
      p.open && p.children,
    )
  }
  function Tooltip({
    children,
    label,
    delayMs,
    focusDelayMs = 0,
    disabled,
    maxWidth,
  }: Pick<Props<"Tooltip">, "children"> & {
    label: string | (() => string)
    delayMs?: number
    focusDelayMs?: number
    disabled?: boolean
    maxWidth?: number
  }) {
    const [focused, setFocused] = react.useState(false)
    if (disabled) return children
    const content = h(
      "span",
      { "data-compat-portal": "", style: { display: "block", maxWidth } },
      typeof label === "function" ? label() : label,
    )
    return h(
      "span",
      {
        onFocus: () => setFocused(true),
        onBlur: () => setFocused(false),
        style: { display: "inline-flex" },
      },
      h(ui.Tooltip, {
        content,
        children,
        delay: focused ? focusDelayMs : delayMs,
      }),
    )
  }
  function Toast({
    text,
    icon,
    anchor,
    onDone,
  }: {
    text: string
    icon?: Content
    anchor?: HTMLElement | null
    onDone: () => void
  }) {
    const done = react.useRef(onDone)
    done.current = onDone
    const [controller] = react.useState(() => ui.createToastController())
    const [visible, setVisible] = react.useState(true)
    react.useEffect(() => {
      setVisible(true)
      controller.show({ title: text })
      const off = controller.store.subscribe(() => {
        if (!controller.store.getSnapshot().length) {
          setVisible(false)
          done.current?.()
        }
      })
      return () => {
        off()
        controller.clear()
      }
    }, [controller, text])
    const rect = anchor?.getBoundingClientRect()
    return visible
      ? overlay(
          h(
            ui.SurfaceCard,
            {
              role: "status",
              style: {
                position: "fixed",
                zIndex: 80,
                bottom: rect ? window.innerHeight - rect.top + 8 : 24,
                left: rect ? rect.left + rect.width / 2 : "50%",
                transform: "translateX(-50%)",
                padding: "8px 14px",
              },
            },
            icon,
            text,
          ),
        )
      : null
  }
  function Modal({
    className,
    contentClassName,
    children,
    headless,
    ...props
  }: Props<"Dialog"> & {
    headless?: boolean
    className?: string
    contentClassName?: string
  }) {
    if (!props.open) return null
    // Dialog itself portals to body. Re-establish the token scope in that portal.
    return overlay(
      h(ui.Dialog, {
        ...props,
        title: props.title,
        children: h(
          "div",
          {
            className,
            ref(node: HTMLDivElement | null) {
              const panel = node?.closest("[data-heph-modal]")
              const backdrop = panel?.parentElement
              if (!backdrop || !panel) return
              backdrop.dataset.compatPortal = ""
              const header = panel.querySelector("header")
              if (header) header.hidden = !!headless
            },
          },
          h("div", { className: contentClassName }, children),
        ),
      }),
    )
  }

  function Menu(p: MenuProps) {
    // The host dropdown owns its trigger. A DSH anchor can already be a button
    // with an onClick, and controlled menus must not create a second trigger.
    if (
      typeof p.trigger === "string" &&
      p.open === undefined &&
      !p.onOpenChange &&
      !p.onClose &&
      !p.footer &&
      !p.portal &&
      !p.selectedId &&
      !p.selectedIds &&
      p.side !== "right" &&
      p.items.every((i) => !i.type && !i.submenu && typeof i.label === "string")
    ) {
      return h(ui.DropdownMenu, {
        trigger: p.trigger,
        items: p.items.map((i) => ({
          id: i.id,
          label: String(i.label),
          disabled: i.disabled,
          icon: i.icon,
          destructive: i.danger,
          onSelect: () => p.onSelect(i.id),
        })),
        align: p.align === "end" ? "right" : "left",
        placement: p.side,
      })
    }
    return h(ControlledMenu, p)
  }
  function ControlledMenu(p: MenuProps) {
    const [internal, setInternal] = react.useState(false)
    const open = p.open ?? internal
    const anchor = react.useRef<HTMLSpanElement>(null)
    const menu = react.useRef<HTMLDivElement>(null)
    const [path, setPath] = react.useState<MenuEntry[]>([])
    const current = path.at(-1)
    function change(next: boolean) {
      if (next === open) return
      setInternal(next)
      p.onOpenChange?.(next)
      if (!next) p.onClose?.()
    }
    const close = react.useRef(() => change(false))
    close.current = () => change(false)
    react.useLayoutEffect(() => {
      if (!open) {
        setPath([])
        return
      }
      const node = menu.current
      const target = anchor.current
      if (!node || !target) return
      function position() {
        if (!node || !target) return
        const rect = target.getBoundingClientRect()
        const x =
          p.side === "right"
            ? rect.right
            : p.align === "end"
              ? rect.right - node.offsetWidth
              : rect.left
        const y =
          p.side === "right"
            ? rect.top
            : p.side === "top"
              ? rect.top - node.offsetHeight - 4
              : rect.bottom + 4
        node.style.left =
          Math.max(4, Math.min(x, window.innerWidth - node.offsetWidth - 4)) +
          "px"
        node.style.top =
          Math.max(4, Math.min(y, window.innerHeight - node.offsetHeight - 4)) +
          "px"
      }
      function outside(e: Event) {
        if (
          !node?.contains(e.target as Node) &&
          !target?.contains(e.target as Node)
        )
          close.current()
      }
      position()
      ;(
        node.querySelector<HTMLElement>("button[role]:not(:disabled)") ?? node
      ).focus()
      document.addEventListener("mousedown", outside)
      window.addEventListener("resize", position)
      window.addEventListener("scroll", position, true)
      return () => {
        document.removeEventListener("mousedown", outside)
        window.removeEventListener("resize", position)
        window.removeEventListener("scroll", position, true)
      }
    }, [open, p.side, p.align, current])
    function back() {
      setPath(path.slice(0, -1))
    }
    function row(item: MenuEntry): Content {
      const key = item.id
      if (item.type === "separator") return h("hr", { key })
      if (item.type === "label")
        return h("div", { key }, item.text ?? item.label)
      if (item.type === "group" || item.items)
        return h(
          "div",
          { role: "group", key },
          item.label,
          item.items?.map(row),
        )
      const selected = p.selectedIds?.includes(key) ?? p.selectedId === key
      return h(
        "button",
        {
          key,
          type: "button",
          role: p.selectedIds
            ? "menuitemcheckbox"
            : p.selectedId
              ? "menuitemradio"
              : "menuitem",
          "aria-checked": p.selectedIds || p.selectedId ? selected : undefined,
          "aria-haspopup": item.submenu ? "menu" : undefined,
          tabIndex: -1,
          disabled: item.disabled,
          style: {
            display: "flex",
            alignItems: "center",
            gap: 6,
            width: "100%",
            padding: p.dense || p.compact ? "3px 6px" : "6px 10px",
            color: item.danger ? "var(--m-rose)" : undefined,
          },
          onClick: () => {
            if (item.submenu) {
              setPath([...path, item])
              return
            }
            p.onSelect(key)
            if (!p.selectedIds) change(false)
          },
        },
        item.icon,
        item.label,
        selected && "✓",
        item.submenu && "›",
      )
    }
    const trigger = p.anchor ?? p.trigger
    const button =
      typeof trigger === "string"
        ? h(
            "button",
            { type: "button", "aria-expanded": open, "aria-haspopup": "menu" },
            trigger,
          )
        : trigger
    const control = h(
      "span",
      {
        ref: anchor,
        style: { display: "inline-flex" },
        onClick:
          p.open === undefined || p.onOpenChange
            ? () => change(!open)
            : undefined,
        onKeyDown: (e: { key: string; preventDefault(): void }) => {
          if (e.key === "ArrowDown") {
            e.preventDefault()
            change(true)
          }
        },
      },
      button,
    )
    if (!open) return control
    const panel = h(
      ui.SurfaceCard,
      {
        ref: menu,
        role: "menu",
        tabIndex: -1,
        className: p.className,
        onPointerLeave: p.closeOnPointerLeave ? () => change(false) : undefined,
        style: {
          position: "fixed",
          zIndex: 75,
          minWidth: 144,
          maxHeight: "calc(100vh - 8px)",
          overflowY: "auto",
          padding: 4,
          boxShadow: "var(--shadow-popover)",
        },
        onKeyDown: (e) => {
          if (ui.isImeCompositionKey(e)) return
          const controls = Array.from(
            e.currentTarget.querySelectorAll("button:not(:disabled)"),
          ) as HTMLButtonElement[]
          const index = controls.indexOf(
            document.activeElement as HTMLButtonElement,
          )
          const active = controls[index]
          switch (e.key) {
            case "Tab":
              change(false)
              return
            case "Escape":
              change(false)
              anchor.current?.querySelector("button")?.focus()
              break
            case "ArrowLeft":
              back()
              break
            case "ArrowRight":
              if (active?.hasAttribute("aria-haspopup")) active.click()
              break
            case "Enter":
            case " ":
              active?.click()
              break
            case "Home":
              controls[0]?.focus()
              break
            case "End":
              controls.at(-1)?.focus()
              break
            case "ArrowDown":
            case "ArrowUp":
              controls[
                (index + (e.key === "ArrowDown" ? 1 : -1) + controls.length) %
                  controls.length
              ]?.focus()
              break
            default:
              return
          }
          e.preventDefault()
          e.stopPropagation()
        },
      },
      current &&
        h("button", { type: "button", onClick: back }, "‹ ", current.label),
      (current?.submenu ?? p.items).map(row),
      !current && p.footer && h("footer", null, p.footer.map(row)),
    )
    return h(
      react.Fragment,
      null,
      control,
      p.portal === false ? panel : overlay(panel),
    )
  }
  function StateDot({
    state,
    size = 7,
    className,
  }: {
    state: "done" | "warning" | "ongoing" | "error"
    size?: number
    className?: string
  }) {
    const tone = {
      done: "moss",
      warning: "ochre",
      ongoing: "slate",
      error: "rose",
    }[state]
    return h("span", {
      className,
      "data-state": state,
      style: {
        display: "inline-block",
        height: size,
        width: size,
        borderRadius: "50%",
        backgroundColor: `var(--m-${tone})`,
      },
    })
  }
  function Pill({ active, ...props }: Props<"Button"> & { active?: boolean }) {
    return h(ui.Button, {
      ...props,
      "aria-pressed": active,
      variant: active ? "tonal" : "ghost",
      style: { borderRadius: 999, ...props.style },
    })
  }
  function Tag({
    children,
    tone,
    className,
  }: {
    children?: Content
    tone?: string
    className?: string
  }) {
    const kind =
      tone === "success"
        ? "done"
        : tone === "danger"
          ? "failed"
          : tone === "warning"
            ? "needs-you"
            : "idle"
    return h(
      "span",
      { className, "data-tone": tone },
      typeof children === "string"
        ? h(ui.StatusBadge, { kind, label: children })
        : children,
    )
  }
  function Switch({ label, title, ...props }: ToggleProps) {
    return h("span", { title }, h(ui.Switch, { ...props, ariaLabel: label }))
  }
  function Checkbox({
    label,
    onChange,
    className,
    title,
    ...props
  }: ToggleProps) {
    return h(
      "label",
      { className, title },
      h("input", {
        type: "checkbox",
        ...props,
        onChange: (event: { currentTarget: HTMLInputElement }) =>
          onChange(event.currentTarget.checked),
      }),
      label,
    )
  }
  function MenuItemButton({
    onSelect,
    ...props
  }: {
    icon?: Content
    children?: Content
    disabled?: boolean
    onSelect?: () => void
  }) {
    return h(Button, {
      ...props,
      variant: "ghost",
      role: "menuitem",
      onClick: onSelect,
    })
  }
  return withIcons(runtime, {
    Button,
    Input,
    Menu,
    Modal,
    Tooltip,
    Toast,
    DisclosureRow,
    StateDot,
    Pill,
    Tag,
    Switch,
    Checkbox,
    MenuItemButton,
  })
}
