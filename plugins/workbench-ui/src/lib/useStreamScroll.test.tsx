/** @vitest-environment jsdom */

import { act, cleanup, fireEvent, render, screen } from "@testing-library/react"
import { Profiler, useLayoutEffect, useRef } from "react"
import { afterEach, beforeEach, expect, it, vi } from "vitest"
import { createWorkbenchStores } from "../stores.js"
import {
  prioritizeScroll,
  type ScrollAdjustment,
  useStreamScroll,
} from "./useStreamScroll.js"

const history = (size: number) =>
  Array.from({ length: size }, (_, i) => ({
    id: String(i),
    reply: true,
    settled: true,
  }))

let resize: () => void
let imageHeight: number
let viewportHeight: number
let zoom: number

beforeEach(() => {
  resize = () => {}
  imageHeight = 0
  viewportHeight = 100
  zoom = 1
  vi.stubGlobal(
    "ResizeObserver",
    class {
      constructor(callback: () => void) {
        resize = () => act(callback)
      }
      observe() {}
      disconnect() {}
    },
  )
})

afterEach(() => {
  cleanup()
  vi.useRealTimers()
  localStorage.clear()
  vi.unstubAllGlobals()
})

// JSDOM has no box layout. Rows are 40px high, with a resizable image in
// the first row. The viewport is inset from the page and clamps scrollTop.
function Stream({
  entries = history(10),
  activityKey = "",
  daemonId = "daemon",
  workspaceId = "workspace",
  threadId = "thread",
  standalone = false,
}: {
  entries?: ReturnType<typeof history>
  activityKey?: string
  daemonId?: string
  workspaceId?: string
  threadId?: string
  standalone?: boolean
}) {
  const viewport = useRef<HTMLDivElement>(null)
  const contentRef = useRef<HTMLDivElement>(null)
  useLayoutEffect(() => {
    const host = viewport.current
    const content = contentRef.current
    if (!host || !content) return
    const rows = content.querySelectorAll<HTMLElement>("[data-entry-key]")
    let top = host.scrollTop
    Object.defineProperties(host, {
      currentCSSZoom: { configurable: true, get: () => zoom },
      scrollHeight: {
        configurable: true,
        get: () => rows.length * 40 + imageHeight,
      },
      clientHeight: { configurable: true, get: () => viewportHeight },
      scrollTop: {
        configurable: true,
        get: () => top,
        set: (y: number) => {
          top = Math.max(0, Math.min(y, host.scrollHeight - viewportHeight))
        },
      },
    })
    host.getBoundingClientRect = () =>
      new DOMRect(0, 20, 300, viewportHeight * zoom)
    rows.forEach((row, index) => {
      row.getBoundingClientRect = () =>
        new DOMRect(
          0,
          20 + (40 * index + (index ? imageHeight : 0) - top) * zoom,
          300,
          (index ? 40 : 40 + imageHeight) * zoom,
        )
    })
  })
  const {
    detached,
    unseenReplies,
    hasUnseenOutput,
    showPill,
    scrollToEntry,
    jumpToBottom,
    startIndex,
    loadEarlier,
  } = useStreamScroll({
    contentRef,
    daemonId,
    workspaceId,
    threadId,
    entries,
    activityKey,
  })
  return (
    <div
      ref={viewport}
      className={standalone ? undefined : "overflow-y-auto"}
      data-testid="host"
    >
      <button type="button" onClick={() => scrollToEntry("1")}>
        Go to first prompt
      </button>
      {showPill && (
        <output>
          {unseenReplies || (hasUnseenOutput ? "New output" : "Jump to bottom")}
        </output>
      )}
      <section>
        <div ref={contentRef}>
          {startIndex > 0 && (
            <button type="button" onClick={loadEarlier}>
              Earlier
            </button>
          )}
          <img alt="preview" />
          <input aria-label="edit" />
          {entries.slice(startIndex).map(({ id }) => (
            <div key={id} data-entry-key={id}>
              <button type="button">{id}</button>
            </div>
          ))}
          {detached && (
            <button type="button" onClick={jumpToBottom}>
              Jump {unseenReplies}
            </button>
          )}
        </div>
      </section>
    </div>
  )
}

