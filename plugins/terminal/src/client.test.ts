// @vitest-environment jsdom
import type {
  HephClientContext,
  ReadonlyWorkbenchSnapshot,
  UiSlotRegistry,
} from "@heph/plugin-sdk/client"
import { act, fireEvent, render, screen, waitFor } from "@testing-library/react"
import * as react from "react"
import { createElement } from "react"
import * as reactDOMClient from "react-dom/client"
import { expect, it, vi } from "vitest"
import { formatTerminalPath, terminalTarget } from "./BottomTerminalDrawer.js"
import plugin from "./client.js"
import { TerminalDrawer } from "./TerminalDrawer.js"

vi.mock("@xterm/xterm", () => ({
  Terminal: class {
    constructor(public options: { disableStdin: boolean }) {
      terminals.push(options)
    }
    cols = 80
    rows = 24
    loadAddon() {}
    open() {}
    focus() {}
    dispose() {}
    onData(handler: (data: string) => void) {
      input = handler
      return { dispose() {} }
    }
    onResize() {
      return { dispose() {} }
    }
  },
}))
vi.mock("@xterm/addon-fit", () => ({
  FitAddon: class {
    fit() {}
  },
}))

it("retains tabs through Settings and closes each PTY on removal or unmount", async () => {
  const slots = new Map<string, unknown>()
  const bindings: UiSlotRegistry["keybinding"][] = []
  const listeners = new Set<() => void>()
  const subscribe = (fn: () => void) => {
    listeners.add(fn)
    return () => listeners.delete(fn)
  }
  const notify = () => {
    for (const fn of listeners) fn()
  }
  let open = false
  const setOpen = (next: boolean) => {
    open = next
    notify()
  }
  const thread = { id: "older", channelId: "room", repoPath: "/repo" }
  let snapshot = {
    activeThread: thread,
    activeThreadId: thread.id,
    activeChannelId: "room",
    activeWorkspaceId: "ws",
    activeWorktreePath: "/checkout",
    locale: "en",
    channels: [],
    workspaces: [],
    preferences: { monoFontSize: 13, terminalShell: "/bin/sh" },
    activeTerminalTheme: {},
  } as unknown as ReadonlyWorkbenchSnapshot
  let count = 0
  const call = vi.fn(async (method: string) =>
    method === "pty.open" ? { ptyId: String(++count) } : undefined,
  )
  const socket = vi.fn(() => ({ close: vi.fn() }))
  plugin({
    runtime: { react, reactDOMClient },
    ui: {
      register(kind: string, spec: UiSlotRegistry["keybinding"]) {
        slots.set(kind, spec)
        if (kind === "keybinding") bindings.push(spec)
      },
    },
    workbench: { getSnapshot: () => snapshot, subscribe },
    bottomPanel: {
      subscribe,
      isOpen: () => open,
      toggle: () => setOpen(!open),
      close: () => setOpen(false),
      open: () => setOpen(true),
    },
    rpc: { call },
    ws: { open: socket },
  } as unknown as HephClientContext)
  const edge = slots.get("rightEdgeAction") as UiSlotRegistry["rightEdgeAction"]
  const panel = slots.get("bottomPanel") as UiSlotRegistry["bottomPanel"]
  expect(edge.testId).toBe("inspector-terminal-button")
  expect(edge.isVisible?.(snapshot)).toBe(true)
  expect(panel).toMatchObject({
    id: "heph.terminal",
    keepAlive: true,
    visibleWhen: "thread",
    defaultHeight: 240,
    minHeight: 160,
    maxHeight: 520,
  })
  expect(bindings.map((b) => b.chord)).toEqual(["Control+`", "Mod+j"])
  expect(slots.get("command")).toMatchObject({ id: "panel:terminal" })
  expect(slots.get("slashCommand")).toMatchObject({ name: "terminal" })
  edge.onClick()
  expect(edge.getActive?.()).toBe(true)
  const container = document.body.appendChild(document.createElement("div"))
  let cleanup: ReturnType<typeof panel.mount>
  await act(async () => {
    cleanup = panel.mount(container)
  })
  try {
    await waitFor(() =>
      expect(socket).toHaveBeenCalledWith("/api/pty", { ptyId: "1" }),
    )
    expect(call).toHaveBeenCalledWith(
      "pty.open",
      expect.objectContaining({
        threadId: "older",
        workspaceId: "ws",
        cwd: "/checkout",
        shell: "/bin/sh",
      }),
    )
    const drawer = screen.getByTestId("bottom-terminal-drawer")
    const first = screen.getByTestId("terminal-drawer")
    fireEvent.click(screen.getByTestId("bottom-terminal-add-tab"))
    await waitFor(() => expect(socket).toHaveBeenCalledTimes(2))
    const before = snapshot
    act(() => {
      snapshot = {
        ...before,
        activeChannelId: null,
        activeThread: null,
        activeThreadId: null,
      }
      notify()
    })
    expect(edge.isVisible?.(snapshot)).toBe(false)
    act(() => {
      snapshot = { ...before, locale: "zh-CN" }
      notify()
    })
    expect(
      screen.getByTestId("bottom-terminal-add-tab").getAttribute("aria-label"),
    ).toBe("新建终端标签页")
    fireEvent.click(screen.getByTestId("bottom-terminal-close"))
    expect(drawer.dataset.open).toBe("false")
    act(() => {
      bindings[0].run()
    })
    expect(screen.getAllByTestId("terminal-drawer")[0]).toBe(first)
    expect(count).toBe(2)
    fireEvent.click(screen.getAllByTestId(/^terminal-tab-close-/)[0])
    expect(call).toHaveBeenCalledWith("pty.close", { ptyId: "1" })
  } finally {
    await act(async () => {
      cleanup?.()
    })
    container.remove()
  }
  expect(call).toHaveBeenCalledWith("pty.close", { ptyId: "2" })
  expect(listeners.size).toBe(0)
})
it("shortens terminal paths while keeping the project", () => {
  expect(
    formatTerminalPath("/Users/alice/Downloads/development/my-project"),
  ).toBe("~/…/my-project")
  expect(formatTerminalPath("/home/alice/src")).toBe("~/src")
  expect(formatTerminalPath("/opt/tools")).toBe("/opt/tools")
})

