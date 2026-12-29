import { randomUUID } from "node:crypto"
import type { WebContents } from "electron"

const levels = ["debug", "log", "info", "warn", "error"] as const
type Level = (typeof levels)[number]
type Scope = { expectedOrigin?: string }
type Action =
  | {
      kind: "click"
      ref: string
      button?: "left" | "right"
      doubleClick?: boolean
    }
  | { kind: "type"; ref: string; text: string; submit?: boolean }
  | { kind: "pressKey"; key: string; ref?: string }

type Command = (Action | { kind: "snapshot"; maxChars: number }) & {
  generation: string
}

// Serialized into an isolated world. Never use page-owned attributes to
// resolve a handle: scripts could copy them onto a different control.
function interact(origin: string, command: Command) {
  const stale = { ok: false, error: "browser_stale_ref" }
  if (location.origin !== origin) return stale
  const world = window as Window & {
    snapshot?: { generation: string; refs: Map<string, Element> }
  }
  if (command.kind === "snapshot") {
    const refs = new Map<string, Element>()
    world.snapshot = { generation: command.generation, refs }
    const selector =
      "a,button,input,textarea,select,[role=button],[role=link],[role=textbox],[role=tab],[role=checkbox],[role=switch],[role=menuitem]"
    const walker = document.createTreeWalker(
      document.body ?? document.documentElement,
      NodeFilter.SHOW_ELEMENT | NodeFilter.SHOW_TEXT,
      {
        acceptNode(node) {
          if (!(node instanceof Element)) return NodeFilter.FILTER_ACCEPT
          if (
            node.matches(
              "script,style,noscript,template,[hidden],[aria-hidden=true]",
            ) ||
            getComputedStyle(node).display === "none"
          )
            return NodeFilter.FILTER_REJECT
          return node.matches(selector)
            ? NodeFilter.FILTER_ACCEPT
            : NodeFilter.FILTER_SKIP
        },
      },
    )
    let tree = ""
    let truncated = false
    for (let node = walker.nextNode(); node; node = walker.nextNode()) {
      let line: string
      if (node instanceof Element) {
        const ref = String(refs.size + 1)
        refs.set(ref, node)
        const role = node.getAttribute("role") ?? node.localName
        const label =
          node.getAttribute("aria-label") ||
          node.getAttribute("placeholder") ||
          node.getAttribute("title") ||
          node.textContent ||
          ""
        line = `[${ref}] ${role} ${label.replace(/\s+/g, " ").trim()}`.trim()
      } else {
        if (node.parentElement?.closest(selector)) continue
        line = node.textContent?.replace(/\s+/g, " ").trim() ?? ""
      }
      if (!line) continue
      tree += (tree ? "\n" : "") + line
      if (tree.length > command.maxChars) {
        tree = tree.slice(0, command.maxChars)
        truncated = true
        break
      }
    }
    return {
      generation: command.generation,
      url: location.href,
      title: document.title,
      tree,
      truncated,
    }
  }
  if (!world.snapshot || world.snapshot.generation !== command.generation)
    return stale
  const el =
    command.ref === undefined
      ? document.activeElement
      : world.snapshot.refs.get(command.ref)
  if (!el?.isConnected || el.ownerDocument !== document) return stale
  if (el.matches(":disabled,[aria-disabled=true]"))
    return { ok: false, error: "browser_disabled" }
  if (command.ref && el instanceof HTMLElement) {
    el.scrollIntoView?.({ block: "nearest" })
    el.focus()
  }
  const event = { bubbles: true, cancelable: true, composed: true }
  if (command.kind === "click") {
    const right = command.button === "right"
    const click = () =>
      el instanceof HTMLElement
        ? el.click()
        : el.dispatchEvent(new MouseEvent("click", event))
    if (right)
      el.dispatchEvent(new MouseEvent("contextmenu", { ...event, button: 2 }))
    else {
      click()
      if (command.doubleClick) {
        click()
        el.dispatchEvent(new MouseEvent("dblclick", { ...event, detail: 2 }))
      }
    }
    return { ok: true }
  }
  if (command.kind === "type") {
    if (
      el instanceof HTMLInputElement ||
      el instanceof HTMLTextAreaElement ||
      el instanceof HTMLSelectElement
    ) {
      if (el.matches("[readonly],input[type=file]"))
        return { ok: false, error: "browser_not_editable" }
      // Isolated-world native setters bypass React's page-world value tracker.
      el.value = command.text
    } else if (el instanceof HTMLElement && el.isContentEditable)
      el.textContent = command.text
    else return { ok: false, error: "browser_not_editable" }
    el.dispatchEvent(
      new InputEvent("input", {
        ...event,
        data: command.text,
        inputType: "insertReplacementText",
      }),
    )
    el.dispatchEvent(new Event("change", event))
    if (!command.submit) return { ok: true }
  }
  const key = command.kind === "type" ? "Enter" : command.key
  const keyboard = { ...event, key, code: key }
  if (el.dispatchEvent(new KeyboardEvent("keydown", keyboard))) {
    switch (key) {
      case "PageDown":
        window.scrollBy(0, innerHeight)
        break
      case "PageUp":
        window.scrollBy(0, -innerHeight)
        break
      case "Home":
        window.scrollTo(0, 0)
        break
      case "End":
        window.scrollTo(0, document.documentElement.scrollHeight)
        break
      case "Enter":
        if (el instanceof HTMLButtonElement || el instanceof HTMLAnchorElement)
          el.click()
        else el.closest("form")?.requestSubmit()
        break
      case "Escape":
        document
          .querySelector<HTMLDialogElement>("dialog[open]")
          ?.requestClose()
        break
    }
  }
  el.dispatchEvent(new KeyboardEvent("keyup", keyboard))
  return { ok: true }
}

