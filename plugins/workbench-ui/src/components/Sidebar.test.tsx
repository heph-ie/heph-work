/** @vitest-environment jsdom */
import { createToastController, Toaster } from "@heph/ui"
import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from "@testing-library/react"
import { afterEach, expect, it, vi } from "vitest"
import { AppProvider, useApp } from "../app-context.js"
import { createClientKernel } from "../client-kernel.js"
import { DaemonRpcClient } from "../rpc-client.js"
import { createWorkbenchStores } from "../stores.js"
import { InlineConversationTitle } from "./InlineConversationTitle.js"
import { displayRunTitle } from "./ProjectBotRuns.js"
import { Sidebar } from "./Sidebar.js"

afterEach(cleanup)
it("groups plugin actions and passes the selected project root to each menu", async () => {
  const client = new DaemonRpcClient({
    endpoint: { url: "https://daemon.test", token: "test" },
  })
  const call = vi.spyOn(client, "call")
  const stores = createWorkbenchStores()
  const { ui } = createClientKernel(stores)
  const select = vi.fn()
  ui.register("projectMenuItem", {
    id: "test/open-in",
    getItems: ({ workspaceId, rootPath }) => [
      {
        id: "open",
        label: "Open project",
        onSelect: () => select(workspaceId, rootPath),
      },
      {
        id: "disabled",
        label: "Unavailable",
        disabled: true,
        onSelect: select,
      },
    ],
  })
  stores.workspace.set(() =>
    ["one", "two"].map((id) => ({
      id,
      name: id,
      kind: "project",
      rootPath: `/tmp/${id}`,
      createdAt: "2026-12-24T00:00:00.000Z",
    })),
  )
  render(
    <AppProvider ui={ui} client={client} stores={stores} initialLocale="en">
      <Sidebar />
    </AppProvider>,
  )
  for (const workspaceId of ["two", "one"]) {
    fireEvent.click(screen.getByTestId(`project-more-${workspaceId}`))
    const action = await screen.findByRole("menuitem", {
      name: "Open project",
    })
    expect(action.previousElementSibling?.tagName).toBe("HR")
    const disabled = screen.getByRole("menuitem", { name: "Unavailable" })
    expect(disabled.previousElementSibling).toBeNull()
    expect(disabled.hasAttribute("disabled")).toBe(true)
    fireEvent.click(action)
    await waitFor(() =>
      expect(select).toHaveBeenCalledWith(workspaceId, `/tmp/${workspaceId}`),
    )
  }
  expect(select).toHaveBeenCalledTimes(2)
  expect(call.mock.calls.map(([method]) => method)).not.toContain(
    "workspace.listExternalApps",
  )
})

