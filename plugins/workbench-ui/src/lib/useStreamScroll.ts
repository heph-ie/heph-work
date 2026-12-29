import {
  type RefObject,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from "react"
import { TypedStorage } from "./async-resource.js"
import { isImeCompositionKey } from "./ime.js"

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

interface Anchor {
  entryId: string
  offset: number
}

function readAnchor(key: string) {
  return TypedStorage.get<Anchor | undefined>(
    key,
    (raw) => {
      const value = JSON.parse(raw)
      if (
        value?.following === false &&
        typeof value.entryId === "string" &&
        Number.isFinite(value.offset)
      )
        return { entryId: value.entryId, offset: value.offset }
    },
    undefined,
  )
}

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

type Position =
  | { phase: "following" }
  | { phase: "restoring"; anchor: Anchor }
  | { phase: "detached"; firstId?: string; seen: Set<string> }

interface Controller {
  layout: () => void
  jump: () => void
  earlier: () => void
}

export function useStreamScroll({
  contentRef,
  daemonId,
  workspaceId,
  threadId,
  entries,
  activityKey,
}: StreamScrollOptions) {
  const key = `heph.stream.v1.${JSON.stringify([daemonId, workspaceId, threadId])}`
  const initial = useMemo<Position>(() => {
    const anchor = readAnchor(key)
    return anchor ? { phase: "restoring", anchor } : { phase: "following" }
  }, [key])
  const [view, setView] = useState<{
    initial: Position
    position: Position
    focusedId?: string
  }>({ initial, position: initial })
  const { position, focusedId } =
    view.initial === initial
      ? view
      : { position: initial, focusedId: undefined }
  const firstId =
    position.phase === "restoring"
      ? position.anchor.entryId
      : position.phase === "detached"
        ? position.firstId
        : undefined
  const startIndex = useMemo(
    () => windowStart(entries, firstId, focusedId),
    [entries, firstId, focusedId],
  )
  const newReplies = useMemo(() => {
    if (position.phase !== "detached") return 0
    // Older history can be prepended while a turn streams in the same batch.
    const firstKnown = entries.findIndex((row) => position.seen.has(row.id))
    let count = 0
    for (let i = firstKnown + 1; i < entries.length; i++) {
      if (entries[i].reply && !position.seen.has(entries[i].id)) count++
    }
    return count
  }, [entries, position])
  const latest = useRef({ entries, startIndex })
  const controller = useRef<Controller | null>(null)

  useLayoutEffect(() => {
    const content = contentRef.current
    if (!content) return
    const viewport = findViewport(content)
    let mode: Position = initial
    let anchor = initial.phase === "restoring" ? initial.anchor : undefined
    let node: HTMLElement | undefined
    let previousTop = viewport.scrollTop
    let previousHeight = viewport.clientHeight
    let readingUp = false
    let touchY: number | undefined
    // Density zoom scales client rectangles but not scrollTop. Keep both
    // the stored anchor and scroll compensation in the viewport's CSS pixels.
    const offset = (row: HTMLElement) =>
      (row.getBoundingClientRect().top - viewport.getBoundingClientRect().top) /
      (viewport.currentCSSZoom || 1)
    const remember = () => {
      previousTop = viewport.scrollTop
      previousHeight = viewport.clientHeight
      node = firstVisible(content, viewport.getBoundingClientRect().top)
      const entryId = node?.dataset.entryKey
      if (node && entryId) anchor = { entryId, offset: offset(node) }
    }
    const persist = () => {
      if (mode.phase === "detached" && anchor)
        TypedStorage.set(key, JSON.stringify({ following: false, ...anchor }))
    }
    const transition = (position: Position) => {
      mode = position
      setView((previous) => ({
        initial,
        position,
        focusedId:
          previous.initial === initial ? previous.focusedId : undefined,
      }))
    }
    const detach = (earlier = false) => {
      const { entries: rows, startIndex: start } = latest.current
      transition({
        phase: "detached",
        firstId: rows[earlier ? Math.max(0, start - PAGE_SIZE) : start]?.id,
        seen:
          mode.phase === "detached"
            ? mode.seen
            : new Set(rows.map((row) => row.id)),
      })
    }
    const earlier = () => {
      if (!latest.current.startIndex) return
      readingUp = false
      remember()
      detach(true)
    }
    const jump = () => {
      readingUp = false
      anchor = node = undefined
      TypedStorage.set(key, JSON.stringify({ following: true }))
      transition({ phase: "following" })
    }
    const layout = () => {
      if (mode.phase === "restoring" && !latest.current.entries.length) return
      if (anchor && !node?.isConnected)
        node = Array.from(content.querySelectorAll<HTMLElement>(ROW)).find(
          (row) => row.dataset.entryKey === anchor?.entryId,
        )
      if (mode.phase === "restoring") {
        if (node) detach()
        else jump()
      }
      if (mode.phase === "following") {
        if (viewport === content)
          content.lastElementChild?.scrollIntoView?.({ block: "end" })
        else viewport.scrollTop = viewport.scrollHeight
      } else {
        // Scroll and ResizeObserver can fire in either order. When the row
        // didn't move within the document, only the reader moved.
        const movement = viewport.scrollTop - previousTop
        const shift = anchor && node ? offset(node) - anchor.offset : 0
        if (
          movement &&
          previousHeight === viewport.clientHeight &&
          (!node || Math.abs(shift + movement) <= 1)
        ) {
          if (movement > 0) readingUp = false
          remember()
          if (readingUp && viewport.scrollTop <= 1) earlier()
        } else if (Math.abs(shift) > 0.5) {
          viewport.scrollTop += shift
        }
      }
      previousTop = viewport.scrollTop
      previousHeight = viewport.clientHeight
    }
    const scroll = () => {
      if (mode.phase === "detached" && previousTop !== viewport.scrollTop)
        layout()
    }
    const gesture = (event: Event, up: boolean) => {
      if (event.defaultPrevented) return
      for (const target of event.composedPath()) {
        if (target === viewport) break
        if (
          target instanceof HTMLElement &&
          target.scrollTop > 0 &&
          scrollable(target)
        )
          return
      }
      readingUp = up
      if (
        !up ||
        (viewport.scrollHeight <= viewport.clientHeight &&
          !latest.current.startIndex)
      )
        return
      if (viewport.scrollTop <= 1 && latest.current.startIndex) earlier()
      else if (mode.phase !== "detached") {
        remember()
        detach()
      }
    }
    const wheel = (event: WheelEvent) => {
      if (!event.ctrlKey && event.deltaY) gesture(event, event.deltaY < 0)
    }
    const touchStart = (event: TouchEvent) => {
      touchY = event.touches.length === 1 ? event.touches[0].clientY : undefined
    }
    const touchMove = (event: TouchEvent) => {
      const previous = touchY
      touchStart(event)
      if (previous !== undefined && touchY !== undefined && touchY !== previous)
        gesture(event, touchY > previous)
    }
    const keyDown = (event: KeyboardEvent) => {
      if (
        isImeCompositionKey(event) ||
        (event.target instanceof Element &&
          event.target.closest(
            'input, textarea, select, [contenteditable]:not([contenteditable="false"])',
          ))
      )
        return
      if (
        ["PageUp", "Home", "ArrowUp"].includes(event.key) ||
        (event.shiftKey && event.key === " ")
      )
        gesture(event, true)
    }
    const focus = (event: FocusEvent) => {
      const target =
        event.type === "focusin" ? event.target : event.relatedTarget
      const id =
        target instanceof Element && content.contains(target)
          ? target.closest<HTMLElement>(ROW)?.dataset.entryKey
          : undefined
      setView({ initial, position: mode, focusedId: id })
    }
    controller.current = { layout, jump, earlier }
    const observer =
      typeof ResizeObserver === "undefined" ? null : new ResizeObserver(layout)
    if (viewport !== content) observer?.observe(viewport)
    observer?.observe(content)
    const listeners = new AbortController()
    const options = { signal: listeners.signal, passive: true }
    content.addEventListener("load", layout, { ...options, capture: true })
    content.addEventListener("focusin", focus, options)
    content.addEventListener("focusout", focus, options)
    viewport.addEventListener("scroll", scroll, options)
    viewport.addEventListener("wheel", wheel, options)
    viewport.addEventListener("touchstart", touchStart, options)
    viewport.addEventListener("touchmove", touchMove, options)
    viewport.addEventListener("keydown", keyDown, options)
    window.addEventListener("pagehide", persist, options)
    return () => {
      persist()
      controller.current = null
      observer?.disconnect()
      listeners.abort()
    }
  }, [contentRef, initial, key])

  useLayoutEffect(() => {
    void activityKey
    void position
    latest.current = { entries, startIndex }
    controller.current?.layout()
  }, [activityKey, entries, position, startIndex])

  return {
    detached: position.phase === "detached",
    newReplies,
    startIndex,
    jumpToBottom: () => controller.current?.jump(),
    loadEarlier: () => controller.current?.earlier(),
  }
}
