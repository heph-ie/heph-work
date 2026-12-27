import { describe, expect, it, vi } from "vitest"
import { createClientKernel } from "./client-kernel.js"
import { createWorkbenchStores } from "./stores.js"

describe("@core/workbench-ui client Cordis kernel", () => {
  it("registers and cleanly disposes UI slots when the plugin fork disposes", async () => {
    const { ctx, start } = createClientKernel()
    const fork = ctx.plugin((sub) => {
      sub.ui.register("topbarPill", {
        id: "sample-toggle",
        label: "Map",
        onToggle: () => {},
      })
      sub.ui.register("mainView", {
        id: "sample-map",
        title: "Map",
        mount: () => {},
      })
      sub.ui.register("sidebarItem", {
        id: "sample-nav",
        title: "Sample",
        mount: () => {},
      })
      sub.ui.register("inspectorTab", {
        id: "sample-diff",
        title: "Diff",
        mount: () => {},
      })
    })
    await start()

    expect(ctx.ui.get("topbarPill").map((t) => t.id)).toEqual(["sample-toggle"])
    expect(ctx.ui.get("mainView").map((v) => v.id)).toEqual(["sample-map"])
    expect(ctx.ui.get("sidebarItem").map((s) => s.id)).toEqual(["sample-nav"])
    expect(ctx.ui.get("inspectorTab").map((t) => t.id)).toEqual(["sample-diff"])

    await fork.dispose()
    expect(ctx.ui.get("topbarPill")).toEqual([])
    expect(ctx.ui.get("mainView")).toEqual([])
    expect(ctx.ui.get("sidebarItem")).toEqual([])
    expect(ctx.ui.get("inspectorTab")).toEqual([])
  })

  it("throws on duplicate slot ids within a kind but allows reuse across kinds", () => {
    const { ctx } = createClientKernel()
    expect(() =>
      ctx.ui.register("mainView", {
        id: "view",
        title: "One",
        mount: () => {},
      }),
    ).not.toThrow()
    expect(() =>
      ctx.ui.register("mainView", {
        id: "view",
        title: "Two",
        mount: () => {},
      }),
    ).toThrow(/duplicate/)
    expect(() =>
      ctx.ui.register("inspectorTab", {
        id: "view",
        title: "Tab",
        mount: () => {},
      }),
    ).not.toThrow()
  })

  it("orders slots by their optional order field and freezes snapshots", async () => {
    const { ctx, start } = createClientKernel()
    const fork = ctx.plugin((sub) => {
      sub.ui.register("sidebarItem", {
        id: "second",
        title: "Second",
        order: 2,
        mount: () => {},
      })
      sub.ui.register("sidebarItem", {
        id: "first",
        title: "First",
        order: 1,
        mount: () => {},
      })
    })
    await start()
    const snapshot = ctx.ui.get("sidebarItem")
    expect(snapshot.map((s) => s.id)).toEqual(["first", "second"])
    expect(Object.isFrozen(snapshot)).toBe(true)
    expect(ctx.ui.get("sidebarItem")).toBe(snapshot)
    await fork.dispose()
  })

  it("only unregisters slots owned by the disposed fork", async () => {
    const { ctx, start } = createClientKernel()
    const forkA = ctx.plugin((sub) => {
      sub.ui.register("mainView", {
        id: "a-view",
        title: "A",
        mount: () => {},
      })
    })
    const forkB = ctx.plugin((sub) => {
      sub.ui.register("mainView", {
        id: "b-view",
        title: "B",
        mount: () => {},
      })
    })
    await start()
    await forkA.dispose()
    expect(ctx.ui.get("mainView").map((v) => v.id)).toEqual(["b-view"])
    await forkB.dispose()
    expect(ctx.ui.get("mainView")).toEqual([])
  })

  it("notifies useSyncExternalStore subscribers with stable snapshots", async () => {
    const { ctx, start } = createClientKernel()
    await start()
    const listener = vi.fn()
    const unsubscribe = ctx.ui.subscribe(listener)
    const before = ctx.ui.get("mainView")
    const fork = ctx.plugin((sub) => {
      sub.ui.register("mainView", {
        id: "v",
        title: "V",
        mount: () => {},
      })
    })
    await fork
    expect(listener).toHaveBeenCalled()
    const after = ctx.ui.get("mainView")
    expect(after).not.toBe(before)
    expect(ctx.ui.get("mainView")).toBe(after)
    unsubscribe()
    await fork.dispose()
    expect(ctx.ui.get("mainView")).toEqual([])
  })
})

it("publishes stable frozen workbench snapshots to client plugins", async () => {
  const stores = createWorkbenchStores()
  const { ctx, nav, start, dispose } = createClientKernel(stores)
  const changed = vi.fn()
  ctx.plugin((plugin) => {
    plugin.effect(() => plugin.workbench.subscribe(changed))
  })
  await start()
  const { getSnapshot } = ctx.workbench
  const initial = getSnapshot()
  expect(getSnapshot()).toBe(initial)
  const members = ["agent"]
  stores.channel.set(() => [
    {
      id: "room",
      name: "room",
      workspaceId: "ws",
      kind: "channel",
      leadAgentId: "agent",
      memberAgentIds: members,
      maxAutoHops: 5,
    },
  ])
  nav.openThread({ channelId: "room", threadId: "thread" })
  stores.themeStore.set(() => "dark")
  stores.colorThemeStore.set(() => "theme:plugin:night")
  stores.localeStore.set(() => "zh-CN")
  const turn = {
    id: "turn",
    threadId: "thread",
    memberSessionId: "session",
    agentProfileId: "agent",
    triggerSequence: 1,
    handedOff: false,
    createdAt: "now",
  }
  stores.turn.set(() => [
    { ...turn, status: "waiting_gate" },
    { ...turn, id: "done", status: "completed" },
  ])
  const next = getSnapshot()
  expect(changed).toHaveBeenCalledTimes(6)
  expect(next).toMatchObject({
    activeChannelId: "room",
    activeWorkspaceId: "ws",
    activeThreadId: "thread",
    appearance: "dark",
    colorThemeId: "theme:plugin:night",
    locale: "zh-CN",
    activeTurns: [{ id: "turn" }],
  })
  expect(initial.channels).toHaveLength(0)
  expect(Object.isFrozen(next)).toBe(true)
  expect(Object.isFrozen(next.channels)).toBe(true)
  expect(Object.isFrozen(next.channels[0]?.memberAgentIds)).toBe(true)
  expect(Object.isFrozen(members)).toBe(false)
  await dispose()
  nav.openNeedsYou()
  expect(changed).toHaveBeenCalledTimes(6)
})