const createdAt = "2026-01-01T00:00:00Z"
const workspaceId = "w"
function setup() {
  const stores = createWorkbenchStores()
  stores.workspace.set(() => [
    {
      kind: "project",
      id: "w",
      name: "Project",
      rootPath: "/project",
      createdAt,
    },
  ])
  stores.channel.set(() =>
    ["b", "pin", "a", "auto", "main"].map((id) => ({
      workspaceId,
      id,
      kind: "channel",
      name: id,
      memberAgentIds: ["lead"],
      leadAgentId: "lead",
      maxAutoHops: 5,
      pinnedAt: id === "pin" ? createdAt : undefined,
      origin: id === "auto" ? { kind: "automation" } : undefined,
    })),
  )
  stores.thread.set(() =>
    stores.channel.getSnapshot().map(({ id }) => ({
      workspaceId,
      id: `t${id}`,
      channelId: id,
      createdAt,
    })),
  )
  const call = vi.fn(
    async (
      method: string,
      p: {
        channelId?: string
        pinned?: boolean
        archived?: boolean
        name?: string
      },
    ) => {
      if (method === "acp.probePresets") return []
      if (method === "workspace.update")
        return { ...stores.workspace.getSnapshot()[0], name: p.name }
      const row = stores.channel.getSnapshot().find((c) => c.id === p.channelId)
      if (method === "channel.rename") return { ...row, name: p.name }
      if (method === "channel.setPinned")
        return { ...row, pinnedAt: p.pinned ? createdAt : undefined }
      if (method === "channel.setArchived")
        return { ...row, archivedAt: p.archived ? createdAt : undefined }
      if (method === "worktree.inspect") return { additions: 9, deletions: 3 }
      throw Error(method)
    },
  )
  const toast = createToastController()
  render(
    <AppProvider
      client={{ call } as unknown as DaemonRpcClient}
      stores={stores}
      toast={toast}
    >
      <Sidebar />
      <Toaster controller={toast} />
    </AppProvider>,
  )
  return { stores, call }
}
function choose(trigger: string, name: string) {
  fireEvent.click(screen.getByTestId(trigger))
  fireEvent.click(screen.getByRole("menuitem", { name }))
}
function rows() {
  return screen.getAllByTestId(/^nav-channel-/).map((row) => row.title)
}
it("anchors Quick Add to the chosen channel after a reorder with its menu open", async ({
  onTestFinished,
}) => {
  // jsdom's zero-sized viewport would force Floating UI to shift to the edge.
  const viewport = document.documentElement
  const width = vi.spyOn(viewport, "clientWidth", "get").mockReturnValue(1024)
  const height = vi.spyOn(viewport, "clientHeight", "get").mockReturnValue(768)
  onTestFinished(() => {
    width.mockRestore()
    height.mockRestore()
  })
  const { stores } = setup()
  const row = screen.getByTestId("nav-channel-b")
  fireEvent.click(screen.getByTestId("channel-more-b"))
  act(() =>
    stores.channel.set((channels) =>
      channels.map((channel) =>
        channel.id === "b" ? { ...channel, pinnedAt: "2026-01-02" } : channel,
      ),
    ),
  )
  expect(rows()).toEqual(["main", "b", "pin", "a"])
  row.getBoundingClientRect = () => new DOMRect(12, 70, 220, 32)
  fireEvent.click(screen.getByRole("menuitem", { name: "Add agent" }))
  const anchor = screen.getByTestId("quick-add-agent-popover").parentElement
  await waitFor(() => expect(anchor?.style.left).toBe("208px"))
  expect(anchor?.style.top).toBe("102px")
})
it.each([
  ["project-more-w", "Rename project", "workspace.update", { id: "w" }],
  [
    "channel-more-b",
    "Rename conversation",
    "channel.rename",
    { channelId: "b" },
  ],
] as const)(
  "cancels %s with Escape and commits once on blur after IME selection",
  async (trigger, name, method, target) => {
    const { call } = setup()
    function edit() {
      choose(trigger, name)
      const input = screen.getByRole("textbox", { name })
      fireEvent.change(input, { target: { value: "  名称  " } })
      return input
    }
    const cancelled = edit()
    fireEvent.keyDown(cancelled, { key: "Escape" })
    fireEvent.blur(cancelled)
    expect(screen.queryByRole("textbox", { name })).toBeNull()
    const input = edit()
    fireEvent.keyDown(input, { key: "Enter", isComposing: true })
    fireEvent.keyDown(input, { key: "Enter", keyCode: 229 })
    fireEvent.keyDown(input, { key: "Process" })
    expect(call).not.toHaveBeenCalled()
    fireEvent.blur(input)
    expect(call.mock.calls).toEqual([[method, { ...target, name: "名称" }]])
    expect(await screen.findByText("名称")).toBeTruthy()
  },
)
it("does not rename a DM when its display name is left unchanged", () => {
  const { stores, call } = setup()
  act(() =>
    stores.channel.set((channels) =>
      channels.map((channel) =>
        channel.id === "a"
          ? { ...channel, kind: "dm", name: "dm-Test" }
          : channel,
      ),
    ),
  )
  choose("channel-more-a", "Rename conversation")
  const input = screen.getByRole("textbox", { name: "Rename conversation" })
  fireEvent.keyDown(input, { key: "Enter" })
  expect(call).not.toHaveBeenCalled()
})
it("preserves newer titles on blur and only saves a confirmed Chinese thread name", async () => {
  const stores = createWorkbenchStores()
  const thread = { id: "child", workspaceId, channelId: "b", createdAt }
  const call = vi.fn().mockResolvedValue({
    ...thread,
    title: "标题",
  })
  const client = { call } as unknown as DaemonRpcClient
  const header = (title: string) => (
    <AppProvider stores={stores} client={client} initialLocale="zh-CN">
      <InlineConversationTitle title={title} channelId="b" threadId="child" />
    </AppProvider>
  )
  const view = render(header("原名"))
  fireEvent.click(screen.getByRole("button", { name: "重命名子线程" }))
  view.rerender(header("新名"))
  fireEvent.blur(screen.getByRole("textbox"))
  expect(call).not.toHaveBeenCalled()
  function edit() {
    fireEvent.click(screen.getByRole("button", { name: "重命名子线程" }))
    const input = screen.getByRole("textbox")
    fireEvent.change(input, { target: { value: "  标题 " } })
    return input
  }
  const cancelled = edit()
  fireEvent.keyDown(cancelled, { key: "Escape" })
  fireEvent.blur(cancelled)
  const input = edit()
  fireEvent.keyDown(input, { key: "Escape", isComposing: true })
  fireEvent.keyDown(input, { key: "Enter", keyCode: 229 })
  expect(call).not.toHaveBeenCalled()
  fireEvent.blur(input)
  expect(call.mock.calls).toEqual([
    ["thread.rename", { threadId: "child", title: "标题" }],
  ])
  await waitFor(() =>
    expect(stores.thread.getSnapshot()[0]?.title).toBe("标题"),
  )
})
it("orders main, pinned and last human sends with stable ties, excluding automation until pinned", async () => {
  const { stores, call } = setup()
  expect(rows()).toEqual(["main", "pin", "a", "b"])
  act(() =>
    stores.message.set(() => [
      {
        threadId: "tb",
        id: "1",
        sequence: 1,
        authorType: "human",
        authorLabel: "user",
        body: "send",
        hopCount: 0,
        createdAt: "2026-01-02",
      },
      {
        threadId: "ta",
        id: "2",
        sequence: 1,
        authorType: "agent",
        authorLabel: "agent",
        body: "tick",
        hopCount: 0,
        createdAt: "2026-01-03",
      },
    ]),
  )
  expect(rows()).toEqual(["main", "pin", "b", "a"])
  choose("sidebar-filter", "Created")
  expect(rows()).toEqual(["main", "pin", "a", "b"])
  choose("sidebar-filter", "Unread")
  expect(rows()).toEqual(["a"])
  choose("sidebar-filter", "Runs")
  expect(rows()).toEqual(["auto"])
  fireEvent.click(screen.getByTestId("nav-channel-auto"))
  choose("sidebar-filter", "Active")
  fireEvent.click(screen.getByText("Back to runs"))
  expect(rows()).toEqual(["auto"])
  choose("channel-more-auto", "Pin")
  await waitFor(() =>
    expect(call).toHaveBeenCalledWith("channel.setPinned", {
      channelId: "auto",
      pinned: true,
    }),
  )
  choose("sidebar-filter", "Active")
  expect(rows()).toEqual(["main", "auto", "pin", "a", "b"])
  expect(screen.queryByText("Back to runs")).toBeNull()
})
it("surfaces an unselected automation and its waiting thread in Active until approval", () => {
  const { stores } = setup()
  act(() => {
    stores.thread.set((threads) => [
      ...threads,
      {
        id: "child",
        channelId: "auto",
        parentThreadId: "tauto",
        workspaceId,
        createdAt,
      },
    ])
    stores.gate.set(() => [
      {
        id: "edit",
        threadId: "child",
        workspaceId,
        status: "pending",
        kind: "permission",
        title: "Allow edit?",
        payload: {},
        createdAt,
      },
    ])
  })
  expect(rows()).toContain("auto")
  expect(screen.getByTestId("nav-thread-child")).toBeTruthy()
  act(() =>
    stores.gate.set((gates) =>
      gates.map((gate) => ({ ...gate, status: "resolved" })),
    ),
  )
  expect(rows()).not.toContain("auto")
  expect(screen.queryByTestId("nav-thread-child")).toBeNull()
})
it("keeps the accessible status outside the trailing value on hover and focuses the next row after archive", async () => {
  const { stores } = setup()
  act(() =>
    stores.gate.set(() => [
      {
        id: "g",
        threadId: "ta",
        workspaceId,
        status: "pending",
        kind: "permission",
        title: "ok",
        payload: {},
        createdAt,
      },
    ]),
  )
  const row = screen.getByTestId("nav-channel-a")
  fireEvent.mouseOver(row)
  const mark = within(row).getByRole("img", { name: "Needs you" })
  expect(
    mark.closest(
      '[aria-hidden=true],[class*="group-hover:invisible"],[class*="group-hover:opacity-0"]',
    ),
  ).toBeNull()
  fireEvent.click(row)
  choose("channel-more-a", "Archive")
  await waitFor(() =>
    expect(document.activeElement).toBe(screen.getByTestId("nav-channel-b")),
  )
  expect(rows()).toEqual(["main", "pin", "b"])
  choose("sidebar-filter", "Archived")
  expect(rows()).toEqual(["a"])
  choose("channel-more-a", "Unarchive")
  await waitFor(() => expect(screen.queryByTestId("nav-channel-a")).toBeNull())
})
it("limits bulk archive to finished conversations and undoes the successful changes", async () => {
  const { stores, call } = setup()
  act(() => {
    stores.turn.set(() =>
      ["ta", "tb", "tpin"].map((id) => ({
        id,
        threadId: id,
        memberSessionId: "session",
        agentProfileId: "lead",
        status: "completed",
        triggerSequence: 1,
        handedOff: false,
        createdAt,
      })),
    )
    stores.activeHolds.set(() => [
      {
        threadId: "tb",
        handleId: "h",
        agentProfileId: "lead",
        heldSince: createdAt,
        backgroundTaskCount: 1,
      },
    ])
  })
  choose("project-more-w", "Archive finished")
  const dialog = screen.getByRole("dialog")
  expect(dialog.textContent).toContain("Archive finished (1)")
  fireEvent.click(within(dialog).getByRole("button", { name: "Archive" }))
  fireEvent.click(await screen.findByText("Undo"))
  await waitFor(() => expect(rows()).toEqual(["main", "pin", "a", "b"]))
  expect(call.mock.calls.map(([, params]) => params)).toEqual([
    { channelId: "a", archived: true },
    { channelId: "a", archived: false },
  ])
})
it("coalesces visible isolated worktrees and skips the shared checkout", async () => {
  const { stores, call } = setup()
  act(() => {
    stores.worktree.set(() =>
      ["root", "iso"].map((id) => ({
        workspaceId,
        id,
        repoPath: "/project",
        path: id === "root" ? "/project" : "/work",
        branch: "feature",
        status: "active",
        createdAt,
      })),
    )
    stores.thread.set((prev) =>
      prev.map((th) => ({
        ...th,
        worktreeId: ["ta", "tb"].includes(th.id) ? "iso" : "root",
      })),
    )
  })
  await waitFor(() => expect(screen.getAllByText("+9")).toHaveLength(2))
  expect(call.mock.calls).toEqual([["worktree.inspect", { worktreeId: "iso" }]])
})