const host = () => screen.getByTestId("host")
const jump = () => screen.queryByText(/^Jump /)
function scrollTo(top: number) {
  host().scrollTop = top
  fireEvent.scroll(host())
}

it("keeps following through layout scrolls, resizes and streaming", () => {
  const { rerender } = render(<Stream />)
  expect(host().scrollTop).toBe(300)
  scrollTo(299)
  expect(jump()).toBeNull()
  imageHeight = 51
  resize()
  expect(host().scrollTop).toBe(351)
  viewportHeight = 140
  resize()
  expect(host().scrollTop).toBe(311)
  imageHeight = 69
  rerender(<Stream activityKey="chunk" />)
  expect(host().scrollTop).toBe(329)
})

it.each([
  ["wheel", () => fireEvent.wheel(host(), { deltaY: -10 })],
  [
    "touch",
    () => {
      fireEvent.touchStart(host(), { touches: [{ clientY: 100 }] })
      fireEvent.touchMove(host(), { touches: [{ clientY: 150 }] })
    },
  ],
  ...["PageUp", "Home", "ArrowUp"].map(
    (key) => [key, () => fireEvent.keyDown(host(), { key })] as const,
  ),
] as const)(
  "detaches on %s and re-arms when scrolled to bottom",
  (_, gesture) => {
    const { rerender } = render(<Stream />)
    gesture()
    scrollTo(50)
    rerender(<Stream entries={history(11)} />)
    expect(host().scrollTop).toBe(50)
    expect(screen.getByText("Jump 1")).toBeTruthy()
    scrollTo(336)
    expect(jump()).toBeNull()
    rerender(<Stream entries={history(12)} />)
    expect(host().scrollTop).toBe(380)
  },
)

it("ignores zoom, editing, composition and downward gestures", () => {
  render(<Stream />)
  fireEvent.wheel(host(), { deltaY: -1, ctrlKey: true })
  fireEvent.wheel(host(), { deltaY: 1 })
  fireEvent.keyDown(screen.getByLabelText("edit"), { key: "Home" })
  fireEvent.keyDown(host(), { key: "PageUp", isComposing: true })
  fireEvent.keyDown(host(), { key: "ArrowUp", keyCode: 229 })
  fireEvent.touchStart(host(), { touches: [{ clientY: 100 }] })
  fireEvent.touchMove(host(), { touches: [{ clientY: 50 }] })
  expect(jump()).toBeNull()
})

it.each(["PageUp", "Home", "ArrowUp", " "])(
  "listens for %j from descendants, ignoring popovers",
  (key) => {
    render(<Stream />)
    const keyEvent = { key, shiftKey: key === " " }
    const button = screen.getByText("2")
    button.setAttribute("popover", "")
    fireEvent.keyDown(button, keyEvent)
    expect(jump()).toBeNull()
    button.removeAttribute("popover")
    fireEvent.keyDown(button, keyEvent)
    expect(jump()?.textContent).toBe("Jump 0")
  },
)