it("uses the selected DM agent and workspace when a checkout is unavailable", () => {
  const snapshot = {
    locale: "en",
    activeThread: { id: "older", channelId: "dm" },
    channels: [
      {
        id: "dm",
        kind: "dm",
        workspaceId: "ws",
        leadAgentId: "lead",
        name: "Chat",
      },
    ],
    agents: [{ id: "lead", name: "Reviewer" }],
    workspaces: [{ id: "ws", rootPath: "/project" }],
  } as unknown as ReadonlyWorkbenchSnapshot
  expect(terminalTarget(snapshot)).toEqual({
    title: "Reviewer",
    workspaceId: "ws",
    threadId: "older",
    cwd: "/project",
  })
  expect(terminalTarget({ ...snapshot, workspaces: [] })).toBeNull()
})

let input: (data: string) => void
const terminals: { disableStdin: boolean }[] = []
it.each(["opening", "ready"])(
  "does not send a revoked %s terminal's close to a replacement daemon",
  async (phase) => {
    const controller = new AbortController()
    const opened = Promise.withResolvers<{ ptyId: string }>()
    const call = vi
      .fn()
      .mockReturnValueOnce(opened.promise)
      .mockResolvedValue({})
    const close = vi.fn()
    const open = vi.fn(() => ({ close }))
    const view = render(
      createElement(TerminalDrawer, {
        ctx: {
          rpc: { signal: controller.signal, call },
          ws: { open },
        } as unknown as HephClientContext,
        snapshot: {
          locale: "en",
          preferences: { monoFontSize: 13 },
          activeTerminalTheme: {},
        } as unknown as ReadonlyWorkbenchSnapshot,
        active: true,
        visible: true,
        threadId: "old",
        cwd: "/repo",
      }),
    )
    await waitFor(() => expect(call).toHaveBeenCalledOnce())
    if (phase === "ready") {
      opened.resolve({ ptyId: "old-shell" })
      await waitFor(() => expect(open).toHaveBeenCalledOnce())
    }
    controller.abort()
    view.unmount()
    opened.resolve({ ptyId: "old-shell" })
    await opened.promise
    expect(call.mock.calls.map(([method]) => method)).toEqual(["pty.open"])
    if (phase === "ready") expect(close).toHaveBeenCalledOnce()
    else expect(open).not.toHaveBeenCalled()
  },
)

it("disables stdin on disconnect and reattaches a live shell, restarting after exit", async () => {
  const call = vi
    .fn()
    .mockResolvedValueOnce({ ptyId: "one" })
    .mockResolvedValueOnce({ ptyId: "two" })
    .mockResolvedValue(undefined)
  const sockets: WebSocket[] = []
  const open = vi.fn(() => {
    const ws = {
      close: vi.fn(),
      readyState: 1,
      send: vi.fn(),
    } as unknown as WebSocket
    sockets.push(ws)
    return ws
  })
  const view = render(
    createElement(TerminalDrawer, {
      ctx: { rpc: { call }, ws: { open } } as unknown as HephClientContext,
      snapshot: {
        locale: "en",
        preferences: { monoFontSize: 13 },
        activeTerminalTheme: {},
      } as unknown as ReadonlyWorkbenchSnapshot,
      active: true,
      visible: true,
      threadId: "t",
      cwd: "/",
    }),
  )
  try {
    await waitFor(() => expect(open).toHaveBeenCalledTimes(1))
    expect(terminals.at(-1)?.disableStdin).toBe(true)
    act(() => {
      sockets[0].onopen?.(new Event("open"))
    })
    expect(terminals.at(-1)?.disableStdin).toBe(false)
    const pane = screen.getByTestId("terminal-drawer")
    expect(pane.dataset.phase).toBe("connected")
    const data = '{"type":"resize","cols":80,"rows":24}'
    expect(sockets[0].send).toHaveBeenCalledWith(data)
    input(data)
    expect(sockets[0].send).toHaveBeenLastCalledWith(
      JSON.stringify({ type: "stdin", data }),
    )
    vi.useFakeTimers()
    act(() => {
      sockets[0].onclose?.(new CloseEvent("close"))
    })
    expect(terminals.at(-1)?.disableStdin).toBe(true)
    expect(pane.dataset.phase).toBe("reconnecting")
    await act(async () => {
      await vi.advanceTimersByTimeAsync(1000)
    })
    vi.useRealTimers()
    await waitFor(() => expect(open).toHaveBeenCalledTimes(2))
    expect(open).toHaveBeenLastCalledWith("/api/pty", { ptyId: "one" })
    expect(call).not.toHaveBeenCalledWith("pty.close", expect.anything())
    act(() => {
      sockets[1].onclose?.(new CloseEvent("close", { code: 4404 }))
    })
    expect(pane.dataset.phase).toBe("exited")
    expect(call).toHaveBeenCalledOnce()
    fireEvent.click(screen.getByRole("button", { name: "New shell" }))
    await waitFor(() =>
      expect(open).toHaveBeenLastCalledWith("/api/pty", { ptyId: "two" }),
    )
  } finally {
    vi.useRealTimers()
    view.unmount()
  }
})