it("lists active Bots pinned first without exposing Home in Projects", () => {
  const { stores } = setup()
  expect(screen.getByTestId("sidebar-new-bot-button").textContent).toBe(
    "New Bot",
  )
  act(() => {
    stores.workspace.set((ws) => [
      ...ws,
      {
        kind: "bot_home",
        id: "home",
        name: "Beta",
        botAgentId: "Beta",
        rootPath: "/home",
        createdAt,
      },
    ])
    stores.agent.set(() =>
      ["Beta", "Alpha", "Charlie", "Archived", "Codex"].map((name) => ({
        id: name,
        name,
        kind: name === "Codex" ? "engine" : "role",
        providerId: "codex",
        permissionPolicy: "ask",
        createdAt,
        pinnedAt: name === "Beta" ? createdAt : undefined,
        archivedAt: name === "Archived" ? createdAt : undefined,
      })),
    )
  })
  expect(
    screen.getAllByTestId(/^sidebar-bot-row-/).map((row) => row.title),
  ).toEqual(["Beta", "Alpha", "Charlie"])
  expect(screen.queryByTestId("project-toggle-home")).toBeNull()
  expect(screen.getByTestId("project-toggle-w")).toBeTruthy()
})

function Selection() {
  const { route, inspector } = useApp()
  return (
    <output data-testid="selection">
      {JSON.stringify({ route, inspector })}
    </output>
  )
}

