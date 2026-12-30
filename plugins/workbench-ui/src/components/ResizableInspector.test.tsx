/** @vitest-environment jsdom */
import type { ProviderSubagent, TurnEvent } from "@heph/protocol"
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react"
import { Profiler } from "react"
import { afterEach, expect, it, vi } from "vitest"
import { AppProvider, useApp, usePluginInspector } from "../app-context.js"
import { createClientKernel } from "../client-kernel.js"
import { zhCN } from "../i18n/zh-CN.js"
import { DaemonRpcClient } from "../rpc-client.js"
import { createWorkbenchStores } from "../stores.js"
import { ResizableInspector } from "./ResizableInspector.js"

afterEach(() => {
  cleanup()
  vi.unstubAllGlobals()
})

const createdAt = "2026-12-29T12:00:00Z"
const provider: ProviderSubagent = {
  id: "task",
  title: "Search",
  parentThreadId: "parent",
  parentTurnId: "first",
  startedAt: createdAt,
  updatedAt: createdAt,
  status: "running",
}
const event: TurnEvent = {
  id: "call",
  turnId: "first",
  kind: "tool_call",
  sequence: 1,
  createdAt,
  payload: { providerSubagent: provider },
}

it("repaints the provider inspector for late results but skips unrelated tokens", () => {
  const stores = createWorkbenchStores()
  stores.turnEvent.set(() => [event])
  const client = new DaemonRpcClient({
    endpoint: { url: "http://localhost", token: "test" },
  })
  let renders = 0
  render(
    <AppProvider stores={stores} client={client} initialLocale="zh-CN">
      <Profiler
        id="provider"
        onRender={() => {
          renders++
        }}
      >
        <ResizableInspector
          inspector={{
            kind: "subagent",
            origin: "provider",
            provider,
            title: provider.title,
            parentThreadId: provider.parentThreadId,
          }}
          onClose={() => {}}
        />
      </Profiler>
    </AppProvider>,
  )
  const running = "inspector-rail-subagent-running"
  expect(screen.getByTestId(running)).toBeTruthy()
  const initial = renders
  act(() =>
    stores.turnEvent.set((events) => [
      ...events,
      { ...event, id: "token", kind: "text_delta", payload: { text: "ok" } },
    ]),
  )
  expect(renders).toBe(initial)
  act(() =>
    stores.turnEvent.set((events) => [
      ...events,
      {
        ...event,
        id: "result",
        kind: "tool_result",
        turnId: "later",
        sequence: 2,
        payload: {
          providerSubagent: {
            ...provider,
            status: "completed",
            summary: "Found it",
          },
        },
      },
    ]),
  )
  expect(screen.queryByTestId(running)).toBeNull()
  expect(screen.getByText("Found it")).toBeTruthy()
  expect(
    screen.getByRole("tablist", { name: zhCN.openInInspector }),
  ).toBeTruthy()
})

function InspectorHost({
  onWidthChange,
}: {
  onWidthChange: (width: number) => void
}) {
  const { inspector, setInspector } = useApp()
  const pluginInspector = usePluginInspector()
  return (
    <ResizableInspector
      inspector={inspector}
      pluginInspector={pluginInspector}
      onClose={() => setInspector(null)}
      onWidthChange={onWidthChange}
    />
  )
}

it("keeps the same dock and reserved width across Files and Subagent, including narrow windows", () => {
  vi.stubGlobal("innerWidth", 1440)
  const stores = createWorkbenchStores()
  const { nav, ui } = createClientKernel(stores)
  ui.register("inspectorTab", {
    id: "test/files",
    kind: "files",
    title: "Files",
    mount() {},
  })
  nav.setRoute({ kind: "channel", threadId: "parent", channelId: "room" })
  ui.inspector.openTab("files", { threadId: "parent" })
  const tasks: TurnEvent[] = [
    event,
    {
      ...event,
      id: "audit",
      sequence: 2,
      payload: {
        providerSubagent: { ...provider, id: "audit", title: "Audit" },
      },
    },
  ]
  stores.turnEvent.set(() => tasks)
  const width = vi.fn()
  render(
    <AppProvider
      stores={stores}
      ui={ui}
      nav={nav}
      client={
        new DaemonRpcClient({
          endpoint: { url: "http://localhost", token: "test" },
        })
      }
    >
      <InspectorHost onWidthChange={width} />
    </AppProvider>,
  )
  const dock = screen.getByTestId("resizable-inspector")
  const checkDock = (expected: number) => {
    expect(screen.getByTestId("resizable-inspector")).toBe(dock)
    expect(dock.className).toContain("relative h-full")
    expect(dock.className).not.toContain("fixed")
    expect(dock.style.width).toBe(`${expected}px`)
    expect(width).toHaveBeenLastCalledWith(expected)
    expect(screen.queryByTestId("subagent-pin-split")).toBeNull()
    expect(screen.getByTestId("inspector-resize-handle")).toBeTruthy()
  }
  const switchTo = (tab: string) =>
    fireEvent.click(screen.getByTestId(`inspector-rail-${tab}`))
  checkDock(420)
  const overview = screen.getByTestId("inspector-rail-overview")
  expect(overview.previousElementSibling).toBeNull()
  expect(overview.nextElementSibling).toBe(
    screen.getByTestId("inspector-rail-files"),
  )
  switchTo("overview")
  expect(overview.getAttribute("aria-selected")).toBe("true")
  expect(ui.inspector.getState()).toBeNull()
  checkDock(420)
  switchTo("subagent")
  checkDock(420)
  expect(screen.getByTestId("subagent-tab-list")).toBeTruthy()
  expect(screen.queryByTestId("subagent-tab-item")).toBeNull()
  fireEvent.click(screen.getByTestId("inspector-expand-toggle"))
  checkDock(806)
  switchTo("files")
  checkDock(806)
  act(() => stores.turnEvent.set(() => tasks.slice(0, 1)))
  switchTo("subagent")
  expect(screen.getByTestId("subagent-tab-item").textContent).toContain(
    "Search",
  )
  checkDock(806)
  vi.stubGlobal("innerWidth", 390)
  fireEvent(window, new Event("resize"))
  checkDock(420)
  switchTo("files")
  checkDock(420)
  act(() => stores.turnEvent.set(() => tasks))
  switchTo("subagent")
  expect(
    screen.getByTestId("subagent-tab-item").getAttribute("aria-pressed"),
  ).toBe("true")
  checkDock(420)
  expect(width.mock.calls.flat()).toEqual([420, 806, 420])
})
