/** @vitest-environment jsdom */

import type { DelegatedTask, ProviderSubagent, TurnEvent } from "@heph/protocol"
import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
  within,
} from "@testing-library/react"
import { afterEach, expect, it, vi } from "vitest"
import { AppProvider, useApp, usePluginInspector } from "../app-context.js"
import { createClientKernel } from "../client-kernel.js"
import { en } from "../i18n/en.js"
import type { InspectorState } from "../routes.js"
import type { DaemonRpcClient } from "../rpc-client.js"
import { createWorkbenchStores } from "../stores.js"
import { ResizableInspector } from "./ResizableInspector.js"

afterEach(cleanup)

const createdAt = "2026-12-28T01:00:00Z"
const first: DelegatedTask = {
  id: "first",
  workspaceId: "ws",
  parentThreadId: "parent",
  childThreadId: "a",
  title: "Review",
  targetAgentProfileId: "agent",
  prompt: "Review the report",
  status: "running",
  permissionPolicy: "ask",
  isolation: "shared",
  mode: "async",
  completionWake: "always",
  handoffVersion: 1,
  createdAt,
  updatedAt: createdAt,
}
const second = { ...first, id: "second", childThreadId: "b", title: "Write" }
const provider: ProviderSubagent = {
  origin: "provider",
  id: "turn:tool",
  parentThreadId: "parent",
  parentTurnId: "turn",
  toolCallId: "tool",
  title: "Background search",
  description: "Search the repository",
  status: "running",
  startedAt: createdAt,
  updatedAt: createdAt,
}
function event(task: ProviderSubagent, sequence = 1): TurnEvent {
  return {
    id: `event-${sequence}`,
    turnId: task.parentTurnId,
    kind: sequence === 1 ? "tool_call" : "tool_result",
    sequence,
    createdAt,
    payload: { providerSubagent: task, rawInput: "private tool input" },
  }
}

function Inspector() {
  const { inspector } = useApp()
  const pluginInspector = usePluginInspector()
  const initial: InspectorState = {
    kind: "subagent",
    taskId: first.id,
    childThreadId: first.childThreadId,
    parentThreadId: first.parentThreadId,
    title: first.title,
  }
  return (
    <>
      <output data-testid="selected-worktree">
        {inspector && "worktreePath" in inspector && inspector.worktreePath}
      </output>
      <ResizableInspector
        inspector={pluginInspector ? null : (inspector ?? initial)}
        pluginInspector={pluginInspector}
        onClose={() => {}}
      />
    </>
  )
}

function setup() {
  const stores = createWorkbenchStores()
  stores.delegatedTask.set(() => [first, second])
  stores.thread.set(() =>
    [first, second].map((task) => ({
      id: task.childThreadId,
      relationshipToParent: "subagent",
      parentThreadId: task.parentThreadId,
      channelId: "room",
      workspaceId: task.workspaceId,
      createdAt,
    })),
  )
  const { nav, ui } = createClientKernel(stores)
  ui.register("inspectorTab", {
    id: "test/files",
    kind: "files",
    title: "Files",
    mount() {},
  })
  nav.setRoute({ kind: "channel", threadId: "parent", channelId: "room" })
  const call = vi.fn().mockResolvedValue({})
  const uploadAttachment = vi.fn()
  ui.register("inspectorTab", {
    id: "test/diff",
    kind: "diff",
    title: "Diff",
    patterns: ["heph://diff/**"],
    mount() {},
  })
  render(
    <AppProvider
      stores={stores}
      nav={nav}
      ui={ui}
      client={{ call, uploadAttachment } as unknown as DaemonRpcClient}
    >
      <Inspector />
    </AppProvider>,
  )
  return { stores, nav, call, uploadAttachment, ui }
}

const overview = () => screen.getByTestId("subagent-tab-list")
const tabs = () => screen.queryAllByTestId("subagent-tab-item")
const activeTab = () =>
  tabs().find((tab) => tab.getAttribute("aria-pressed") === "true")
