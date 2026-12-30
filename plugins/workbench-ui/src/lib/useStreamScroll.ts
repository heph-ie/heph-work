import { isImeCompositionKey } from "@heph/ui"
import {
  type RefObject,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from "react"
import {
  type Anchor,
  readAnchor,
  streamAnchorKey,
  trackAnchor,
} from "./stream-anchors.js"

interface StreamEntry {
  id: string
  reply: boolean
  settled: boolean
}

interface StreamScrollOptions {
  contentRef: RefObject<HTMLDivElement | null>
  daemonId: string
  workspaceId: string
  threadId: string
  entries: readonly StreamEntry[]
  activityKey: string
}

const PAGE_SIZE = 80
const ROW = "[data-entry-key]"

function scrollable(node: HTMLElement) {
  return (
    node.matches(".overflow-y-auto, .overflow-y-scroll") ||
    ["auto", "scroll", "overlay"].includes(getComputedStyle(node).overflowY)
  )
}

function findViewport(content: HTMLElement) {
  let node = content.parentElement
  while (node) {
    if (scrollable(node)) return node
    node = node.parentElement
  }
  return content
}

function firstVisible(content: HTMLElement, viewportTop: number) {
  const rows = content.querySelectorAll<HTMLElement>(ROW)
  let low = 0
  let high = rows.length
  while (low < high) {
    const mid = (low + high) >>> 1
    if (rows[mid].getBoundingClientRect().bottom <= viewportTop) low = mid + 1
    else high = mid
  }
  return rows[low]
}

function windowStart(
  entries: readonly StreamEntry[],
  firstId?: string,
  focusedId?: string,
) {
  let start = entries.length
  let settled = 0
  while (start && settled < PAGE_SIZE) {
    if (entries[--start].settled) settled++
  }
  for (let i = 0; i < start; i++) {
    const row = entries[i]
    if (!row.settled || row.id === firstId || row.id === focusedId) return i
  }
  return start
}

export const STREAM_BOTTOM_SHOW_PILL_PX = 48
export const STREAM_BOTTOM_REARM_PX = 4
export const STREAM_PILL_SHOW_DEBOUNCE_MS = 150

export type ScrollAdjustment =
  | { kind: "restore"; anchor: Anchor }
  | { kind: "prepend"; top: number; height: number }
  | { kind: "new_turn"; entryId?: string }
  | { kind: "follow_end" }
  | { kind: "none" }

const priority = {
  restore: 4,
  prepend: 3,
  new_turn: 2,
  follow_end: 1,
  none: 0,
}

export function prioritizeScroll(
  pending: ScrollAdjustment,
  next: ScrollAdjustment,
): ScrollAdjustment {
  return priority[next.kind] >= priority[pending.kind] ? next : pending
}

type ScrollMode =
  | { kind: "following" }
  | {
      kind: "detached"
      firstId?: string
      seen: Set<string>
      activityKey: string
    }

export interface StreamCommands {
  scrollToEntry(id: string): void
  jumpToBottom(): void
}
interface Controller extends StreamCommands {
  layout(): void
  loadEarlier(): void
}

export function useStreamScroll({
  contentRef,
  daemonId,
  workspaceId,
  threadId,
  entries,
  activityKey,
}: StreamScrollOptions) {
  const key = streamAnchorKey(daemonId, workspaceId, threadId)
  const initial = useMemo(() => ({ anchor: readAnchor(key) }), [key])
  const [view, setView] = useState<{
    initial: typeof initial
    mode: ScrollMode
    focusedId?: string
  }>()
  const current = view?.initial === initial ? view : undefined
  const mode = current?.mode
  const firstId =
    mode?.kind === "detached"
      ? mode.firstId
      : !mode
        ? initial.anchor?.entryId
        : undefined
  const focusedId = current?.focusedId
  const startIndex = useMemo(
    () => windowStart(entries, firstId, focusedId),
    [entries, firstId, focusedId],
  )
  const unseenReplies = useMemo(() => {
    if (mode?.kind !== "detached") return 0
    // History prepended before the first known entry isn't a new reply.
    const firstKnown = entries.findIndex((row) => mode.seen.has(row.id))
    let count = 0
    for (let i = firstKnown + 1; i < entries.length; i++) {
      if (entries[i].reply && !mode.seen.has(entries[i].id)) count++
    }
    return count
  }, [entries, mode])
  const [showPill, setShowPill] = useState(false)
  const latest = useRef({ entries, startIndex, activityKey })
  const controller = useRef<Controller | null>(null)

  useLayoutEffect(() => {
    void mode
    latest.current = { entries, startIndex, activityKey }
    controller.current?.layout()
  }, [entries, mode, startIndex, activityKey])

  useLayoutEffect(() => {
    const content = contentRef.current
    if (!content) return
    const viewport = findViewport(content)
    const container =
      viewport.closest<HTMLElement>("[data-thread-container]") ?? viewport
    const storage = trackAnchor(key)
    let pending: ScrollAdjustment = initial.anchor
      ? { kind: "restore", anchor: initial.anchor }
      : { kind: "none" }
    if (!initial.anchor) storage.clear()
    const request = (next: ScrollAdjustment) => {
      pending = prioritizeScroll(pending, next)
      return pending === next
    }
    let position: ScrollMode = { kind: "following" }
    let focusedRow: string | undefined
    let anchor: Anchor | undefined
    let readingUp = false
    let touchY: number | undefined
    let frame = 0
    let timer: number | undefined
    let highlighted: HTMLElement | undefined
    let highlightTimer: number | undefined
    let previousTop = viewport.scrollTop
    let previousHeight = viewport.scrollHeight
    let previousClient = viewport.clientHeight
    const distance = () =>
      viewport.scrollHeight - viewport.clientHeight - viewport.scrollTop
    const rowById = (id: string) =>
      Array.from(content.querySelectorAll<HTMLElement>(ROW)).find(
        (row) => row.dataset.entryKey === id,
      )
    // Store anchor offsets in CSS pixels, independent of density zoom.
    const offset = (row: HTMLElement) =>
      (row.getBoundingClientRect().top - viewport.getBoundingClientRect().top) /
      (viewport.currentCSSZoom || 1)
    const persist = () => {
      if (position.kind === "detached" && anchor) storage.save(anchor)
    }
    const updatePill = () => {
      if (
        position.kind === "following" ||
        distance() <= STREAM_BOTTOM_SHOW_PILL_PX
      ) {
        window.clearTimeout(timer)
        timer = undefined
        setShowPill(false)
      } else if (timer === undefined) {
        timer = window.setTimeout(
          () => setShowPill(true),
          STREAM_PILL_SHOW_DEBOUNCE_MS,
        )
      }
    }
    // A synchronous programmatic write records its destination immediately.
    // Its delayed scroll event therefore has zero movement, while a reader's
    // next gesture (even during the same animation frame) still wins.
    const remember = () => {
      previousTop = viewport.scrollTop
      previousHeight = viewport.scrollHeight
      previousClient = viewport.clientHeight
      if (position.kind === "detached") {
        const row = firstVisible(content, viewport.getBoundingClientRect().top)
        const entryId = row?.dataset.entryKey
        if (row && entryId) anchor = { entryId, offset: offset(row) }
      }
      updatePill()
    }
    const transition = (next: ScrollMode) => {
      position = next
      setView({ initial, mode: next, focusedId: focusedRow })
    }
    const detach = (index = latest.current.startIndex) => {
      const { entries: rows, activityKey } = latest.current
      transition({
        ...(position.kind === "detached"
          ? position
          : {
              kind: "detached",
              seen: new Set(rows.map((row) => row.id)),
              activityKey,
            }),
        firstId: rows[index]?.id,
      })
    }
    const loadEarlier = () => {
      const start = latest.current.startIndex
      if (!start || pending.kind === "prepend") return
      if (
        !request({
          kind: "prepend",
          top: viewport.scrollTop,
          height: viewport.scrollHeight,
        })
      )
        return
      readingUp = false
      detach(Math.max(0, start - PAGE_SIZE))
    }
    const follow = () => {
      readingUp = false
      anchor = undefined
      storage.clear()
      transition({ kind: "following" })
    }
    const pin = () => {
      if (viewport === content)
        content.lastElementChild?.scrollIntoView?.({ block: "end" })
      else if (distance() !== 0)
        viewport.scrollTop = Math.max(
          0,
          viewport.scrollHeight - viewport.clientHeight,
        )
    }
    const jumpToBottom = () => {
      if (!request({ kind: "new_turn" })) return
      follow()
      cancelAnimationFrame(frame)
      frame = requestAnimationFrame(() => {
        layout()
        frame = requestAnimationFrame(() => layout())
      })
    }
    const scrollToEntry = (id: string) => {
      const index = latest.current.entries.findIndex((row) => row.id === id)
      if (index < 0) return
      if (!request({ kind: "new_turn", entryId: id })) return
      readingUp = false
      detach(Math.min(index, latest.current.startIndex))
    }
    const clearHighlight = () => {
      if (highlighted) delete highlighted.dataset.highlighted
      window.clearTimeout(highlightTimer)
    }
    const detectMovement = () => {
      const movement = viewport.scrollTop - previousTop
      const unchanged =
        previousHeight === viewport.scrollHeight &&
        previousClient === viewport.clientHeight
      if (
        unchanged &&
        movement < 0 &&
        distance() > STREAM_BOTTOM_REARM_PX &&
        position.kind === "following"
      )
        detach()
      if (position.kind === "detached") {
        if (movement > 0) {
          readingUp = false
          if (unchanged && distance() <= STREAM_BOTTOM_REARM_PX) follow()
        } else if (readingUp && viewport.scrollTop <= 1) loadEarlier()
      }
    }
    const layout = (committed = false) => {
      // React layout may run before a pending native scroll event.
      if (pending.kind === "none") {
        detectMovement()
        // A gesture detected here can itself schedule a history commit.
        committed = false
      }
      const adjustment = prioritizeScroll(pending, {
        kind: position.kind === "following" ? "follow_end" : "none",
      })
      // A resize or image load can arrive before React mounts the new rows.
      if (adjustment.kind === "restore" && !latest.current.entries.length)
        return
      if (
        !committed &&
        (adjustment.kind === "prepend" || adjustment.kind === "new_turn")
      )
        return
      pending = { kind: "none" }
      switch (adjustment.kind) {
        case "restore": {
          const row = rowById(adjustment.anchor.entryId)
          if (row) {
            viewport.scrollTop += offset(row) - adjustment.anchor.offset
            detach()
          } else {
            follow()
            pin()
          }
          break
        }
        case "prepend":
          viewport.scrollTop =
            adjustment.top + viewport.scrollHeight - adjustment.height
          break
        case "new_turn": {
          if (adjustment.entryId === undefined) {
            pin()
            break
          }
          const row = rowById(adjustment.entryId)
          if (!row) break
          row.scrollIntoView?.({
            block: "start",
            behavior: window.matchMedia?.("(prefers-reduced-motion: reduce)")
              .matches
              ? "instant"
              : "smooth",
          })
          clearHighlight()
          highlighted = row
          row.dataset.highlighted = "true"
          highlightTimer = window.setTimeout(clearHighlight, 1200)
          break
        }
        case "follow_end":
          pin()
          break
        case "none":
          break
      }
      remember()
    }
    const scroll = () => {
      detectMovement()
      remember()
    }
    const gesture = (event: Event, delta: number) => {
      if (event.defaultPrevented) return
      for (const target of event.composedPath()) {
        if (target === viewport || target === container) break
        if (
          target instanceof HTMLElement &&
          target.scrollTop > 0 &&
          scrollable(target)
        )
          return
      }
      readingUp = delta < 0
      if (!readingUp) return
      if (viewport.scrollTop <= 1 && latest.current.startIndex) loadEarlier()
      else if (
        position.kind === "following" &&
        viewport.scrollTop > 0 &&
        distance() - delta > STREAM_BOTTOM_REARM_PX
      )
        detach()
    }
    const wheel = (event: WheelEvent) => {
      if (!event.ctrlKey && event.deltaY) gesture(event, event.deltaY)
    }
    const touchStart = (event: TouchEvent) => {
      touchY = event.touches.length === 1 ? event.touches[0].clientY : undefined
    }
    const touchMove = (event: TouchEvent) => {
      const previous = touchY
      touchStart(event)
      if (previous !== undefined && touchY !== undefined && touchY !== previous)
        gesture(event, previous - touchY)
    }
    const keyDown = (event: KeyboardEvent) => {
      if (
        isImeCompositionKey(event) ||
        (event.target instanceof Element &&
          event.target.closest(
            'input, textarea, select, [contenteditable], [role="textbox"], [role="dialog"], [role="menu"], [role="listbox"], [popover]',
          ))
      )
        return
      if (
        ["PageUp", "Home", "ArrowUp"].includes(event.key) ||
        (event.shiftKey && event.key === " ")
      ) {
        gesture(event, -Infinity)
        if (
          event.target instanceof Node &&
          !viewport.contains(event.target) &&
          !event.defaultPrevented
        ) {
          event.preventDefault()
          const amount =
            event.key === "Home"
              ? viewport.scrollHeight
              : event.key === "ArrowUp"
                ? 40
                : viewport.clientHeight
          viewport.scrollBy?.({ top: -amount })
        }
      }
    }
    const focus = (event: FocusEvent) => {
      const target =
        event.type === "focusin" ? event.target : event.relatedTarget
      const id =
        target instanceof Element && content.contains(target)
          ? target.closest<HTMLElement>(ROW)?.dataset.entryKey
          : undefined
      if (focusedRow === id) return
      focusedRow = id
      setView({ initial, mode: position, focusedId: id })
    }
    const reflow = () => layout()
    controller.current = {
      layout: () => layout(true),
      jumpToBottom,
      loadEarlier,
      scrollToEntry,
    }
    const observer =
      typeof ResizeObserver === "undefined" ? null : new ResizeObserver(reflow)
    if (viewport !== content) observer?.observe(viewport)
    observer?.observe(content)
    const listeners = new AbortController()
    const options = { signal: listeners.signal, passive: true }
    content.addEventListener("load", reflow, { ...options, capture: true })
    content.addEventListener("focusin", focus, options)
    content.addEventListener("focusout", focus, options)
    viewport.addEventListener("scroll", scroll, options)
    viewport.addEventListener("wheel", wheel, options)
    viewport.addEventListener("touchstart", touchStart, options)
    viewport.addEventListener("touchmove", touchMove, options)
    container.addEventListener("keydown", keyDown, { signal: listeners.signal })
    window.addEventListener("pagehide", persist, options)
    layout()
    return () => {
      persist()
      storage.close()
      controller.current = null
      observer?.disconnect()
      listeners.abort()
      cancelAnimationFrame(frame)
      window.clearTimeout(timer)
      clearHighlight()
    }
  }, [contentRef, initial, key])

  return {
    detached: mode?.kind === "detached",
    showPill: mode?.kind === "detached" && showPill,
    unseenReplies,
    hasUnseenOutput:
      mode?.kind === "detached" && mode.activityKey !== activityKey,
    startIndex,
    jumpToBottom: () => controller.current?.jumpToBottom(),
    scrollToEntry: (id: string) => controller.current?.scrollToEntry(id),
    loadEarlier: () => controller.current?.loadEarlier(),
  }
}