it("ignores wheel jitter and debounces only showing at >48px, with immediate hide and rearm at 4px", () => {
  vi.useFakeTimers()
  const { rerender } = render(<Stream />)
  const advance = (ms: number) =>
    act(() => {
      vi.advanceTimersByTime(ms)
    })
  fireEvent.wheel(host(), { deltaY: -1 })
  scrollTo(299)
  expect(jump()).toBeNull()
  scrollTo(252)
  advance(200)
  expect(screen.queryByRole("status")).toBeNull()
  scrollTo(251)
  advance(149)
  expect(screen.queryByRole("status")).toBeNull()
  advance(1)
  expect(screen.getByRole("status").textContent).toBe("Jump to bottom")
  rerender(<Stream activityKey="delta" />)
  expect(screen.getByRole("status").textContent).toBe("New output")
  rerender(<Stream entries={history(11)} activityKey="delta" />)
  expect(screen.getByRole("status").textContent).toBe("1")
  scrollTo(292)
  expect(screen.queryByRole("status")).toBeNull()
  scrollTo(335)
  expect(jump()).toBeTruthy()
  scrollTo(336)
  expect(jump()).toBeNull()
  scrollTo(240)
  advance(150)
  expect(screen.getByRole("status").textContent).toBe("Jump to bottom")
})

it("expands truncated history before scrolling and clears a temporary highlight", () => {
  vi.useFakeTimers()
  const scrollIntoView = vi.fn()
  const original = HTMLElement.prototype.scrollIntoView
  HTMLElement.prototype.scrollIntoView = scrollIntoView
  try {
    render(<Stream entries={history(200)} />)
    expect(screen.queryByText("1")).toBeNull()
    fireEvent.click(screen.getByText("Go to first prompt"))
    const row = screen.getByText("1").parentElement
    expect(scrollIntoView).toHaveBeenCalledWith({
      block: "start",
      behavior: "smooth",
    })
    expect(row?.dataset.highlighted).toBe("true")
    expect(jump()).toBeTruthy()
    act(() => {
      vi.advanceTimersByTime(1200)
    })
    expect(row?.dataset.highlighted).toBeUndefined()
  } finally {
    HTMLElement.prototype.scrollIntoView = original
  }
})

it("forces bottom immediately and over both frames but yields to a scrollbar drag", () => {
  vi.useFakeTimers()
  render(<Stream />)
  scrollTo(80)
  fireEvent.click(screen.getByText("Jump 0"))
  expect(host().scrollTop).toBe(300)
  imageHeight = 23
  act(() => {
    vi.advanceTimersToNextFrame()
  })
  expect(host().scrollTop).toBe(323)
  imageHeight = 32
  act(() => {
    vi.advanceTimersToNextFrame()
  })
  expect(host().scrollTop).toBe(332)
  scrollTo(80)
  fireEvent.click(screen.getByText("Jump 0"))
  scrollTo(130)
  act(() => {
    vi.advanceTimersToNextFrame()
  })
  expect(host().scrollTop).toBe(130)
})

it("skips commits for focus changes outside rows and within the same row", () => {
  const onRender = vi.fn()
  render(
    <Profiler id="stream" onRender={onRender}>
      <Stream />
    </Profiler>,
  )
  onRender.mockClear()
  const edit = screen.getByLabelText("edit")
  act(() => edit.focus())
  act(() => edit.blur())
  expect(onRender).not.toHaveBeenCalled()
  const first = screen.getByText("2")
  const second = document.createElement("button")
  first.parentElement?.append(second)
  act(() => first.focus())
  onRender.mockClear()
  act(() => second.focus())
  expect(onRender).not.toHaveBeenCalled()
})

it("lets a nested tool log consume upward gestures until it reaches its top", () => {
  render(<Stream />)
  const log = document.createElement("pre")
  log.style.overflowY = "auto"
  Object.defineProperties(log, {
    clientHeight: { value: 60 },
    scrollHeight: { value: 180 },
  })
  log.scrollTop = 45
  screen.getByText("2").parentElement?.append(log)
  fireEvent.keyDown(log, { key: "ArrowUp" })
  fireEvent.wheel(log, { deltaY: -10 })
  expect(jump()).toBeNull()
  log.scrollTop = 0
  fireEvent.wheel(log, { deltaY: -10 })
  expect(jump()?.textContent).toBe("Jump 0")
})

