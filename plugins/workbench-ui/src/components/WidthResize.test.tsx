/** @vitest-environment jsdom */
import { cleanup, fireEvent, render, screen } from "@testing-library/react"
import { afterEach, expect, it, vi } from "vitest"
import { AppProvider } from "../app-context.js"
import { DaemonRpcClient } from "../rpc-client.js"
import { createWorkbenchStores } from "../stores.js"
import { Sidebar } from "./Sidebar.js"
import { TurnStream } from "./TurnStream.js"

afterEach(() => {
  cleanup()
  vi.restoreAllMocks()
  localStorage.clear()
})

function panels() {
  localStorage.setItem("heph.streamWidth", "1000")
  const client = new DaemonRpcClient({
    endpoint: { url: "http://localhost", token: "test" },
  })
  vi.spyOn(client, "call").mockResolvedValue([])
  const { unmount } = render(
    <AppProvider stores={createWorkbenchStores()} client={client}>
      <Sidebar />
      <TurnStream threadId="th" />
    </AppProvider>,
  )
  const sidebar = screen.getByTestId("sidebar-resize-handle")
  const left = screen.getByTestId("stream-width-handle-left")
  const right = screen.getByTestId("stream-width-handle-right")
  const stream = left.parentElement as HTMLElement
  Object.defineProperty(stream.parentElement, "clientWidth", { value: 1100 })
  stream.getBoundingClientRect = () => new DOMRect(0, 0, 1000, 300)
  return { sidebar, left, right, stream, unmount }
}

it("exposes focusable vertical separators and mirrors the reading width arrows", () => {
  const { sidebar, left, right } = panels()
  for (const grip of [sidebar, left, right]) {
    expect(grip.getAttribute("role")).toBe("separator")
    expect(grip.getAttribute("aria-orientation")).toBe("vertical")
    expect(grip.tabIndex).toBe(0)
  }
  fireEvent.keyDown(sidebar, { key: "ArrowLeft" })
  expect(sidebar.getAttribute("aria-valuenow")).toBe("264")
  fireEvent.keyDown(sidebar, { key: "ArrowLeft" })
  expect(screen.getByTestId("sidebar").dataset.compact).toBe("true")
  fireEvent.keyDown(sidebar, { key: "ArrowRight" })
  expect(screen.getByTestId("sidebar").dataset.compact).toBe("false")
  fireEvent.keyDown(sidebar, { key: "Home" })
  expect(localStorage.getItem("heph.sidebarWidth")).toBe("280")
  fireEvent.keyDown(left, { key: "ArrowLeft" })
  expect(right.getAttribute("aria-valuenow")).toBe("1040")
  fireEvent.keyDown(right, { key: "ArrowLeft" })
  expect(left.getAttribute("aria-valuenow")).toBe("1000")
  fireEvent.keyDown(left, { key: "Home" })
  expect(localStorage.getItem("heph.streamWidth")).toBe("820")
})

it("does not resize the stream during composition and clamps to available space", () => {
  const { right, stream } = panels()
  fireEvent.keyDown(right, { key: "ArrowRight", keyCode: 229 })
  expect(stream.style.maxWidth).toBe("1000px")
  for (let i = 0; i < 3; i++) fireEvent.keyDown(right, { key: "ArrowRight" })
  expect(stream.style.maxWidth).toBe("1100px")
})

it.each(["blur", "pointerUp", "mouseUp"] as const)(
  "ends both drags on window %s and ignores subsequent movement",
  (end) => {
    const { sidebar, left, stream } = panels()
    fireEvent.mouseDown(sidebar, { clientX: 280 })
    fireEvent.mouseMove(window, { clientX: 230 })
    expect(localStorage.getItem("heph.sidebarWidth")).toBeNull()
    fireEvent[end](window)
    fireEvent.mouseMove(window, { clientX: 380 })
    fireEvent.mouseUp(window)
    expect(screen.getByTestId("sidebar").style.width).toBe("230px")
    expect(localStorage.getItem("heph.sidebarWidth")).toBe("230")
    fireEvent.mouseDown(left, { clientX: 200 })
    fireEvent.mouseMove(window, { clientX: 185 })
    expect(localStorage.getItem("heph.streamWidth")).toBe("1000")
    fireEvent[end](window)
    fireEvent.mouseMove(window, { clientX: 240 })
    fireEvent.mouseUp(window)
    expect(stream.style.maxWidth).toBe("1030px")
    expect(localStorage.getItem("heph.streamWidth")).toBe("1030")
  },
)

it("tracks only the active pointer and releases it on cancellation", () => {
  const { right, stream } = panels()
  fireEvent.pointerDown(right, { pointerId: 2, button: 0, clientX: 100 })
  fireEvent.pointerUp(window, { pointerId: 1 })
  fireEvent.pointerMove(window, { pointerId: 2, clientX: 120 })
  fireEvent.pointerMove(window, { pointerId: 1, clientX: 110 })
  fireEvent.pointerCancel(window, { pointerId: 2 })
  fireEvent.pointerMove(window, { pointerId: 2, clientX: 160 })
  fireEvent.pointerUp(window, { pointerId: 2 })
  expect(stream.style.maxWidth).toBe("1040px")
})

it("stops a captured drag if the browser releases the pointer early", () => {
  const { sidebar } = panels()
  fireEvent.pointerDown(sidebar, { pointerId: 5, button: 0, clientX: 280 })
  fireEvent.pointerMove(window, { pointerId: 5, clientX: 300 })
  fireEvent.lostPointerCapture(sidebar, { pointerId: 5 })
  fireEvent.pointerMove(window, { pointerId: 5, clientX: 400 })
  fireEvent.pointerUp(window, { pointerId: 5 })
  expect(sidebar.getAttribute("aria-valuenow")).toBe("300")
})

it("drops pending writes when unmounted during a drag", () => {
  const { sidebar, unmount } = panels()
  fireEvent.mouseDown(sidebar, { clientX: 280 })
  fireEvent.mouseMove(window, { clientX: 224 })
  unmount()
  fireEvent.blur(window)
  fireEvent.mouseUp(window)
  expect(localStorage.getItem("heph.sidebarWidth")).toBeNull()
})