const row = (name: RegExp) => {
  const match = screen
    .getAllByTestId("subagent-list-row")
    .find((item) => name.test(item.textContent ?? ""))
  if (!match) throw new Error(`Missing subagent row ${name}`)
  return match
}
function select(name: RegExp) {
  fireEvent.click(overview())
  fireEvent.click(row(name))
}

it("carries the selected sibling's current worktree into the inspector", () => {
  const { stores, ui } = setup()
  act(() => {
    stores.thread.set((threads) =>
      threads.map((thread) => ({ ...thread, worktreeId: `wt-${thread.id}` })),
    )
    stores.worktree.set(() =>
      ["a", "b"].map((id) => ({
        id: `wt-${id}`,
        workspaceId: "ws",
        repoPath: "/repo",
        path: `/repo/${id}`,
        branch: id,
        status: id === "a" ? "removed" : "active",
        createdAt,
      })),
    )
  })
  select(/Write/)
  expect(screen.getByTestId("selected-worktree").textContent).toBe("/repo/b")
  fireEvent.click(screen.getByTestId("subagent-diff"))
  expect(ui.inspector.getState()).toMatchObject({
    tabId: "test/diff",
    params: { threadId: "b", worktreePath: "/repo/b" },
  })
  fireEvent.click(screen.getByTestId("inspector-rail-subagent"))
  expect(activeTab()?.title).toBe(second.title)
  select(/Review/)
  expect(screen.getByTestId("selected-worktree").textContent).toBe("")
})

it("shows the recorded branch and drops an obsolete remembered selection after detach", () => {
  const { stores } = setup()
  act(() => {
    stores.delegatedTask.set(() => [{ ...first, worktreeId: "worktree" }])
    stores.worktree.set(() => [
      {
        id: "worktree",
        workspaceId: "ws",
        repoPath: "/repo",
        path: "/repo/.heph/wt-uuid",
        branch: "review-fixes",
        status: "active",
        createdAt,
      },
    ])
  })
  expect(screen.getByTestId("subagent-drawer").textContent).toContain(
    "review-fixes",
  )
  expect(screen.getByTestId("composer-branch").textContent).toBe("review-fixes")
  expect(document.body.textContent).not.toContain("wt/wt-uuid")
  expect(screen.getByTestId("subagent-diff")).toBeTruthy()
  act(() =>
    stores.worktree.set((trees) =>
      trees.map((tree) => ({ ...tree, status: "removed" })),
    ),
  )
  expect(screen.queryByTestId("subagent-diff")).toBeNull()
  expect(screen.queryByTestId("composer-branch")).toBeNull()
  fireEvent.click(screen.getByTestId("inspector-rail-files"))
  expect(screen.queryByTestId("subagent-drawer")).toBeNull()
  act(() =>
    stores.delegatedTask.set(() => [{ ...first, detachedAt: createdAt }]),
  )
  expect(screen.queryByTestId("inspector-rail-subagent")).toBeNull()
})

it("switches siblings in place, excludes detached tasks and stops only the selected child", async () => {
  const { stores, call } = setup()
  act(() =>
    stores.delegatedTask.set((tasks) => [
      ...tasks,
      {
        ...first,
        title: "Detached",
        id: "detached",
        childThreadId: "detached",
        detachedAt: createdAt,
      },
    ]),
  )
  fireEvent.click(overview())
  expect(screen.getAllByTestId("subagent-list-row")).toHaveLength(2)
  expect(screen.queryByText("Detached")).toBeNull()
  fireEvent.click(row(/Write/))
  expect(activeTab()?.title).toContain("Write")
  expect(screen.getAllByTestId("subagent-drawer")).toHaveLength(1)
  expect(screen.getByTestId("composer-input")).toBeTruthy()
  await act(async () => fireEvent.click(screen.getByTestId("subagent-stop")))
  expect(call).toHaveBeenCalledWith("delegation.cancel", { taskId: "second" })
  expect(call).not.toHaveBeenCalledWith(
    "channels.stopThread",
    expect.anything(),
  )
})

