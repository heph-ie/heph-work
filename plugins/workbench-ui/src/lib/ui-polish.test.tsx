/** @vitest-environment jsdom */

import { act, cleanup, fireEvent, render, screen } from "@testing-library/react"
import { afterEach, expect, it, vi } from "vitest"
import { AppProvider } from "../app-context.js"
import { formatTerminalPath } from "../components/BottomTerminalDrawer.js"
import { TurnStream } from "../components/TurnStream.js"
import { ResizeGrip } from "../primitives/ResizeGrip.js"
import { DaemonRpcClient } from "../rpc-client.js"
import { createWorkbenchStores } from "../stores.js"
import { renderMarkdown } from "./markdown.js"

afterEach(() => {
  cleanup()
  vi.unstubAllGlobals()
})

it.each(["vertical", "horizontal"] as const)(
  "centers a short %s grip without a tooltip",
  (orientation) => {
    render(<ResizeGrip orientation={orientation} aria-label="Resize" />)
    const handle = screen.getByRole("separator", { name: "Resize" })
    expect(handle.hasAttribute("title")).toBe(false)
    expect(handle.className).toContain("items-center")
    expect(handle.className).toContain("justify-center")
    const pill = handle.firstElementChild?.className
    expect(pill).toContain(orientation === "vertical" ? "w-1 h-8" : "h-1 w-8")
    expect(pill).toContain("rounded-full")
    expect(pill).not.toMatch(/[hw]-full/)
  },
)

it("starts an ordered list at its first marker", () => {
  render(renderMarkdown("2. B", []))
  expect(screen.getByRole("list").getAttribute("start")).toBe("2")
})

it("keeps nested items under the correct numbered parent", () => {
  const { container } = render(
    renderMarkdown("1. A\n   - sub\n\n2. B\n   1. child", []),
  )
  const lists = container.querySelectorAll(":scope > ol")
  expect(Array.from(lists, (list) => list.getAttribute("start"))).toEqual([
    null,
    "2",
  ])
  expect(lists[0].querySelector("li > ul > li")?.textContent).toBe("sub")
  expect(lists[1].querySelector("li > ol > li")?.textContent).toBe("child")
})

it("shortens terminal paths while keeping the project", () => {
  expect(
    formatTerminalPath("/Users/alice/Downloads/development/my-project"),
  ).toBe("~/…/my-project")
  expect(formatTerminalPath("/home/alice/src")).toBe("~/src")
  expect(formatTerminalPath("/opt/tools")).toBe("/opt/tools")
})

function renderStream() {
  let resize!: () => void
  vi.stubGlobal(
    "ResizeObserver",
    class {
      constructor(callback: () => void) {
        resize = callback
      }
      observe() {}
      disconnect() {}
    },
  )
  const stores = createWorkbenchStores()
  stores.message.set(() => [
    {
      id: "msg",
      threadId: "th",
      sequence: 1,
      authorType: "human",
      authorLabel: "human",
      body: "hello",
      hopCount: 0,
      createdAt: "2026-12-26T00:00:06.000Z",
    },
  ])
  const client = new DaemonRpcClient({
    endpoint: { url: "http://localhost", token: "test" },
  })
  render(
    <AppProvider stores={stores} client={client}>
      <div className="overflow-y-auto" data-testid="host">
        <TurnStream threadId="th" />
      </div>
    </AppProvider>,
  )
  const host = screen.getByTestId("host")
  let top = 1000
  let height = 1500
  let width = 800
  Object.defineProperties(host, {
    clientWidth: { get: () => width },
    clientHeight: { value: 500 },
    scrollHeight: { get: () => height },
    scrollTop: {
      get: () => top,
      set: (value: number) => {
        top = Math.min(value, height - 500)
      },
    },
  })
  act(() => resize())
  return {
    host,
    resize: () => act(() => resize()),
    reflow: () => {
      width = 600
      height = 1900
    },
  }
}

it.each([true, false])(
  "stays pinned during reflow (scroll first %s)",
  (scrollFirst) => {
    const { host, resize, reflow } = renderStream()
    reflow()
    host.scrollTop = 900
    if (scrollFirst) fireEvent.scroll(host)
    resize()
    fireEvent.scroll(host)
    expect(host.scrollTop).toBe(1400)
    expect(screen.queryByTestId("jump-to-bottom")).toBeNull()
  },
)

it("preserves the first visible message offset during reflow", () => {
  const { host, resize, reflow } = renderStream()
  const message = host.querySelector('[data-entry-key="msg"]') as HTMLElement
  let position = 150
  message.getBoundingClientRect = () =>
    new DOMRect(0, position - host.scrollTop, 300, 120)
  host.scrollTop = 200
  fireEvent.scroll(host)
  expect(screen.getByTestId("jump-to-bottom")).toBeTruthy()
  reflow()
  position += 100
  resize()
  expect(host.scrollTop).toBe(300)
  expect(message.getBoundingClientRect().top).toBe(-50)
})
