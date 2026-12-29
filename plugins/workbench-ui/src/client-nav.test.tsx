/** @vitest-environment jsdom */

import { act, cleanup, fireEvent, render, screen } from "@testing-library/react"
import { afterEach, describe, expect, it, vi } from "vitest"
import { AppProvider } from "./app-context.js"
import { createClientKernel } from "./client-kernel.js"
import { mountWorkbench } from "./main.js"
import { initialRoute, LayoutState, NavService } from "./nav.js"
import type { DaemonRpcClient } from "./rpc-client.js"
import { createWorkbenchStores } from "./stores.js"
import { WorkbenchShell } from "./views/WorkbenchShell.js"

afterEach(cleanup)

function mockClient() {
  return {
    url: "http://127.0.0.1:0",
    call: vi.fn(async () => ({})),
    retry: vi.fn(),
  } as unknown as DaemonRpcClient
}

function seedStores() {
  const stores = createWorkbenchStores()
  const now = "2026-12-24T00:00:00.000Z"
  const envelope = (
    id: string,
    seq: number,
    type: string,
    payload: unknown,
  ) => ({ id, seq, type, workspaceId: "ws_1", createdAt: now, payload })
  stores.applyEnvelope(
    envelope("e1", 1, "workspace.created", {
      workspace: {
        id: "ws_1",
        name: "demo",
        rootPath: "/tmp/demo",
        createdAt: now,
      },
    }) as never,
  )
  stores.applyEnvelope(
    envelope("e2", 2, "channel.created", {
      channel: {
        id: "ch_dm",
        workspaceId: "ws_1",
        kind: "dm",
        name: "dm",
        leadAgentId: "ag_1",
        memberAgentIds: ["ag_1"],
        maxAutoHops: 5,
      },
    }) as never,
  )
  stores.applyEnvelope(
    envelope("e3", 3, "thread.created", {
      thread: {
        id: "th_dm",
        channelId: "ch_dm",
        workspaceId: "ws_1",
        createdAt: now,
      },
    }) as never,
  )
  stores.applyEnvelope(
    envelope("e4", 4, "channel.created", {
      channel: {
        id: "ch_room",
        workspaceId: "ws_1",
        kind: "channel",
        name: "core",
        leadAgentId: "ag_1",
        memberAgentIds: ["ag_1"],
        maxAutoHops: 5,
      },
    }) as never,
  )
  stores.applyEnvelope(
    envelope("e5", 5, "thread.created", {
      thread: {
        id: "th_room",
        channelId: "ch_room",
        workspaceId: "ws_1",
        createdAt: now,
      },
    }) as never,
  )
  return stores
}

describe("NavService (generic client navigation)", () => {
  it("resolves dm and channel routes from the channel projection", () => {
    const stores = seedStores()
    const nav = new NavService(stores)
    nav.openThread({ channelId: "ch_dm" })
    expect(nav.route.getSnapshot()).toEqual({
      kind: "channel",
      channelId: "ch_dm",
      threadId: "th_dm",
    })
    nav.openThread({ channelId: "ch_room", threadId: "th_room" })
    expect(nav.route.getSnapshot()).toEqual({
      kind: "channel",
      channelId: "ch_room",
      threadId: "th_room",
    })
    // Unknown channel: no navigation.
    nav.openThread({ channelId: "ch_missing" })
    expect(nav.route.getSnapshot()).toEqual({
      kind: "channel",
      channelId: "ch_room",
      threadId: "th_room",
    })
  })

  it("tracks main view targets and closes back to chat", () => {
    const nav = new NavService(createWorkbenchStores())
    nav.setMainView("sample-map")
    expect(nav.mainView.getSnapshot()).toBe("sample-map")
    nav.closeMainView()
    expect(nav.mainView.getSnapshot()).toBeNull()
    nav.openNeedsYou()
    expect(nav.route.getSnapshot()).toEqual({ kind: "needs-you" })
  })
})

describe("LayoutState (generic sidebar collapse)", () => {
  it("toggles the sidebar collapse flag", () => {
    const layout = new LayoutState()
    expect(layout.sidebarCollapsed.getSnapshot()).toBe(false)
    layout.toggleSidebar()
    expect(layout.sidebarCollapsed.getSnapshot()).toBe(true)
    layout.toggleSidebar()
    expect(layout.sidebarCollapsed.getSnapshot()).toBe(false)
  })
})

describe("client kernel exposes nav/layout services", () => {
  it("provides nav and layout on the cordis context for injected plugins", async () => {
    const kernel = createClientKernel()
    const seen: string[] = []
    const fork = kernel.ctx.plugin((sub) => {
      // Service-property access resolves the provided instances.
      seen.push(typeof sub.nav, typeof sub.shellLayout)
    })
    await fork
    expect(seen).toEqual(["object", "object"])
    expect(kernel.nav.route.getSnapshot()).toBeNull()
    expect(kernel.shellLayout.sidebarCollapsed.getSnapshot()).toBe(false)
  })
})