it("cycles through waiting siblings, including nested approvals and collaboration questions", () => {
  const { stores } = setup()
  const next = () => screen.queryByTestId("subagent-next-waiting")
  act(() => {
    stores.delegatedTask.set((tasks) => [
      ...tasks,
      {
        ...second,
        id: "nested",
        parentThreadId: "b",
        childThreadId: "c",
      },
    ])
    stores.gate.set(() => [
      {
        id: "gate",
        workspaceId: "ws",
        threadId: "c",
        status: "pending",
        kind: "permission",
        payload: {},
        title: "Run tests?",
        createdAt,
      },
    ])
    stores.delegatedQuestion.set(() => [
      {
        id: "question",
        workspaceId: "ws",
        taskId: "first",
        parentThreadId: "parent",
        childThreadId: "a",
        status: "pending",
        question: "What format?",
        createdAt,
      },
    ])
  })
  fireEvent.click(screen.getByTestId("subagent-next-waiting"))
  expect(activeTab()?.title).toContain("Write")
  expect(screen.getByTestId("subagent-status").textContent).toContain(
    en.awaitingApproval,
  )
  expect(screen.getByTestId("pending-approval-dock").textContent).toContain(
    "Run tests?",
  )
  fireEvent.click(screen.getByTestId("subagent-next-waiting"))
  expect(activeTab()?.title).toContain("Review")
  expect(tabs()).toHaveLength(2)
  expect(screen.getByTestId("subagent-status").textContent).toContain(
    en.waitingForLead,
  )
  expect(screen.getByTestId("pending-approval-dock").textContent).toContain(
    "What format?",
  )
  act(() =>
    stores.gate.set((gates) =>
      gates.map((gate) => ({ ...gate, status: "resolved" })),
    ),
  )
  expect(next()).toBeNull()
})

it("explains the scope of Stop and prevents detaching during cancellation", async () => {
  const { call } = setup()
  const stop = screen.getByTestId("subagent-stop")
  const detach = screen.getByTestId<HTMLButtonElement>("subagent-detach")
  const result = Promise.withResolvers<void>()
  call.mockReturnValueOnce(result.promise)
  fireEvent.focus(stop)
  expect((await screen.findByRole("tooltip")).textContent).toContain(
    en.cancelTask,
  )
  fireEvent.click(stop)
  expect(detach.disabled).toBe(true)
  await act(async () => result.resolve())
  expect(detach.disabled).toBe(false)
})

it("deletes only the selected settled sibling after its pending gate clears", async () => {
  const { stores, call } = setup()
  expect(screen.queryByTestId("subagent-delete")).toBeNull()
  act(() => {
    stores.delegatedTask.set(() => [first, { ...second, status: "failed" }])
    stores.gate.set(() => [
      {
        id: "approval",
        threadId: second.childThreadId,
        workspaceId: "ws",
        kind: "permission",
        status: "pending",
        title: "Edit?",
        payload: {},
        createdAt,
      },
    ])
  })
  select(/Write/)
  expect(screen.queryByTestId("subagent-delete")).toBeNull()
  act(() => stores.gate.set(() => []))
  call.mockResolvedValue({
    deletedThreadId: "b",
    deletedChildThreadIds: [],
    retainedWorktreeIds: [],
    worktreeIds: [],
  })
  fireEvent.click(screen.getByTestId("subagent-delete"))
  expect(call).not.toHaveBeenCalledWith("thread.delete", expect.anything())
  await act(async () =>
    fireEvent.click(
      within(screen.getByRole("dialog")).getByRole("button", {
        name: en.deleteThread,
      }),
    ),
  )
  expect(call).toHaveBeenCalledWith("thread.delete", { threadId: "b" })
  expect(stores.delegatedTask.getSnapshot()).toEqual([first])
  expect(activeTab()?.title).not.toBe(second.title)
})