it("leaves viewport clamping to the browser when detached", () => {
  render(<Stream />)
  fireEvent.wheel(host(), { deltaY: -10 })
  scrollTo(240)
  viewportHeight = 260
  scrollTo(140)
  resize()
  viewportHeight = 100
  resize()
  expect(host().scrollTop).toBe(140)
  expect(jump()?.textContent).toBe("Jump 0")
})

it.each([true, false])(
  "keeps upward movement before the browser dispatches scroll (wheel %s)",
  (wheel) => {
    const entries = history(10)
    const { rerender } = render(<Stream entries={entries} />)
    if (wheel) fireEvent.wheel(host(), { deltaY: -80 })
    host().scrollTop = 220
    rerender(<Stream entries={entries} activityKey="chunk" />)
    fireEvent.scroll(host())
    expect(host().scrollTop).toBe(220)
  },
)

it("counts only new reply identities, independent of chunks and completion", () => {
  const { rerender } = render(<Stream />)
  fireEvent.wheel(host(), { deltaY: -120 })
  scrollTo(90)
  const rows = [...history(10), { id: "human", reply: false, settled: true }]
  rerender(<Stream entries={rows} activityKey="chunk" />)
  expect(jump()?.textContent).toBe("Jump 0")
  const live = { id: "agent", reply: true, settled: false }
  rerender(<Stream entries={[...rows, live]} />)
  expect(jump()?.textContent).toBe("Jump 1")
  rerender(
    <Stream
      entries={[...rows, { ...live, settled: true }]}
      activityKey="end"
    />,
  )
  expect(jump()?.textContent).toBe("Jump 1")
  rerender(<Stream entries={[...rows, live, { ...live, id: "peer" }]} />)
  expect(jump()?.textContent).toBe("Jump 2")
  expect(host().scrollTop).toBe(90)
})

it("keeps prepended history out of the new-reply count", () => {
  const { rerender } = render(<Stream />)
  fireEvent.wheel(host(), { deltaY: -200 })
  scrollTo(97)
  rerender(
    <Stream
      entries={[{ id: "old", reply: true, settled: true }, ...history(11)]}
    />,
  )
  expect(jump()?.textContent).toBe("Jump 1")
  expect(host().scrollTop).toBe(97)
})

it.each([true, false])(
  "never overrides native scrolling during image decode and reflow (scroll first %s)",
  (scrollFirst) => {
    render(<Stream />)
    fireEvent.wheel(host(), { deltaY: -10 })
    scrollTo(90)
    imageHeight = 83
    if (scrollFirst) scrollTo(60)
    resize()
    expect(host().scrollTop).toBe(scrollFirst ? 60 : 90)
    fireEvent.scroll(host())
    imageHeight = 119
    fireEvent.load(screen.getByAltText("preview"))
    expect(host().scrollTop).toBe(scrollFirst ? 60 : 90)
    expect(jump()?.textContent).toBe("Jump 0")
  },
)

it.each(["daemonId", "workspaceId", "threadId"])(
  "isolates anchors by %s and restores using the entry key",
  (field) => {
    const { rerender } = render(<Stream />)
    fireEvent.wheel(host(), { deltaY: -10 })
    scrollTo(90)
    rerender(<Stream {...{ [field]: "other" }} />)
    expect(jump()).toBeNull()
    expect(host().scrollTop).toBe(300)
    const prepended = [
      { id: "earlier", reply: true, settled: true },
      ...history(10),
    ]
    rerender(<Stream entries={prepended} />)
    expect(host().scrollTop).toBe(130)
    expect(jump()?.textContent).toBe("Jump 0")
    fireEvent.click(screen.getByText("Jump 0"))
    rerender(<Stream {...{ [field]: "other" }} />)
    rerender(<Stream />)
    expect(host().scrollTop).toBe(300)
    expect(jump()).toBeNull()
  },
)