function setupBotRuns() {
  const stores = createWorkbenchStores()
  const client = new DaemonRpcClient({
    endpoint: { url: "https://daemon.test", token: "test" },
  })
  stores.workspace.set(() => [
    {
      id: workspaceId,
      kind: "project",
      name: "Project",
      rootPath: "/project",
      createdAt,
    },
    {
      id: "home",
      kind: "bot_home",
      botAgentId: "bot",
      name: "Home",
      rootPath: "/home",
      createdAt,
    },
  ])
  stores.agent.set(() => [
    {
      id: "bot",
      name: "Manager",
      kind: "role",
      providerId: "codex",
      permissionPolicy: "ask",
      createdAt,
    },
    {
      id: "engine",
      name: "Codex",
      kind: "engine",
      providerId: "codex",
      permissionPolicy: "ask",
      createdAt,
    },
  ])
  stores.thread.set(() => [
    { id: "parent", workspaceId: "home", channelId: "room", createdAt },
  ])
  stores.worktree.set(() => [
    {
      id: "iso",
      workspaceId: "home",
      repoPath: "/project",
      path: "/iso",
      branch: "feat",
      status: "active",
      createdAt,
    },
  ])
  const task = {
    id: "live",
    title: "Inspect",
    workspaceId: "home",
    targetWorkspaceId: workspaceId,
    parentThreadId: "parent",
    childThreadId: "child",
    targetAgentProfileId: "engine",
    prompt: "Review",
    isolation: "worktree",
    worktreeId: "iso",
    status: "running",
    permissionPolicy: "ask",
    mode: "async",
    completionWake: "always",
    handoffVersion: 1,
    createdAt,
    updatedAt: createdAt,
  } as const
  stores.delegatedTask.set(() => [
    { ...task, id: "local", workspaceId },
    { ...task, id: "detached", detachedAt: createdAt },
    { ...task, id: "other", targetWorkspaceId: "elsewhere" },
  ])
  render(
    <AppProvider stores={stores} client={client} initialLocale="en">
      <Sidebar />
      <Selection />
    </AppProvider>,
  )
  return { stores, client, task }
}