it("detaches the selected managed thread and follows the returned channel", async () => {
  const { call, nav, stores } = setup()
  act(() =>
    stores.delegatedTask.set(() => [{ ...first, status: "starting" }, second]),
  )
  expect(screen.queryByTestId("subagent-detach")).toBeNull()
  act(() => stores.delegatedTask.set(() => [first, second]))
  const response = Promise.withResolvers<unknown>()
  const channels = Promise.withResolvers<unknown>()
  call
    .mockReturnValueOnce(response.promise)
    .mockReturnValueOnce(channels.promise)
  fireEvent.click(screen.getByTestId("subagent-detach"))
  expect(screen.getByTestId<HTMLButtonElement>("subagent-stop").disabled).toBe(
    true,
  )
  await act(async () =>
    response.resolve({
      id: "a",
      channelId: "new-room",
      workspaceId: "project",
      createdAt,
    }),
  )
  expect(call).toHaveBeenCalledWith("thread.detachSubagent", { threadId: "a" })
  expect(call).toHaveBeenCalledWith("channel.list", { workspaceId: "project" })
  expect(nav.route.getSnapshot()).toMatchObject({ channelId: "room" })
  const channel = { id: "new-room", workspaceId: "project" }
  await act(async () => channels.resolve([channel]))
  expect(stores.channel.getSnapshot()).toContainEqual(channel)
  expect(stores.thread.getSnapshot().find((t) => t.id === "a")).toEqual({
    id: "a",
    workspaceId: "project",
    channelId: "new-room",
    createdAt,
  })
  expect(nav.route.getSnapshot()).toEqual({
    kind: "channel",
    channelId: "new-room",
    threadId: "a",
  })
})

it.each([
  { id: "turn:tool2", toolCallId: "tool2" },
  { parentTurnId: "another-turn" },
])(
  "distinguishes same-name provider tools with %o and restores the selection after opening another panel",
  (identity) => {
    const { stores } = setup()
    act(() =>
      stores.turnEvent.set(() => [
        event(provider),
        event(
          {
            ...provider,
            ...identity,
            description: "Review docs token=private",
          },
          2,
        ),
      ]),
    )
    fireEvent.click(overview())
    const target = screen.getByText(/Review docs/).closest("li")
    if (!target) throw new Error("Missing provider row")
    expect(target.textContent).not.toContain("private")
    fireEvent.click(within(target).getByTestId("subagent-list-row"))
    fireEvent.click(screen.getByTestId("inspector-rail-files"))
    fireEvent.click(screen.getByTestId("inspector-rail-subagent"))
    expect(screen.getByTestId("subagent-drawer").textContent).toContain(
      "Review docs",
    )
    expect(screen.queryByTestId("composer-input")).toBeNull()
  },
)

it("keeps provider history read-only, masks secrets, and refreshes the selected summary", () => {
  const { stores, call } = setup()
  act(() => stores.turnEvent.set(() => [event(provider)]))
  select(/Background search/)
  const drawer = screen.getByTestId("subagent-drawer")
  expect(drawer.textContent).toContain("Search the repository")
  expect(drawer.textContent).toContain(en.nativeSubagent)
  for (const control of [
    "composer-input",
    "subagent-stop",
    "subagent-delete",
    "subagent-open-main",
    "subagent-detach",
    "pending-approval-dock",
  ]) {
    expect(screen.queryByTestId(control)).toBeNull()
  }
  act(() =>
    stores.turnEvent.set((events) => [
      ...events,
      event(
        {
          ...provider,
          status: "completed",
          summary: "<img src=x> found file\ntoken=hidden",
          updatedAt: "2026-12-28T01:00:01Z",
        },
        2,
      ),
    ]),
  )
  expect(drawer.textContent).toContain("found file")
  expect(drawer.textContent).not.toMatch(/hidden|private tool input/)
  expect(drawer.querySelector("img")).toBeNull()
  expect(call).not.toHaveBeenCalledWith("thread.markRead", expect.anything())
  select(/Review/)
  expect(screen.getByTestId("composer-input")).toBeTruthy()
})