it("restores a detached offset on reload after delayed hydration", () => {
  const { unmount } = render(<Stream />)
  fireEvent.wheel(host(), { deltaY: -120 })
  scrollTo(127)
  fireEvent(window, new Event("pagehide"))
  unmount()
  const { rerender } = render(<Stream entries={[]} />)
  imageHeight = 53
  rerender(<Stream />)
  expect(host().scrollTop).toBe(180)
  expect(jump()?.textContent).toBe("Jump 0")
})

it("uses the incoming thread's rows when layout runs during observer setup", () => {
  const { rerender } = render(<Stream />)
  fireEvent.wheel(host(), { deltaY: -120 })
  scrollTo(127)
  rerender(<Stream threadId="other" entries={history(3)} />)
  vi.stubGlobal(
    "ResizeObserver",
    class {
      constructor(private readonly callback: () => void) {}
      observe() {
        this.callback()
      }
      disconnect() {}
    },
  )
  rerender(<Stream />)
  expect(jump()?.textContent).toBe("Jump 0")
  expect(host().scrollTop).toBe(127)
})

it("removes the persisted anchor immediately when returning to follow mode", () => {
  render(<Stream />)
  fireEvent.wheel(host(), { deltaY: -120 })
  scrollTo(127)
  fireEvent(window, new Event("pagehide"))
  expect(localStorage.length).toBeGreaterThan(0)
  fireEvent.click(screen.getByText("Jump 0"))
  expect(localStorage.length).toBe(0)
})

it("discards a stored follow marker when the thread opens", () => {
  const key = 'heph.stream.v1.["daemon","workspace","thread"]'
  localStorage.setItem(key, JSON.stringify({ following: true }))
  render(<Stream />)
  expect(host().scrollTop).toBe(300)
  expect(localStorage.getItem(key)).toBeNull()
})

it("remembers the 50 most recently read threads without evicting other settings", () => {
  localStorage.setItem("heph.streamWidth", "640")
  const { rerender, unmount } = render(<Stream threadId="0" />)
  for (let i = 0; i < 50; i++) {
    if (i) rerender(<Stream threadId={String(i)} />)
    fireEvent.wheel(host(), { deltaY: -120 })
    scrollTo(130)
  }
  rerender(<Stream threadId="0" />)
  expect(host().scrollTop).toBe(130)
  rerender(<Stream threadId="50" />)
  fireEvent.wheel(host(), { deltaY: -120 })
  scrollTo(140)
  unmount()
  const next = render(<Stream threadId="1" />)
  expect(jump()).toBeNull()
  next.rerender(<Stream threadId="2" />)
  expect(host().scrollTop).toBe(130)
  next.rerender(<Stream threadId="0" />)
  expect(host().scrollTop).toBe(130)
  next.rerender(<Stream threadId="50" />)
  expect(host().scrollTop).toBe(140)
  expect(localStorage.getItem("heph.streamWidth")).toBe("640")
})

it("evicts deletions missed while offline only after a successful full snapshot", () => {
  const stores = createWorkbenchStores()
  stores.daemon.set((prev) => ({ ...prev, endpoint: { url: "daemon" } }))
  const { rerender, unmount } = render(<Stream daemonId="other" />)
  fireEvent.wheel(host(), { deltaY: -120 })
  scrollTo(100)
  rerender(<Stream threadId="live" />)
  fireEvent.wheel(host(), { deltaY: -120 })
  scrollTo(110)
  rerender(<Stream />)
  fireEvent.wheel(host(), { deltaY: -120 })
  scrollTo(120)
  fireEvent(window, new Event("pagehide"))
  stores.beginHydration().finish()
  expect(localStorage.length).toBe(3)
  const fence = stores.beginHydration()
  stores.thread.set(() => [
    {
      id: "live",
      workspaceId: "workspace",
      channelId: "channel",
      createdAt: "2026-12-24T00:00:00.000Z",
    },
  ])
  fence.finish(10)
  unmount()
  const next = render(<Stream />)
  expect(jump()).toBeNull()
  next.rerender(<Stream daemonId="other" />)
  expect(host().scrollTop).toBe(100)
  next.rerender(<Stream threadId="live" />)
  expect(host().scrollTop).toBe(110)
})

