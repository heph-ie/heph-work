import type { InspectorTabSpec } from "@heph/plugin-sdk/client"
import { expect, it } from "vitest"
import { createClientKernel } from "../client-kernel.js"
import { createWorkbenchStores } from "../stores.js"
import { DEFAULT_PREFERENCES } from "./preferences.js"
import {
  createActionBus,
  matchResourcePattern,
  pluginActions,
  resolveInspectorTab,
  targetMismatch,
} from "./resource-registry.js"

const uri = "heph://file/docs/README.md"
const builtin: InspectorTabSpec = {
  id: "files",
  kind: "preview",
  priority: "builtin",
  title: "Files",
  patterns: ["heph://file/**"],
  mount() {},
}
const markdown: InspectorTabSpec = {
  ...builtin,
  id: "markdown",
  patterns: ["*.md"],
  priority: "extension",
}

it("matches URI globs and case-insensitive path suffixes", () => {
  expect(matchResourcePattern("heph://file/*", uri)).toBeNull()
  expect(matchResourcePattern("heph://file/**", uri)).toBe(14)
  expect(matchResourcePattern("docs/readme.MD", `${uri}?x#test`)).toBe(14)
  expect(matchResourcePattern("me.md", uri)).toBeNull()
  expect(matchResourcePattern("*.md", uri)).toBe(4)
  expect(matchResourcePattern("*.md", "heph://file/testXmd")).toBeNull()
})

it("restores the builtin when the markdown extension is disposed", async () => {
  const kernel = createClientKernel()
  kernel.ui.register("inspectorTab", builtin)
  const fiber = kernel.ctx.plugin((ctx) => {
    ctx.ui.register("inspectorTab", markdown)
  })
  await kernel.start()
  expect(kernel.inspector.openResource(uri)).toBe(true)
  expect(kernel.inspector.getState()?.tabId).toBe("markdown")
  await fiber.dispose()
  expect(kernel.inspector.getState()?.tabId).toBe("files")
  expect(kernel.inspector.openResource(uri)).toBe(true)
  expect(kernel.inspector.getState()?.tabId).toBe("files")
  await kernel.dispose()
})

it("restores a builtin by requested kind without a resource URI", async () => {
  const kernel = createClientKernel()
  kernel.ui.register("inspectorTab", {
    ...builtin,
    id: "changes",
    kind: "diff",
  })
  const fiber = kernel.ctx.plugin((ctx) => {
    ctx.ui.register("inspectorTab", {
      ...markdown,
      id: "compare",
      kind: "diff",
    })
  })
  await kernel.start()
  const params = { path: "README.md" }
  kernel.inspector.openTab("diff", params)
  expect(kernel.inspector.getState()?.tabId).toBe("compare")
  await fiber.dispose()
  expect(kernel.inspector.getState()).toMatchObject({
    tabId: "changes",
    params,
  })
  await kernel.dispose()
})

it("prefers the longest matching pattern within a priority tier", () => {
  const docs = { ...markdown, id: "docs", patterns: ["heph://file/docs/*.md"] }
  expect(resolveInspectorTab([markdown, docs], uri)).toBe(docs)
  const literal = { ...markdown, id: "literal", patterns: ["README.md"] }
  expect(resolveInspectorTab([literal, docs], uri)).toBe(docs)
})

it("applies vetoes and honors preferred kind and id independently of glob matching", () => {
  const veto = { ...markdown, canOpen: () => false }
  expect(resolveInspectorTab([builtin, veto], uri)).toBe(builtin)
  expect(resolveInspectorTab([builtin, veto], "other", "preview")).toBe(builtin)
  expect(resolveInspectorTab([builtin, markdown], "other", "preview")).toBe(
    markdown,
  )
  expect(resolveInspectorTab([builtin, markdown], uri, "files")).toBe(builtin)
  expect(
    resolveInspectorTab([builtin, markdown], uri, "missing"),
  ).toBeUndefined()
})

it("breaks ties by best specificity then registration order", () => {
  const exact = { ...markdown, id: "exact", patterns: ["*", "readme.md"] }
  expect(
    resolveInspectorTab([markdown, exact, { ...exact, id: "later" }], uri),
  ).toBe(exact)
})