describe("React wiring (AppProvider + WorkbenchShell)", () => {
  it("renders the route driven by nav.openThread and hides the sidebar on toggle", async () => {
    const stores = seedStores()
    const kernel = createClientKernel()
    const { fireEvent } = await import("@testing-library/react")
    render(
      <AppProvider
        client={mockClient()}
        stores={stores}
        ui={kernel.ui}
        nav={kernel.nav}
        shellLayout={kernel.shellLayout}
      >
        <WorkbenchShell />
      </AppProvider>,
    )
    // Navigate programmatically: the shell re-renders the thread view.
    kernel.nav.openThread({ channelId: "ch_room", threadId: "th_room" })
    const aside = document.querySelector("aside")
    expect(aside?.getAttribute("data-collapsed")).toBe("false")
    fireEvent.click(screen.getByTestId("sidebar-toggle"))
    expect(kernel.shellLayout.sidebarCollapsed.getSnapshot()).toBe(true)
    expect(
      document.querySelector("aside")?.getAttribute("data-collapsed"),
    ).toBe("true")
  })

  it("opens a plugin main view through the shared target store", async () => {
    const stores = seedStores()
    const kernel = createClientKernel()
    const fiber = kernel.ctx.plugin((sub) => {
      sub.ui.register("mainView", {
        id: "sample-map",
        title: "Map",
        mount: () => {},
      })
    })
    await fiber
    render(
      <AppProvider
        client={mockClient()}
        stores={stores}
        ui={kernel.ui}
        nav={kernel.nav}
        shellLayout={kernel.shellLayout}
      >
        <WorkbenchShell />
      </AppProvider>,
    )
    act(() => {
      kernel.nav.setMainView("sample-map")
    })
    expect(screen.getByTestId("slot-main-view-title").textContent).toBe("Map")
  })
})

describe("production root wiring (mountWorkbench)", () => {
  it("ignores obsolete saved sections on a fresh boot", () => {
    const container = document.body.appendChild(document.createElement("div"))
    localStorage.setItem("heph-work.route", "system")
    try {
      act(() => {
        const kernel = mountWorkbench(container)
        expect(kernel.nav.route.getSnapshot()).toBeNull()
      })
    } finally {
      localStorage.removeItem("heph-work.route")
      container.remove()
    }
  })

  it("connects kernel.nav and kernel.shellLayout to the React shell", () => {
    const container = document.createElement("div")
    document.body.appendChild(container)
    let kernel: ReturnType<typeof mountWorkbench>
    act(() => {
      // React 19 roots render on a scheduler tick; act flushes it.
      kernel = mountWorkbench(container)
    })
    try {
      // nav wiring: a plugin-driven route reaches the React shell.
      act(() => {
        kernel.nav.setRoute({ kind: "needs-you" })
      })
      expect(screen.getByTestId("needs-you-inbox")).toBeDefined()
      // shellLayout wiring: the sidebar toggle collapses and expands.
      const aside = () => document.querySelector("aside")
      expect(aside()?.getAttribute("data-collapsed")).toBe("false")
      fireEvent.click(screen.getByTestId("sidebar-toggle"))
      expect(aside()?.getAttribute("data-collapsed")).toBe("true")
      fireEvent.click(screen.getByTestId("sidebar-toggle"))
      expect(aside()?.getAttribute("data-collapsed")).toBe("false")
    } finally {
      cleanup()
      container.remove()
    }
  })
})

it.each([
  ["chat", "settings-preferences"],
  ["notifications", "settings-preferences"],
  ["permissions", "settings-acp-agents"],
  ["roles", "settings-agents"],
  ["mcp", "settings-plugins"],
])("restores %s from query parameters and hash links", (section, kind) => {
  const nav = new NavService(seedStores())
  for (const route of [
    initialRoute(new URL(`https://local/?settings=${section}`)),
    initialRoute(new URL(`https://local/?route=settings-${section}`)),
    initialRoute(new URL(`https://local/#/settings/${section}`)),
  ]) {
    nav.setRoute(route)
    expect(nav.route.getSnapshot()).toEqual(
      section === "mcp" ? { kind, initialTab: "mcp" } : { kind },
    )
  }
})

it("normalizes DM links while preserving explicit thread selection", () => {
  const nav = new NavService(seedStores())
  const expected = { kind: "channel", channelId: "ch_dm", threadId: "specific" }
  nav.setRoute(
    initialRoute(
      new URL("https://local/?kind=dm&channelId=ch_dm&threadId=specific"),
    ),
  )
  expect(nav.route.getSnapshot()).toEqual(expected)
  nav.setRoute(
    initialRoute(
      new URL("https://local/?route=dm&channelId=ch_dm&threadId=specific"),
    ),
  )
  expect(nav.route.getSnapshot()).toEqual(expected)
})