it.each(["thread.deleted", "channel.deleted", "workspace.deleted"])(
  "evicts only matching anchors on %s even before unmount",
  (type) => {
    const stores = createWorkbenchStores()
    stores.daemon.set((prev) => ({ ...prev, endpoint: { url: "daemon" } }))
    const createdAt = "2026-12-24T00:00:00.000Z"
    const workspaceId = "workspace"
    const channelId = "channel"
    stores.thread.set(() => [
      { id: "thread", channelId, workspaceId, createdAt },
    ])
    const { rerender, unmount } = render(<Stream daemonId="other" />)
    fireEvent.wheel(host(), { deltaY: -120 })
    scrollTo(100)
    rerender(<Stream workspaceId="other" />)
    fireEvent.wheel(host(), { deltaY: -120 })
    scrollTo(110)
    rerender(<Stream threadId="unrelated" />)
    fireEvent.wheel(host(), { deltaY: -120 })
    scrollTo(120)
    rerender(<Stream />)
    fireEvent.wheel(host(), { deltaY: -120 })
    scrollTo(130)
    fireEvent(window, new Event("pagehide"))
    stores.applyEnvelope({
      type,
      workspaceId,
      id: "evt",
      seq: 1,
      createdAt,
      payload: { threadId: "thread", channelId, workspaceId },
    })
    unmount()
    const next = render(<Stream />)
    expect(jump()).toBeNull()
    next.rerender(<Stream daemonId="other" />)
    expect(host().scrollTop).toBe(100)
    next.rerender(<Stream workspaceId="other" />)
    expect(host().scrollTop).toBe(110)
    next.rerender(<Stream threadId="unrelated" />)
    expect(host().scrollTop).toBe(type === "workspace.deleted" ? 300 : 120)
  },
)

it("follows the current thread if a stored row no longer exists", () => {
  const { unmount } = render(<Stream />)
  fireEvent.wheel(host(), { deltaY: -100 })
  scrollTo(130)
  unmount()
  render(<Stream entries={history(10).filter((row) => row.id !== "3")} />)
  expect(host().scrollTop).toBe(260)
  expect(jump()).toBeNull()
})

it("windows 1,000 settled entries and keeps a focused live row mounted as it settles", () => {
  const entries = history(1000)
  entries[910].settled = false
  const { rerender } = render(<Stream entries={entries} />)
  expect(screen.queryByText("909")).toBeNull()
  const button = screen.getByText("910")
  act(() => button.focus())
  rerender(<Stream entries={history(1001)} />)
  expect(document.activeElement).toBe(button)
  act(() => button.blur())
  expect(screen.queryByText("910")).toBeNull()
  expect(host().querySelectorAll("[data-entry-key]")).toHaveLength(80)
  expect(screen.getByText("1000")).toBeTruthy()
})

it("reserves the live tail in addition to 80 settled entries", () => {
  const entries = history(82)
  entries[81].settled = false
  render(<Stream entries={entries} />)
  expect(screen.queryByText("0")).toBeNull()
  expect(screen.getByText("1")).toBeTruthy()
  expect(screen.getByText("81")).toBeTruthy()
})

it("can reveal older rows in a standalone stream without a scrollable wrapper", () => {
  render(<Stream standalone entries={history(10000)} />)
  expect(host().querySelectorAll("[data-entry-key]")).toHaveLength(80)
  fireEvent.click(screen.getByText("Earlier"))
  expect(screen.getByText("9840")).toBeTruthy()
  expect(screen.queryByText("9839")).toBeNull()
})