it("keeps managed and native tabs in opening order and closes to an adjacent tab or the list", () => {
  const { stores, nav } = setup()
  const close = (title: string) =>
    fireEvent.click(
      screen.getByRole("button", { name: `${en.close} ${title}` }),
    )
  act(() => stores.turnEvent.set(() => [event(provider)]))
  expect(screen.queryByTestId("subagent-open-main")).toBeNull()
  expect(screen.queryByTestId("inspector-subagent-switcher")).toBeNull()
  expect(overview().getAttribute("aria-pressed")).toBe("false")
  select(/Background search/)
  expect(screen.queryByTestId("composer-input")).toBeNull()
  select(/Write/)
  expect(tabs().map((tab) => tab.title)).toEqual([
    first.title,
    provider.title,
    second.title,
  ])
  fireEvent.click(overview())
  expect(overview().textContent).toBe(en.childRuns)
  expect(activeTab()).toBeUndefined()
  expect(screen.getAllByTestId("subagent-list-row")).toHaveLength(3)
  fireEvent.click(row(/Review/))
  expect(tabs()).toHaveLength(3)
  expect(activeTab()?.title).toBe(first.title)
  fireEvent.click(screen.getByTestId("inspector-rail-files"))
  fireEvent.click(screen.getByTestId("inspector-rail-subagent"))
  expect(tabs()).toHaveLength(3)
  expect(activeTab()?.title).toBe(first.title)
  const providerTab = tabs().find((tab) => tab.title === provider.title)
  if (!providerTab) throw new Error("Missing provider tab")
  fireEvent.click(providerTab)
  expect(screen.getAllByText(en.nativeSubagent)).toHaveLength(2)
  expect(screen.getByText(en.accessReadonly)).toBeTruthy()
  close(provider.title)
  expect(activeTab()?.title).toBe(second.title)
  expect(screen.getByTestId("composer-input")).toBeTruthy()
  close(second.title)
  expect(activeTab()?.title).toBe(first.title)
  close(first.title)
  expect(tabs()).toHaveLength(0)
  expect(overview().getAttribute("aria-pressed")).toBe("true")
  expect(screen.getAllByTestId("subagent-list-row")).toHaveLength(3)
  expect(nav.route.getSnapshot()).toEqual({
    kind: "channel",
    channelId: "room",
    threadId: "parent",
  })
})

it("keeps tab order and selection separate for each parent conversation", () => {
  const { stores, ui } = setup()
  act(() =>
    stores.delegatedTask.set((tasks) => [
      ...tasks,
      {
        ...first,
        id: "other-task",
        parentThreadId: "other",
        childThreadId: "other-child",
        title: "Research",
      },
    ]),
  )
  const visit = (threadId: string) => {
    act(() => ui.inspector.openTab("files", { threadId, channelId: "room" }))
    fireEvent.click(screen.getByTestId("inspector-rail-subagent"))
  }
  select(/Write/)
  visit("other")
  expect(tabs().map((tab) => tab.title)).toEqual(["Research"])
  fireEvent.click(overview())
  expect(screen.getAllByTestId("subagent-list-row")).toHaveLength(1)
  visit("parent")
  expect(tabs().map((tab) => tab.title)).toEqual([first.title, second.title])
  expect(activeTab()?.title).toBe(second.title)
})

it("prunes detached and deleted tabs and leaves the empty overview visible", () => {
  const { stores } = setup()
  select(/Write/)
  act(() =>
    stores.delegatedTask.set(() => [
      { ...first, detachedAt: createdAt },
      second,
    ]),
  )
  expect(tabs()).toHaveLength(1)
  expect(activeTab()?.title).toBe(second.title)
  act(() => stores.delegatedTask.set(() => []))
  expect(tabs()).toHaveLength(0)
  expect(overview().getAttribute("aria-pressed")).toBe("true")
  expect(screen.queryByTestId("composer-input")).toBeNull()
  expect(screen.queryByTestId("subagent-list-row")).toBeNull()
  expect(screen.getByText(en.noSubagents)).toBeTruthy()
  act(() => stores.delegatedTask.set(() => [first, second]))
  expect(tabs()).toHaveLength(0)
})