function bound(value: number | undefined, fallback: number, max: number) {
  return Number.isFinite(value)
    ? Math.min(max, Math.max(1, Math.floor(value ?? fallback)))
    : fallback
}

export function browserControl(wc: WebContents, ready: () => boolean) {
  let generation: string | undefined
  let epoch = 0
  let seq = 0
  const buffer: {
    seq: number
    level: Level
    text: string
    url?: string
    line?: number
    timestamp: number
  }[] = []
  function record(level: Level, text: string, url?: string, line?: number) {
    buffer.push({
      seq: ++seq,
      level,
      text: text.slice(0, 4096),
      url: url?.slice(0, 2048),
      line,
      timestamp: Date.now(),
    })
    if (buffer.length > 200) buffer.shift()
  }
  wc.on(
    "console-message",
    ({ level, message, sourceId, lineNumber, frame }) => {
      if (frame === wc.mainFrame && ready())
        record(
          level === "warning" ? "warn" : level,
          message,
          sourceId,
          lineNumber,
        )
    },
  )
  wc.on("did-fail-load", (_event, code, description, url) => {
    if (code !== -3) record("error", `${code} ${description}`, url)
  })
  function check(expectedOrigin?: string) {
    if (!ready()) throw new Error("browser_unavailable")
    const origin = new URL(wc.getURL()).origin
    if (expectedOrigin !== undefined && origin !== expectedOrigin)
      throw new Error("browser_cross_origin_blocked")
    return origin
  }
  function run(origin: string, command: Command) {
    const code = `(${interact.toString()})(${JSON.stringify(origin)},${JSON.stringify(command)})`
    return wc.executeJavaScriptInIsolatedWorld(1001, [{ code }])
  }
  return {
    check,
    reset() {
      generation = undefined
      epoch++
      buffer.length = 0
    },
    async snapshot({
      expectedOrigin,
      maxChars,
    }: Scope & { maxChars?: number } = {}) {
      const origin = check(expectedOrigin)
      const token = randomUUID()
      generation = token
      const result = await run(origin, {
        kind: "snapshot",
        generation: token,
        maxChars: bound(maxChars, 20000, 100000),
      })
      if (generation !== token || result.generation !== token)
        throw new Error("browser_stale_ref")
      check(origin)
      return result
    },
    consoleMessages({
      expectedOrigin,
      limit,
      minLevel = "debug",
      since = 0,
    }: Scope & { limit?: number; minLevel?: Level; since?: number } = {}) {
      check(expectedOrigin)
      const matches = buffer.filter(
        (m) =>
          m.seq > since && levels.indexOf(m.level) >= levels.indexOf(minLevel),
      )
      const size = bound(limit, 100, 200)
      const messages = since ? matches.slice(0, size) : matches.slice(-size)
      return { messages, nextSince: messages.at(-1)?.seq ?? seq }
    },
    async screenshot({
      expectedOrigin,
      maxWidth,
    }: Scope & { maxWidth?: number } = {}) {
      const origin = check(expectedOrigin)
      const start = epoch
      let image = await wc.capturePage()
      if (start !== epoch) throw new Error("browser_stale_ref")
      check(origin)
      const width = bound(maxWidth, 1568, 8192)
      if (image.isEmpty()) throw new Error("browser_unavailable")
      if (image.getSize().width > width) image = image.resize({ width })
      return {
        ...image.getSize(),
        pngBase64: image.toPNG({ scaleFactor: 1 }).toString("base64"),
      }
    },
    async action(options: Scope & { generation: string } & Action) {
      if (!generation || options.generation !== generation)
        return { ok: false, error: "browser_stale_ref" }
      return run(check(options.expectedOrigin), options)
    },
  }
}