it("preserves the current row when loading history, appending and reloading", () => {
  const { rerender, unmount } = render(<Stream entries={history(1000)} />)
  expect(screen.queryByText("919")).toBeNull()
  scrollTo(12)
  fireEvent.click(screen.getByText("Earlier"))
  expect(screen.getByText("840")).toBeTruthy()
  expect(host().scrollTop).toBe(3212)
  expect(jump()?.textContent).toBe("Jump 0")
  scrollTo(95)
  rerender(<Stream entries={history(1002)} />)
  expect(host().scrollTop).toBe(95)
  expect(jump()?.textContent).toBe("Jump 2")
  unmount()
  render(<Stream entries={history(1002)} />)
  const row = screen.getByText("842").closest("[data-entry-key]")
  expect(row?.getBoundingClientRect().top).toBe(5)
  expect(screen.getByText("1001")).toBeTruthy()
  fireEvent.click(screen.getByText(/^Jump /))
  expect(host().querySelectorAll("[data-entry-key]")).toHaveLength(80)
  expect(host().scrollTop).toBe(3100)
})

it("only auto-prepends at the top on a reader gesture, compensating the final partial page", () => {
  render(<Stream entries={history(170)} />)
  scrollTo(0)
  expect(screen.queryByText("89")).toBeNull()
  fireEvent.wheel(host(), { deltaY: -100 })
  expect(screen.getByText("10")).toBeTruthy()
  expect(host().scrollTop).toBe(3200)
  fireEvent.scroll(host())
  fireEvent.keyDown(host(), { key: "Home" })
  scrollTo(0)
  expect(screen.getByText("0")).toBeTruthy()
  expect(screen.queryByText("Earlier")).toBeNull()
  expect(host().scrollTop).toBe(400)
})

it.each([0.94, 1.07])(
  "respects reader movement, reflow and prepend at %s CSS zoom",
  (scale) => {
    zoom = scale
    const entries = history(165)
    const { unmount } = render(<Stream entries={entries} />)
    fireEvent.wheel(host(), { deltaY: -120 })
    scrollTo(115)
    expect(host().scrollTop).toBeCloseTo(115)
    imageHeight = 47
    resize()
    expect(host().scrollTop).toBeCloseTo(115)
    fireEvent.click(screen.getByText("Earlier"))
    expect(host().scrollTop).toBeCloseTo(3315)
    unmount()
    render(<Stream entries={entries} />)
    const position = screen
      .getByText("86")
      .closest("[data-entry-key]")
      ?.getBoundingClientRect().top
    expect(position).toBeCloseTo(20 - 28 * scale)
  },
)

it("arbitrates adjustments independently of arrival order", () => {
  const ordered: ScrollAdjustment[] = [
    { kind: "restore", anchor: { entryId: "1", offset: 3 } },
    { kind: "prepend", top: 100, height: 400 },
    { kind: "new_turn", entryId: "2" },
    { kind: "follow_end" },
    { kind: "none" },
  ]
  for (const [index, higher] of ordered.entries()) {
    for (const lower of ordered.slice(index + 1)) {
      expect(prioritizeScroll(lower, higher)).toBe(higher)
      expect(prioritizeScroll(higher, lower)).toBe(higher)
    }
  }
  const latest = { kind: "new_turn", entryId: "3" } as const
  expect(prioritizeScroll(ordered[2], latest)).toBe(latest)
})

it("applies only prepend when navigation and image load race a history commit", () => {
  render(<Stream entries={history(160)} />)
  scrollTo(12)
  const earlier = screen.getByText("Earlier")
  const navigate = screen.getByText("Go to first prompt")
  act(() => {
    earlier.click()
    navigate.click()
    fireEvent.load(screen.getByAltText("preview"))
  })
  expect(host().scrollTop).toBe(3212)
  expect(host().querySelector("[data-highlighted]")).toBeNull()
  resize()
  expect(host().scrollTop).toBe(3212)
  expect(host().querySelector("[data-highlighted]")).toBeNull()
})