it("keeps independent child drafts, references and pending uploads through sibling and panel changes, and clears sent drafts", async () => {
  const { call, uploadAttachment } = setup()
  const input = () => screen.getByTestId<HTMLInputElement>("composer-input")
  const upload = Promise.withResolvers<{ id: string }>()
  uploadAttachment.mockReturnValueOnce(upload.promise)
  fireEvent.change(input(), { target: { value: "Check this\n请检查" } })
  const zone = screen.getByTestId("composer-dropzone")
  fireEvent.drop(zone, {
    dataTransfer: {
      types: ["application/x-heph-workspace-file"],
      getData: () =>
        JSON.stringify({
          workspaceId: "ws",
          threadId: "a",
          kind: "file",
          path: "docs/report.md",
        }),
    },
  })
  fireEvent.drop(zone, {
    dataTransfer: {
      types: ["Files"],
      files: [new File(["data"], "report.png", { type: "image/png" })],
    },
  })
  expect(uploadAttachment).toHaveBeenCalledOnce()
  select(/Write/)
  expect(input().value).toBe("")
  expect(document.body.textContent).not.toContain("report.md")
  fireEvent.change(input(), { target: { value: "Keep me" } })
  await act(async () => upload.resolve({ id: "photo" }))
  expect(screen.queryByTestId("remove-image-photo")).toBeNull()
  select(/Review/)
  expect(input().value).toBe("Check this\n请检查")
  expect(screen.getByTestId("remove-image-photo")).toBeTruthy()
  expect(document.body.textContent).toContain("report.md")
  await act(async () => fireEvent.click(screen.getByTestId("composer-send")))
  expect(call).toHaveBeenCalledWith(
    "channels.postHumanMessage",
    expect.objectContaining({
      threadId: "a",
      body: expect.stringMatching(/请检查[\s\S]*docs\/report.md/),
      attachmentArtifactIds: ["photo"],
    }),
  )
  select(/Write/)
  fireEvent.click(screen.getByTestId("inspector-rail-files"))
  fireEvent.click(screen.getByTestId("inspector-rail-subagent"))
  expect(input().value).toBe("Keep me")
  select(/Review/)
  expect(input().value).toBe("")
  expect(screen.queryByTestId("remove-image-photo")).toBeNull()
  expect(document.body.textContent).not.toContain("report.md")
  expect(uploadAttachment).toHaveBeenCalledOnce()
  expect(JSON.stringify(localStorage)).not.toContain("Keep me")
})

it("remembers a child's manual work disclosure across sibling switches", () => {
  const { stores } = setup()
  act(() => {
    stores.turn.set(() => [
      {
        id: "analysis",
        agentProfileId: "agent",
        memberSessionId: "s",
        status: "completed",
        threadId: "a",
        triggerSequence: 0,
        handedOff: false,
        createdAt,
      },
    ])
    stores.turnEvent.set(() => [
      {
        turnId: "analysis",
        sequence: 1,
        id: "reason",
        kind: "thinking",
        payload: { text: "Reasoning" },
        createdAt,
      },
    ])
  })
  fireEvent.click(screen.getByRole("button", { name: en.thought }))
  expect(screen.getByText("Reasoning")).toBeTruthy()
  select(/Write/)
  expect(screen.queryByText("Reasoning")).toBeNull()
  select(/Review/)
  expect(screen.getByText("Reasoning")).toBeTruthy()
})

