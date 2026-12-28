import type { PickElementOptions, PickerToken } from "./browser-service.js"

import electron = require("electron")

const { contextBridge, ipcRenderer } = electron
type Scope = Document | ShadowRoot

function pickElementAtPoint(
  scope: Scope,
  x: number,
  y: number,
  isExcluded: (node: Element) => boolean,
): Element | null {
  const node = scope.elementFromPoint(x, y)
  if (!node || isExcluded(node) || node.getRootNode() !== scope) return null
  return node.shadowRoot
    ? (pickElementAtPoint(node.shadowRoot, x, y, isExcluded) ?? node)
    : node
}

function cleanClass(name: string) {
  return !/[a-f\d]{6,}|\d{4,}|(?:css-|__|--)[\w-]{5,}/i.test(name)
}

function selectorIn(scope: Scope, element: Element) {
  let path = ""
  for (let node: Element | null = element; node; node = node.parentElement) {
    const tag = CSS.escape(node.localName)
    const candidates = [tag]
    for (const name of Array.from(node.classList)) {
      if (cleanClass(name)) candidates.push(`${tag}.${CSS.escape(name)}`)
    }
    if (node.id) candidates.unshift(`#${CSS.escape(node.id)}`)
    let index = 1
    for (
      let sibling = node.previousElementSibling;
      sibling;
      sibling = sibling.previousElementSibling
    )
      index++
    candidates.push(`${tag}:nth-child(${index})`)
    for (const candidate of candidates) {
      const selector = candidate + path
      const matches = scope.querySelectorAll(selector)
      if (matches.length === 1 && matches[0] === element) return selector
    }
    path = ` > ${candidates.at(-1)}${path}`
  }
  throw new Error("Selected element detached")
}

// CSS selectors are local to a tree. Keep one verified selector per shadow root.
function selectorPath(element: Element) {
  const path: string[] = []
  let node = element
  for (;;) {
    const root = node.getRootNode()
    if (!(root instanceof Document || root instanceof ShadowRoot))
      throw new Error("Selected element detached")
    path.unshift(selectorIn(root, node))
    if (root instanceof Document) return path
    node = root.host
  }
}

function pageUrl() {
  const url = new URL(location.href)
  return `${url.origin}${url.pathname}`
}

function htmlPreview(element: Element) {
  const copy = document.implementation
    .createHTMLDocument()
    .importNode(element, true)
  const omit = "script,style,template,iframe,object,embed,input,textarea"
  if (copy.matches(omit)) return undefined
  for (const node of Array.from(copy.querySelectorAll(omit))) node.remove()
  for (const node of [copy, ...Array.from(copy.querySelectorAll("*"))]) {
    for (const attribute of Array.from(node.attributes)) {
      if (
        !/^(id|class|role|title|alt|aria-label|type|name)$/i.test(
          attribute.name,
        )
      )
        node.removeAttributeNode(attribute)
    }
  }
  return copy.outerHTML.slice(0, 4000)
}

function styles(element: Element) {
  const computed = getComputedStyle(element)
  const defaults = {
    display: "inline",
    position: "static",
    color: "rgb(0, 0, 0)",
    "background-color": "rgba(0, 0, 0, 0)",
    "font-size": "16px",
    "font-weight": "400",
    "line-height": "normal",
    padding: "0px",
    margin: "0px",
    "border-radius": "0px",
    "box-shadow": "none",
    gap: "normal",
  }
  const result: Record<string, string> = {}
  for (const [key, initial] of Object.entries(defaults)) {
    const value = computed.getPropertyValue(key)
    if (value && value !== initial) result[key] = value
  }
  return result
}