it("restores earlier actions and tolerates repeated disposal", async () => {
  const bus = createActionBus()
  const first = bus.register("demo", () => 1)
  const last = bus.register("demo", async (x) => x)
  expect(await bus.invoke("demo", 2)).toBe(2)
  last()
  last()
  expect(await bus.invoke("demo")).toBe(1)
  first()
  expect(await bus.invoke("demo")).toBeUndefined()
})

it("projects frozen copies of thread, worktree, daemon and presentation state", async () => {
  const stores = createWorkbenchStores()
  const kernel = createClientKernel(stores)
  const { getSnapshot } = kernel.workbench
  const initial = getSnapshot()
  const workspaceId = "workspace"
  const createdAt = new Date().toISOString()
  const repoPath = "/repo"
  const thread = {
    id: "thread",
    workspaceId,
    channelId: "channel",
    worktreeId: "wt",
    repoPath,
    createdAt,
  }
  stores.thread.set(() => [thread])
  stores.worktree.set(() => [
    {
      id: "wt",
      workspaceId,
      repoPath,
      path: "/checkout",
      createdAt,
      branch: "main",
      status: "active",
    },
  ])
  kernel.nav.setRoute({
    kind: "channel",
    channelId: "channel",
    threadId: "thread",
  })
  stores.daemon.set(() => ({
    state: "online",
    endpoint: { url: "http://localhost" },
    missedEvents: false,
  }))
  kernel.ui.updatePresentation(
    { ...DEFAULT_PREFERENCES, terminalShell: "zsh" },
    { foreground: "#123456" },
  )
  const snapshot = getSnapshot()
  expect(snapshot).not.toBe(initial)
  expect(getSnapshot()).toBe(snapshot)
  expect(snapshot).toMatchObject({
    activeThread: { id: "thread", repoPath, worktreeId: "wt" },
    activeWorktreePath: "/checkout",
    daemon: { state: "online", url: "http://localhost" },
    preferences: { terminalShell: "zsh" },
    activeTerminalTheme: {
      foreground: "#123456",
      background: expect.any(String),
    },
  })
  expect(Object.isFrozen(snapshot.agents)).toBe(true)
  expect(Object.isFrozen(snapshot.activeThread)).toBe(true)
  expect(Object.isFrozen(thread)).toBe(false)
  await kernel.dispose()
})

it.each(["composer.attachContext", "workbench.hydrate"])(
  "protects %s across core cleanup",
  async (name) => {
    const core = createActionBus()
    const plugin = pluginActions(core)
    const dispose = core.register(name, () => 1)
    expect(() => plugin.register(name, () => 2)).toThrow(/Reserved/)
    expect(await plugin.invoke(name)).toBe(1)
    dispose()
    expect(() => plugin.register(name, () => 2)).toThrow(/Reserved/)
    expect(await plugin.invoke(name)).toBeUndefined()
  },
)

it("distinguishes unavailable, void, rejected and failed actions", async () => {
  const core = createActionBus()
  const bus = pluginActions(core)
  expect(bus.hasAction("noop")).toBe(false)
  expect(await bus.invokeActionResult("noop")).toEqual({
    status: "unsupported",
  })
  const off = bus.register("noop", () => {})
  expect(bus.hasAction("noop")).toBe(true)
  expect(await bus.invokeActionResult("noop")).toEqual({
    status: "ok",
    value: undefined,
  })
  off()
  expect(bus.hasAction("noop")).toBe(false)
  core.register("composer.attachContext", () => targetMismatch())
  expect(
    await bus.invokeActionResult("composer.attachContext", {
      target: { workspaceId: "w", threadId: "t" },
    }),
  ).toEqual({ status: "rejected", code: "target_mismatch" })
  expect(await bus.invoke("composer.attachContext")).toEqual({
    attached: false,
  })
  core.register("fail", () => {
    throw new Error("oops")
  })
  expect(await bus.invokeActionResult("fail")).toMatchObject({
    status: "failed",
  })
})