it("deletes a single run and clears only idle finished runs with one confirmation", async () => {
  const { stores, client, task } = setupBotRuns()
  const call = vi
    .spyOn(client, "call")
    .mockImplementation(async (_, params) => ({
      deletedThreadId: (params as { threadId: string }).threadId,
      deletedChildThreadIds: [],
      retainedWorktreeIds: [],
      worktreeIds: [],
    }))
  const runs = (
    ["cancelled", "completed", "failed", "completed", "cancelled"] as const
  ).map((status, i) => ({
    ...task,
    id: String(i),
    childThreadId: `child${i}`,
    title: `Run ${i}`,
    status,
  }))
  act(() => {
    stores.thread.set((threads) => [
      ...threads,
      ...runs.map((run) => ({
        id: run.childThreadId,
        parentThreadId: "parent",
        workspaceId: "home",
        channelId: "room",
        createdAt,
      })),
    ])
    stores.delegatedTask.set(() => [task, ...runs])
    stores.gate.set(() => [
      {
        id: "edit",
        threadId: "child3",
        workspaceId: "home",
        kind: "permission",
        status: "pending",
        title: "Edit?",
        payload: {},
        createdAt,
      },
    ])
    stores.turn.set(() => [
      {
        id: "follow-up",
        threadId: "child4",
        memberSessionId: "session",
        agentProfileId: "engine",
        triggerSequence: 1,
        handedOff: false,
        status: "running",
        createdAt,
      },
    ])
  })
  fireEvent.click(screen.getByTestId("project-bot-runs-toggle-w"))
  for (const id of ["live", "3", "4"])
    expect(screen.queryByTestId(`project-bot-run-delete-${id}`)).toBeNull()
  const clear = "project-bot-runs-clear-w"
  expect(screen.getByTestId(clear).textContent).toContain("Clear finished (3)")
  fireEvent.click(screen.getByTestId("project-bot-run-delete-0"))
  expect(call).not.toHaveBeenCalled()
  fireEvent.click(
    within(screen.getByRole("dialog")).getByRole("button", {
      name: "Delete thread",
    }),
  )
  await waitFor(() =>
    expect(screen.queryByTestId("project-bot-run-0")).toBeNull(),
  )
  expect(call).toHaveBeenCalledExactlyOnceWith("thread.delete", {
    threadId: "child0",
  })
  fireEvent.click(screen.getByTestId(clear))
  expect(call).toHaveBeenCalledTimes(1)
  fireEvent.click(
    within(screen.getByRole("dialog")).getByRole("button", {
      name: "Clear finished (2)",
    }),
  )
  await waitFor(() => expect(screen.queryByTestId(clear)).toBeNull())
  expect(call).toHaveBeenCalledTimes(3)
  for (const threadId of ["child1", "child2"])
    expect(call).toHaveBeenCalledWith("thread.delete", { threadId })
  expect(stores.delegatedTask.getSnapshot().map((t) => t.id)).toEqual([
    "live",
    "3",
    "4",
  ])
  expect(screen.queryByRole("dialog")).toBeNull()
})