it("shows engine and role identities in each tab and the selected run header", () => {
  const { stores } = setup()
  act(() => {
    stores.agent.set(() => [
      {
        id: "agent",
        name: "Claude Code",
        providerId: "claude-code",
        kind: "engine",
        permissionPolicy: "ask",
        createdAt,
      },
      {
        id: "reviewer",
        name: "Reviewer",
        providerId: "claude-code",
        kind: "role",
        permissionPolicy: "ask",
        createdAt,
      },
    ])
    stores.delegatedTask.set(() => [
      first,
      { ...second, targetAgentProfileId: "reviewer" },
    ])
  })
  expect(screen.getByTestId("subagent-drawer").dataset.runKind).toBe(
    "delegation",
  )
  expect(activeTab()?.textContent).toContain("Delegated · Claude Code — Review")
  expect(
    activeTab()?.querySelector('[data-avatar-kind="engine"] svg'),
  ).toBeTruthy()
  expect(screen.getByTestId("subagent-status").textContent).toContain(
    "Delegated · Claude Code",
  )
  select(/Write/)
  expect(activeTab()?.textContent).toContain("Delegated · Reviewer — Write")
  expect(
    activeTab()?.querySelector('[data-avatar-kind="notionists"]'),
  ).toBeTruthy()
  expect(screen.getByTestId("subagent-status").textContent).toContain(
    "Delegated · Reviewer",
  )
})

it("keeps each child’s context in its own row, tab and selected header", async () => {
  const { stores } = setup()
  act(() => {
    stores.agent.set(() => [
      {
        id: "agent",
        name: "Claude Code",
        providerId: "claude-code",
        kind: "engine",
        permissionPolicy: "ask",
        createdAt,
      },
    ])
    stores.memberSession.set(() =>
      ["parent", "a", "b"].map((threadId, index) => ({
        id: `session-${threadId}`,
        threadId,
        agentProfileId: "agent",
        status: "idle" as const,
        lastSeenSequence: 0,
        stoppedThroughSequence: 0,
        contextUsage: {
          used: (index + 1) * 1000,
          size: 10000,
          updatedAt: createdAt,
        },
        createdAt,
        updatedAt: createdAt,
      })),
    )
  })
  const drawer = screen.getByTestId("subagent-drawer")
  expect(drawer.querySelectorAll('[data-context-percent="20"]')).toHaveLength(2)
  fireEvent.click(overview())
  expect(
    row(/Review/).querySelector('[data-context-percent="20"]'),
  ).toBeTruthy()
  const avatar = row(/Write/).querySelector('[data-context-percent="30"]')
  if (!avatar) throw new Error("Missing context in Write row")
  fireEvent.mouseEnter(avatar)
  expect((await screen.findByRole("tooltip")).textContent).toContain("30%")
  fireEvent.click(row(/Write/))
  expect(activeTab()?.querySelector('[data-context-percent="30"]')).toBeTruthy()
  expect(drawer.querySelectorAll('[data-context-percent="30"]')).toHaveLength(2)
  expect(drawer.querySelector('[data-context-percent="10"]')).toBeNull()
})

it("keeps saved tabs through an empty remount and delayed provider history", () => {
  const { stores, ui } = setup()
  act(() => stores.turnEvent.set(() => [event(provider)]))
  select(/Background search/)
  select(/Write/)
  fireEvent.click(screen.getByTestId("inspector-rail-files"))
  act(() => {
    stores.delegatedTask.set(() => [])
    stores.turnEvent.set(() => [])
  })
  act(() => ui.inspector.close())
  expect(tabs()).toHaveLength(0)
  act(() => stores.delegatedTask.set(() => [first, second]))
  expect(tabs().map((tab) => tab.title)).toEqual([first.title, second.title])
  expect(activeTab()?.title).toBe(first.title)
  fireEvent.click(
    screen.getByRole("button", { name: `${en.close} ${second.title}` }),
  )
  act(() => stores.turnEvent.set(() => [event(provider)]))
  expect(tabs().map((tab) => tab.title)).toEqual([first.title, provider.title])
})