// Serialized by Electron. No isolated-world helpers or IPC cross this boundary.
function readFiber(path: string[]) {
  type Fiber = {
    type?: { displayName?: string; name?: string }
    _debugSource?: {
      fileName?: string
      lineNumber?: number
      columnNumber?: number
    }
    return?: Fiber
  }
  let scope: Document | ShadowRoot | null = document
  let node: Element | null = null
  for (const selector of path) {
    if (!scope) return
    node = scope.querySelector(selector)
    scope = node?.shadowRoot ?? null
  }
  if (!node) return
  const key = Object.keys(node).find((name) =>
    /^__react(Fiber|InternalInstance)\$/.test(name),
  )
  if (!key) return
  let fiber: Fiber | undefined = Reflect.get(node, key)
  let componentName: string | undefined
  let source: { file: string; line?: number; column?: number } | undefined
  for (let i = 0; fiber && i < 35; i++, fiber = fiber.return) {
    const name = fiber.type?.displayName ?? fiber.type?.name
    if (
      !componentName &&
      typeof name === "string" &&
      /^[A-Z]/.test(name) &&
      !/^(ForwardRef|Memo|Suspense|Fragment|StrictMode|Provider|Consumer|Context|Connect|Wrapper)\b/.test(
        name,
      )
    )
      componentName = name.slice(0, 120)
    const debug = fiber._debugSource
    if (!source && typeof debug?.fileName === "string") {
      source = {
        file: debug.fileName
          .replace(
            /^(?:(?:webpack(?:-internal)?|vite|file):\/\/(?:[^/]*\/)?|\.\/)+/,
            "",
          )
          .slice(0, 1000),
        line: Number.isInteger(debug.lineNumber) ? debug.lineNumber : undefined,
        column: Number.isInteger(debug.columnNumber)
          ? debug.columnNumber
          : undefined,
      }
    }
    if (componentName && source) break
  }
  return { componentName, source }
}

function reactMetadata(path: string[]): ReturnType<typeof readFiber> {
  try {
    return contextBridge.executeInMainWorld({ func: readFiber, args: [path] })
  } catch {
    return undefined
  }
}

interface Picker {
  token: PickerToken
  host: HTMLElement
  root: ShadowRoot
  listeners: AbortController
  onKeyDown(event: KeyboardEvent): void
  resizeInput(): void
}

let active: Picker | undefined
// Hiding the overlay for capture can move focus before the shortcut is released.
const privateKeys = new Set<string>()

// Register before page scripts. The closed shadow root retargets input to its
// host, and stopping capture here also bypasses the textarea's own handlers.
for (const type of [
  "keydown",
  "keypress",
  "keyup",
  "beforeinput",
  "input",
  "paste",
] as const) {
  window.addEventListener(
    type,
    (event) => {
      const overlay =
        active && (event.target === active.host || !!active.root.activeElement)
      if (event.isTrusted && event instanceof KeyboardEvent) {
        const key = event.code || event.key
        if (type === "keydown") {
          if (overlay) privateKeys.add(key)
          else if (!event.repeat) privateKeys.delete(key)
        }
        if (privateKeys.has(key)) event.stopImmediatePropagation()
        if (type === "keyup") privateKeys.delete(key)
      }
      if (!active) return
      if (overlay) event.stopImmediatePropagation()
      if (!event.isTrusted || active.listeners.signal.aborted) return
      if (overlay && type === "input") active.resizeInput()
      if (type === "keydown" && event instanceof KeyboardEvent)
        active.onKeyDown(event)
    },
    true,
  )
}

function finish() {
  active?.listeners.abort()
  active?.host.remove()
  active = undefined
}

function describe(node: Element) {
  const path = selectorPath(node)
  const metadata = reactMetadata(path)
  const name = Array.from(node.classList).find(cleanClass)
  const suffix = node.id ? `#${node.id}` : name ? `.${name}` : ""
  return {
    node,
    label: metadata?.componentName ?? `<${node.localName}>${suffix}`,
    item: {
      tagName: node.localName,
      selector: path.join(" >>> "),
      ...metadata,
    },
  }
}