it("shows only attached cross-project runs, prioritizes live runs and opens the parent with the child inspector", () => {
  const { stores, task } = setupBotRuns()
  const header = screen.getByTestId("project-toggle-w")
  expect(screen.queryByText("Bot runs")).toBeNull()
  act(() =>
    stores.delegatedTask.set((prev) => [
      ...prev,
      ...Array.from({ length: 8 }, (_, i) => ({
        ...task,
        id: String(i),
        childThreadId: `child${i}`,
        title: `Run ${i}`,
        status: "completed" as const,
        updatedAt: `2026-02-0${i + 1}`,
      })),
      task,
    ]),
  )
  const toggle = () => screen.getByTestId("project-bot-runs-toggle-w")
  expect(toggle().getAttribute("aria-expanded")).toBe("false")
  expect(screen.queryByTestId("project-bot-runs-list-w")).toBeNull()
  // Expanded project shows the aggregated dot on the collapsed Bot runs toggle, not twice on the project header.
  expect(within(header).queryByTitle("Running")).toBeNull()
  expect(within(toggle()).getByTitle("Running")).toBeTruthy()
  // Collapsing the project moves the aggregated dot up to the project header.
  fireEvent.click(header)
  expect(within(header).getByTitle("Running")).toBeTruthy()
  fireEvent.click(header)
  expect(within(header).queryByTitle("Running")).toBeNull()
  act(() =>
    stores.gate.set(() => [
      {
        id: "edit",
        workspaceId: "home",
        threadId: "child",
        status: "pending",
        kind: "permission",
        title: "Edit?",
        payload: {},
        createdAt,
      },
    ]),
  )
  expect(within(toggle()).queryByTitle("Running")).toBeNull()
  expect(within(toggle()).getByTitle("Needs you").textContent).toBe("1")
  fireEvent.click(toggle())
  // Once Bot runs is expanded, the toggle hides its duplicate badge in favor of individual rows.
  expect(within(toggle()).queryByTitle("Needs you")).toBeNull()
  fireEvent.click(header)
  expect(within(header).getByTitle("Needs you").textContent).toBe("1")
  fireEvent.click(header)
  const list = within(screen.getByTestId("project-bot-runs-list-w"))
  const runs = () => list.getAllByTestId(/^project-bot-run-(?!delete-)/)
  expect(runs().map((r) => r.title)).toEqual([
    "Inspect",
    "Run 7",
    "Run 6",
    "Run 5",
    "Run 4",
    "Run 3",
    "Run 2",
    "Run 1",
  ])
  fireEvent.click(list.getByText("Show all (9)"))
  expect(runs()).toHaveLength(9)
  fireEvent.click(list.getByText("Show less"))
  expect(runs()).toHaveLength(8)
  const live = list.getByTestId("project-bot-run-live")
  expect(within(live).getByText("Manager")).toBeTruthy()
  expect(within(live).getByTestId("agent-avatar").dataset.avatarKind).toBe(
    "engine",
  )
  fireEvent.click(live)
  expect(JSON.parse(screen.getByTestId("selection").textContent ?? "")).toEqual(
    {
      route: { kind: "channel", channelId: "room", threadId: "parent" },
      inspector: {
        kind: "subagent",
        origin: "heph",
        taskId: "live",
        childThreadId: "child",
        parentThreadId: "parent",
        title: "Inspect",
        workspaceId: "home",
        channelId: "room",
        worktreePath: "/iso",
      },
    },
  )
  act(() =>
    stores.delegatedTask.set(() => [{ ...task, detachedAt: createdAt }]),
  )
  expect(screen.queryByText("Bot runs")).toBeNull()
})

it("strips a redundant project name prefix from cross-project Bot run titles", () => {
  expect(
    displayRunTitle("chameleon-dynamics 代码审查", "chameleon-dynamics"),
  ).toBe("代码审查")
  expect(displayRunTitle("Sample Repo: Review README", "Sample repo")).toBe(
    "Review README",
  )
  expect(displayRunTitle("Sample repo — Audit", "Sample repo")).toBe("Audit")
  expect(displayRunTitle("Sample repo", "Sample repo")).toBe("Sample repo")
  expect(displayRunTitle("Sample repository check", "Sample repo")).toBe(
    "Sample repository check",
  )
})
