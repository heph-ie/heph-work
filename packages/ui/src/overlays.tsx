import { X } from "lucide-react"
import {
  cloneElement,
  type ReactElement,
  type ReactNode,
  useEffect,
  useId,
  useLayoutEffect,
  useRef,
  useState,
} from "react"
import { createPortal } from "react-dom"
import { IconButton } from "./Button.js"
import { isImeCompositionKey } from "./ime.js"

export interface DialogProps {
  open: boolean
  onClose: () => void
  title: ReactNode
  description?: ReactNode
  children: ReactNode
  footer?: ReactNode
  size?: "sm" | "md" | "lg"
  closeLabel?: string
}

export type DrawerProps = DialogProps

const widths = { sm: 420, md: 480, lg: 560 }
const focusable =
  'a[href], button, input:not([type="hidden"]), textarea, select, [tabindex], [contenteditable="true"]'

function Modal({
  onClose,
  title,
  description,
  children,
  footer,
  size = "md",
  closeLabel = "Close",
  drawer,
}: DialogProps & { drawer: boolean }) {
  const titleId = useId()
  const descriptionId = useId()
  const panel = useRef<HTMLDivElement>(null)

  // Capture before a descendant with autoFocus mounts.
  const [previous] = useState(() => document.activeElement)
  useLayoutEffect(() => {
    const node = panel.current
    if (!node?.contains(document.activeElement)) node?.focus()
    return () => {
      if (previous instanceof HTMLElement) previous.focus()
    }
  }, [previous])

  useEffect(() => {
    function handleKey(event: KeyboardEvent) {
      const node = panel.current
      if (!node || event.defaultPrevented || isImeCompositionKey(event)) return
      // Only the frontmost panel should respond in a nested editor.
      const panels = document.querySelectorAll("[data-heph-modal]")
      if (panels[panels.length - 1] !== node) return
      if (event.key === "Escape") {
        event.preventDefault()
        onClose()
      } else if (event.key === "Tab") {
        const controls = Array.from(
          node.querySelectorAll<HTMLElement>(focusable),
        ).filter(
          (el) =>
            el.tabIndex >= 0 &&
            !el.matches(":disabled") &&
            !el.closest("[hidden], [inert]"),
        )
        const first = controls[0] ?? node
        const last = controls.at(-1) ?? node
        const active = document.activeElement
        if (
          active === node ||
          !node.contains(active) ||
          active === (event.shiftKey ? first : last)
        ) {
          event.preventDefault()
          const next = event.shiftKey ? last : first
          next.focus()
        }
      }
    }
    document.addEventListener("keydown", handleKey)
    return () => document.removeEventListener("keydown", handleKey)
  }, [onClose])

  return createPortal(
    // biome-ignore lint/a11y/noStaticElementInteractions: Backdrop dismissal supplements Escape and the close button.
    <div
      role="presentation"
      data-testid={drawer ? "drawer-backdrop" : "dialog-backdrop"}
      className={`fixed inset-0 z-50 flex bg-[var(--bg-backdrop)] ${drawer ? "justify-end" : "items-center justify-center p-4"}`}
      onClick={(event) => {
        if (event.target === event.currentTarget) onClose()
      }}
    >
      <div
        ref={panel}
        role="dialog"
        data-heph-modal=""
        aria-modal="true"
        aria-labelledby={titleId}
        aria-describedby={description ? descriptionId : undefined}
        tabIndex={-1}
        style={{ width: widths[size] }}
        className={`flex max-h-full max-w-full flex-col bg-surface text-ui text-ink-primary shadow-[var(--shadow-dialog)] outline-none ${drawer ? "h-full" : "rounded-[var(--r-sheet)]"}`}
      >
        <header className="flex items-start justify-between gap-4 p-5">
          <div className="min-w-0">
            <h2 id={titleId} className="text-subtitle font-semibold">
              {title}
            </h2>
            {description && (
              <div id={descriptionId} className="mt-1 text-ink-secondary">
                {description}
              </div>
            )}
          </div>
          <IconButton aria-label={closeLabel} variant="ghost" onClick={onClose}>
            <X size={16} />
          </IconButton>
        </header>
        <div className="min-h-0 flex-auto overflow-y-auto overscroll-contain px-5 pb-5">
          {children}
        </div>
        {footer && (
          <footer className="flex items-center justify-end gap-2 border-t border-hairline px-5 py-4">
            {footer}
          </footer>
        )}
      </div>
    </div>,
    document.body,
  )
}

export function Dialog(props: DialogProps) {
  if (!props.open || typeof document === "undefined") return null
  return <Modal {...props} drawer={false} />
}

export function Drawer(props: DrawerProps) {
  if (!props.open || typeof document === "undefined") return null
  return <Modal {...props} drawer />
}

export interface TooltipProps {
  children: ReactElement<{ "aria-describedby"?: string }>
  content: ReactNode
  delay?: number
}

export function Tooltip({ children, content, delay = 350 }: TooltipProps) {
  const id = useId()
  const trigger = useRef<HTMLSpanElement>(null)
  const tip = useRef<HTMLDivElement>(null)
  const [hovered, setHovered] = useState(false)
  const [focused, setFocused] = useState(false)
  const [visible, setVisible] = useState(false)
  const active = hovered || focused
  useEffect(() => {
    if (!active) {
      setVisible(false)
      return
    }
    const timer = window.setTimeout(() => setVisible(true), delay)
    function dismiss(event: KeyboardEvent) {
      if (event.key !== "Escape" || isImeCompositionKey(event)) return
      window.clearTimeout(timer)
      setVisible(false)
    }
    document.addEventListener("keydown", dismiss)
    return () => {
      window.clearTimeout(timer)
      document.removeEventListener("keydown", dismiss)
    }
  }, [active, delay])

  useLayoutEffect(() => {
    if (!visible) return
    function position() {
      const rect = trigger.current?.getBoundingClientRect()
      const node = tip.current
      if (!rect || !node) return
      const gap = 8
      const above = rect.top - node.offsetHeight - gap
      const center = rect.left + (rect.width - node.offsetWidth) / 2
      node.style.top = `${above >= gap ? above : rect.bottom + gap}px`
      node.style.left = `${Math.max(gap, Math.min(center, window.innerWidth - node.offsetWidth - gap))}px`
    }
    position()
    window.addEventListener("scroll", position, true)
    window.addEventListener("resize", position)
    return () => {
      window.removeEventListener("scroll", position, true)
      window.removeEventListener("resize", position)
    }
  }, [visible])

  const describedBy = children.props["aria-describedby"]
  return (
    // biome-ignore lint/a11y/noStaticElementInteractions: The child owns keyboard focus and receives the description.
    <span
      className="inline-flex"
      ref={trigger}
      onMouseEnter={() => setHovered(true)}
      onMouseLeave={() => setHovered(false)}
      onFocus={() => setFocused(true)}
      onBlur={() => setFocused(false)}
    >
      {visible
        ? cloneElement(children, {
            "aria-describedby": describedBy ? `${describedBy} ${id}` : id,
          })
        : children}
      {visible &&
        createPortal(
          <div
            ref={tip}
            id={id}
            role="tooltip"
            className="pointer-events-none fixed z-[80] max-w-[min(20rem,calc(100vw-1rem))] rounded-[var(--r-sm)] bg-[var(--btn-ink-bg)] px-2 py-1 text-label text-[var(--btn-ink-fg)] wrap-anywhere shadow-popover"
          >
            {content}
          </div>,
          document.body,
        )}
    </span>
  )
}