function bounds(nodes: Element[], padding = 0) {
  const rects = nodes.map((node) => node.getBoundingClientRect())
  const x = Math.max(
    0,
    Math.min(innerWidth, Math.min(...rects.map((r) => r.left)) - padding),
  )
  const y = Math.max(
    0,
    Math.min(innerHeight, Math.min(...rects.map((r) => r.top)) - padding),
  )
  const right = Math.min(
    innerWidth,
    Math.max(...rects.map((r) => r.right)) + padding,
  )
  const bottom = Math.min(
    innerHeight,
    Math.max(...rects.map((r) => r.bottom)) + padding,
  )
  return {
    x,
    y,
    width: Math.max(0, right - x),
    height: Math.max(0, bottom - y),
  }
}

function div(className: string, text = "") {
  const node = document.createElement("div")
  node.className = className
  node.textContent = text
  return node
}

function start({
  locale,
  theme,
  canSend = true,
  requestId,
  navigationGeneration,
}: PickElementOptions & PickerToken) {
  const token = { requestId, navigationGeneration }
  finish()
  const zh = locale === "zh-CN"
  const dark = theme
    ? theme === "dark"
    : matchMedia("(prefers-color-scheme: dark)").matches
  const host = document.createElement("div")
  host.style.cssText =
    "all: initial !important; position: fixed !important; inset: 0 !important; pointer-events: none !important; z-index: 2147483647 !important"
  const root = host.attachShadow({ mode: "closed" })
  const sheet = new CSSStyleSheet()
  sheet.replaceSync(`
    .picker {
      --surface: rgba(255,255,255,0.96);
      --line: rgba(15,23,42,0.12);
      --ink: #111827;
      --muted: #6b7280;
      --accent: #5b6b8c;
      --fill: rgba(91,107,140,0.12);
      color: var(--ink);
      font: 12px/1.4 Inter, sans-serif;
      color-scheme: light;
      direction: ltr;
    }
    .dark {
      --surface: rgba(24,24,27,0.96);
      --line: rgba(255,255,255,0.12);
      --ink: #f4f4f5;
      --muted: #a1a1aa;
      --accent: #8fa3c7;
      --fill: rgba(143,163,199,0.16);
      color-scheme: dark;
    }
    * { box-sizing: border-box }
    .glass {
      position: fixed;
      background: var(--surface);
      backdrop-filter: blur(16px);
      box-shadow: 0 0 0 .5px var(--line), 0 5px 18px #0002;
    }
    .pill {
      display: flex;
      align-items: center;
      gap: 6px;
      padding: 4px 9px;
      border-radius: 99px;
      white-space: nowrap;
      max-width: calc(100vw - 16px);
      width: max-content;
    }
    .hint { top: 10px; left: 50%; transform: translateX(-50%); color: var(--muted) }
    .box {
      position: fixed;
      outline: 2px solid var(--accent);
      background: var(--fill);
      border-radius: 4px;
    }
    span { overflow: hidden; text-overflow: ellipsis; white-space: nowrap }
    b {
      color: var(--surface);
      background: var(--ink);
      border-radius: 50%;
      text-align: center;
      font: 600 11px/16px "JetBrains Mono", monospace;
      flex: 0 0 16px;
    }
    .detail { color: var(--muted); font: 11px "JetBrains Mono", monospace }
    .bubble {
      pointer-events: auto;
      width: min(320px, calc(100vw - 16px));
      border-radius: 12px;
      max-height: calc(100vh - 16px);
      overflow: auto;
      overscroll-behavior: contain;
      padding: 10px;
    }
    .chips, .actions, .chip { display: flex; align-items: center; gap: 5px }
    .chips, .actions { flex-wrap: wrap }
    .chip {
      padding-left: 7px;
      border-radius: 6px;
      background: var(--fill);
      max-width: 100%;
    }
    .actions { justify-content: end }
    button, textarea {
      font: inherit;
      color: inherit;
      background: transparent;
      border: 0;
    }
    textarea {
      width: 100%;
      display: block;
      margin: 8px 0;
      padding: 3px;
      font-size: 13px;
      max-height: 120px;
      resize: none;
      outline: none;
    }
    textarea::placeholder { color: var(--muted) }
    button {
      cursor: pointer;
      padding: 5px 8px;
      border-radius: 7px;
      display: flex;
      align-items: center;
      gap: 5px;
    }
    .chip button { padding: 2px 6px; color: var(--muted) }
    button:hover { background: var(--fill) }
    .primary { color: var(--surface); background: var(--ink) }
    .primary:hover { background: var(--accent) }
    small { opacity: .76; font-size: 11px }
  `)
  root.adoptedStyleSheets = [sheet]
  const picker = div(dark ? "picker dark" : "picker")
  const hint = div("glass pill hint")
  const hintText = document.createElement("span")
  hint.append(hintText)
  hintText.textContent = zh
    ? "点击选取元素 · Shift 多选 · Esc 取消"
    : "Click to select · Shift multi-select · Esc to cancel"
  const marks = div("marks")
  const bubble = div("glass bubble")
  const chips = div("chips")
  const input = document.createElement("textarea")
  input.rows = 1
  input.placeholder = zh ? "描述修改要求…" : "Describe the change…"
  const actions = div("actions")
  bubble.append(chips, input, actions)
  bubble.tabIndex = -1
  bubble.hidden = true
  picker.append(hint, marks, bubble)
  root.append(picker)
  document.documentElement.append(host)
  const listeners = new AbortController()
  active = { token, host, root, listeners, onKeyDown, resizeInput }
  const options = { capture: true, signal: listeners.signal }
  const selected = new Map<Element, ReturnType<typeof describe>>()
  let hover: ReturnType<typeof describe> | undefined
  let frame = 0
  listeners.signal.onabort = () => cancelAnimationFrame(frame)

  function cancel() {
    if (active?.token !== token) return
    finish()
    ipcRenderer.send("heph:browser-picked", { ...token, cancelled: true })
  }

  function submit(action: "attach" | "copy" | "send") {
    if (!selected.size || listeners.signal.aborted) return
    listeners.abort()
    try {
      const nodes = Array.from(selected.keys())
      const elements = nodes.map((node) => ({
        ...describe(node).item,
        htmlPreview: htmlPreview(node),
        styles: styles(node),
      }))
      ipcRenderer.send("heph:browser-picked", {
        ...token,
        ...elements[0],
        elements,
        action,
        comment: input.value.trim() || undefined,
        pageUrl: pageUrl(),
        pageTitle: document.title,
        rect: bounds(nodes, 8),
        viewport: { width: innerWidth, height: innerHeight },
      })
    } catch {
      // The page may have replaced a selected node.
      cancel()
    }
  }

  function button(
    text: string,
    title: string,
    run: () => void,
    shortcut?: string,
  ) {
    const node = document.createElement("button")
    node.type = "button"
    node.title = title
    node.setAttribute("aria-label", title)
    node.textContent = text
    if (shortcut) {
      const key = document.createElement("small")
      key.textContent = shortcut
      node.append(key)
    }
    node.onclick = (event) => {
      if (event.isTrusted) run()
    }
    return node
  }
  const copy = button("", zh ? "复制上下文" : "Copy context", () =>
    submit("copy"),
  )
  const svg = document.createElementNS("http://www.w3.org/2000/svg", "svg")
  svg.setAttribute("width", "14")
  svg.setAttribute("height", "14")
  svg.setAttribute("viewBox", "0 0 16 16")
  const path = document.createElementNS(svg.namespaceURI, "path")
  path.setAttribute("d", "M5 5h9v9H5zM3 11H2V2h9v1")
  path.setAttribute("fill", "none")
  path.setAttribute("stroke", "currentColor")
  path.setAttribute("stroke-width", "1.5")
  svg.append(path)
  copy.append(svg)
  actions.append(
    copy,
    button(
      zh ? "附加" : "Attach",
      zh ? "附加到对话 (Enter)" : "Attach to chat (Enter)",
      () => submit("attach"),
      "↵",
    ),
  )
  if (canSend) {
    const key = navigator.platform.includes("Mac") ? "⌘↵" : "Ctrl+↵"
    const send = button(
      zh ? "发送" : "Send",
      zh ? `直接发送给 Agent (${key})` : `Send to agent (${key})`,
      () => submit("send"),
      key,
    )
    send.className = "primary"
    actions.append(send)
  }

  function place(node: HTMLElement, x: number, y: number) {
    node.style.left = `${Math.max(8, Math.min(x, innerWidth - node.offsetWidth - 8))}px`
    node.style.top = `${Math.max(8, Math.min(y, innerHeight - node.offsetHeight - 8))}px`
  }

  function draw(
    occupied: DOMRect[],
    { node, label, item }: ReturnType<typeof describe>,
    number?: number,
  ) {
    const { left, top, bottom, right, width, height } =
      node.getBoundingClientRect()
    if (right < 0 || bottom < 0 || left > innerWidth || top > innerHeight)
      return
    const box = div("box")
    Object.assign(box.style, {
      left: `${left}px`,
      top: `${top}px`,
      width: `${width}px`,
      height: `${height}px`,
    })
    const pill = div("glass pill")
    if (number) {
      const badge = document.createElement("b")
      badge.textContent = String(number)
      pill.append(badge)
    }
    const name = document.createElement("span")
    name.textContent = label
    pill.append(name)
    if (!number) {
      const detail = document.createElement("span")
      detail.className = "detail"
      const source = item.source
      const file = source?.file.split(/[\\/]/).at(-1)
      detail.textContent = `${Math.round(width)}×${Math.round(height)}`
      if (file)
        detail.textContent += ` · ${file}${source?.line ? `:${source.line}` : ""}`
      pill.append(detail)
    }
    marks.append(box, pill)
    const w = pill.offsetWidth
    const h = pill.offsetHeight
    const x = Math.round(Math.max(8, Math.min(left, innerWidth - w - 8)))
    const above = Math.floor(top) - h - 6
    const below = Math.ceil(bottom) + 6
    let y = above >= 8 ? above : below
    // Try both edges before stacking labels farther from their targets.
    search: for (let i = 0; i <= occupied.length; i++) {
      const offset = i * (h + 4)
      for (const candidate of [above - offset, below + offset]) {
        if (candidate < 8 || candidate + h > innerHeight - 8) continue
        if (
          occupied.some(
            (r) =>
              x < r.right + 3 &&
              x + w > r.left - 3 &&
              candidate < r.bottom + 3 &&
              candidate + h > r.top - 3,
          )
        )
          continue
        y = candidate
        break search
      }
    }
    place(pill, x, y)
    occupied.push(pill.getBoundingClientRect())
  }

  function render() {
    frame = 0
    marks.replaceChildren()
    const occupied = Array.from(selected.keys(), (node) =>
      node.getBoundingClientRect(),
    )
    let number = 0
    for (const entry of selected.values()) draw(occupied, entry, ++number)
    if (selected.size) {
      positionBubble(occupied)
      occupied.push(bubble.getBoundingClientRect())
    }
    if (hover && !selected.has(hover.node)) draw(occupied, hover)
  }

  function positionBubble(occupied: DOMRect[]) {
    const { x, y, width, height } = bounds(Array.from(selected.keys()))
    const below = Math.max(...occupied.map((r) => r.bottom)) + 12
    const above =
      Math.min(...occupied.map((r) => r.top)) - bubble.offsetHeight - 12
    const left = x + (width - bubble.offsetWidth) / 2
    if (below + bubble.offsetHeight <= innerHeight - 8)
      place(bubble, left, below)
    else if (above >= 8) place(bubble, left, above)
    else if (x + width + bubble.offsetWidth + 20 <= innerWidth)
      place(bubble, x + width + 12, y)
    else if (x >= bubble.offsetWidth + 20)
      place(bubble, x - bubble.offsetWidth - 12, y)
    else place(bubble, left, y > innerHeight - y - height ? above : below)
  }
  function schedule() {
    if (!frame) frame = requestAnimationFrame(render)
  }
  function update() {
    chips.replaceChildren()
    bubble.hidden = !selected.size
    let number = 0
    for (const { node, label } of selected.values()) {
      const chip = div("chip")
      const name = document.createElement("span")
      name.textContent = `#${++number} ${label}`
      chip.append(
        name,
        button("×", zh ? `移除 ${label}` : `Remove ${label}`, () => {
          selected.delete(node)
          update()
        }),
      )
      chips.append(chip)
    }
    schedule()
    if (selected.size) {
      input.focus({ preventScroll: true })
      requestAnimationFrame(() => {
        if (!listeners.signal.aborted && !bubble.hidden && !root.activeElement)
          input.focus({ preventScroll: true })
      })
    }
  }
  function resizeInput() {
    input.style.height = "auto"
    input.style.height = `${input.scrollHeight}px`
    schedule()
  }
  window.addEventListener("scroll", schedule, options)
  window.addEventListener("resize", schedule, options)

  function inside(event: Event) {
    return event.composedPath().includes(host)
  }
  function hit(event: MouseEvent) {
    const node = pickElementAtPoint(
      document,
      event.clientX,
      event.clientY,
      (element) => element === host,
    )
    if (!node) return
    if (hover?.node === node) return hover
    try {
      return describe(node)
    } catch {
      return undefined
    }
  }
  window.addEventListener(
    "pointermove",
    (event) => {
      if (!event.isTrusted) return
      const next = inside(event) ? undefined : hit(event)
      if (next === hover) return
      hover = next
      schedule()
    },
    options,
  )

  function onKeyDown(event: KeyboardEvent) {
    if (event.isComposing || event.keyCode === 229 || event.key === "Process")
      return
    if (event.key === "Escape") {
      event.preventDefault()
      event.stopImmediatePropagation()
      cancel()
    } else if (
      bubble.contains(root.activeElement) &&
      // Leave native keyboard activation intact for the focused button.
      !(root.activeElement instanceof HTMLButtonElement) &&
      (event.key === "Enter" ||
        event.code === "Enter" ||
        event.code === "NumpadEnter") &&
      !event.shiftKey
    ) {
      event.preventDefault()
      if (event.ctrlKey || event.metaKey) {
        if (canSend) submit("send")
      } else submit("attach")
    }
  }
  for (const type of [
    "pointerdown",
    "pointerup",
    "mousedown",
    "mouseup",
    "click",
    "dblclick",
  ] as const) {
    // Outside the closed root, composed events are retargeted to the host.
    root.addEventListener(type, (event) => event.stopPropagation())
    window.addEventListener(
      type,
      (event) => {
        if (!event.isTrusted || inside(event)) return
        event.preventDefault()
        event.stopImmediatePropagation()
        if (type !== "click") return
        const entry = hit(event)
        if (!entry) return
        hover = undefined
        const wasSelected =
          selected.has(entry.node) && (event.shiftKey || selected.size === 1)
        if (!event.shiftKey) selected.clear()
        if (wasSelected) selected.delete(entry.node)
        else if (selected.size < 8) selected.set(entry.node, entry)
        update()
      },
      options,
    )
  }
}

ipcRenderer.on("heph:browser-pick-start", (_event, options) => start(options))
function matches(token: PickerToken) {
  return (
    active &&
    active.token.requestId === token.requestId &&
    active.token.navigationGeneration === token.navigationGeneration
  )
}
ipcRenderer.on("heph:browser-pick-cancel", (_event, token: PickerToken) => {
  if (matches(token)) finish()
})
ipcRenderer.on(
  "heph:browser-pick-hide-overlay",
  (_event, token: PickerToken) => {
    if (!matches(token)) return
    const picking = active
    if (!picking) return
    picking.host.style.setProperty("display", "none", "important")
    requestAnimationFrame(() =>
      requestAnimationFrame(() => {
        if (active === picking) ipcRenderer.send("heph:browser-hidden", token)
      }),
    )
  },
)
ipcRenderer.on(
  "heph:browser-pick-restore-overlay",
  (_event, token: PickerToken) => {
    if (!matches(token)) return
    active?.host.style.removeProperty("display")
    finish()
  },
)
