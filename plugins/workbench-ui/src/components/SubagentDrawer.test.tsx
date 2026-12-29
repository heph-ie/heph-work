/** @vitest-environment jsdom */

import type { DelegatedTask, ProviderSubagent, TurnEvent } from "@heph/protocol"
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react"
import { afterEach, expect, it, vi } from "vitest"
import { AppProvider, useApp, usePluginInspector } from "../app-context.js"
import { createClientKernel } from "../client-kernel.js"
import { en } from "../i18n/en.js"
import type { InspectorState } from "../routes.js"
import type { DaemonRpcClient } from "../rpc-client.js"
import { createWorkbenchStores } from "../stores.js"
import { ResizableInspector } from "./ResizableInspector.js"

afterEach(() => {
  cleanup()
  vi.unstubAllGlobals()
})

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

function Inspector({
  onClose,
  width,
}: {
  onClose: () => void
  width: (width: number) => void
}) {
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
        {inspector?.origin !== "provider" && inspector?.worktreePath}
      </output>
      <ResizableInspector
        inspector={pluginInspector ? null : (inspector ?? initial)}
        pluginInspector={pluginInspector}
        onClose={onClose}
        onWidthChange={width}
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
  const width = vi.fn()
  const onClose = vi.fn()
  render(
    <AppProvider
      stores={stores}
      nav={nav}
      ui={ui}
      client={{ call, uploadAttachment } as unknown as DaemonRpcClient}
    >
      <Inspector onClose={onClose} width={width} />
    </AppProvider>,
  )
  return { stores, nav, call, uploadAttachment, width, onClose }
}

const switcher = () => screen.getByTestId("inspector-subagent-switcher")

it("carries the selected sibling's current worktree into the inspector", () => {
  const { stores } = setup()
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
  fireEvent.click(switcher())
  fireEvent.click(screen.getByRole("menuitem", { name: /Write/ }))
  expect(screen.getByTestId("selected-worktree").textContent).toBe("/repo/b")
  fireEvent.click(switcher())
  fireEvent.click(screen.getByRole("menuitem", { name: /Review/ }))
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
  fireEvent.click(switcher())
  expect(screen.queryByRole("menuitem", { name: /Detached/ })).toBeNull()
  fireEvent.click(screen.getByRole("menuitem", { name: /Write/ }))
  expect(switcher().textContent).toContain("Write")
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
  expect(switcher().textContent).toContain("Write")
  expect(screen.getByTestId("subagent-status").textContent).toContain(
    en.awaitingApproval,
  )
  expect(screen.getByTestId("pending-approval-dock").textContent).toContain(
    "Run tests?",
  )
  fireEvent.click(screen.getByTestId("subagent-next-waiting"))
  expect(switcher().textContent).toContain("Review")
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

it("detaches the selected managed thread and follows the returned channel", async () => {
  const { call, nav, stores } = setup()
  act(() =>
    stores.delegatedTask.set(() => [{ ...first, status: "starting" }, second]),
  )
  expect(screen.queryByTestId("subagent-detach")).toBeNull()
  act(() => stores.delegatedTask.set(() => [first, second]))
  const response = Promise.withResolvers<unknown>()
  call.mockReturnValueOnce(response.promise)
  fireEvent.click(screen.getByTestId("subagent-detach"))
  expect(screen.getByTestId<HTMLButtonElement>("subagent-stop").disabled).toBe(
    true,
  )
  await act(async () =>
    response.resolve({
      id: "a",
      channelId: "new-room",
      workspaceId: "ws",
      createdAt,
    }),
  )
  expect(call).toHaveBeenCalledWith("thread.detachSubagent", { threadId: "a" })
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
    fireEvent.click(switcher())
    const target = screen.getByRole("menuitem", { name: /Review docs/ })
    expect(target.textContent).not.toContain("private")
    fireEvent.click(target)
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
  fireEvent.click(switcher())
  fireEvent.click(screen.getByRole("menuitem", { name: /Background search/ }))
  const drawer = screen.getByTestId("subagent-drawer")
  expect(drawer.textContent).toContain("Search the repository")
  expect(drawer.textContent).toContain(en.providerSubagentReadOnly)
  for (const control of [
    "composer-input",
    "subagent-stop",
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
  fireEvent.click(switcher())
  fireEvent.click(screen.getByRole("menuitem", { name: /Review/ }))
  expect(screen.getByTestId("composer-input")).toBeTruthy()
})

it("reserves space beside the parent only when pinned and becomes a full screen drawer with Back on phones", () => {
  vi.stubGlobal("innerWidth", 1440)
  const { width, onClose } = setup()
  const pin = () => screen.getByTestId("subagent-pin-split")
  expect(width).toHaveBeenLastCalledWith(0)
  fireEvent.click(pin())
  expect(pin().getAttribute("aria-pressed")).toBe("true")
  expect(width).toHaveBeenLastCalledWith(420)
  fireEvent.click(pin())
  expect(width).toHaveBeenLastCalledWith(0)
  fireEvent.click(pin())
  vi.stubGlobal("innerWidth", 390)
  fireEvent(window, new Event("resize"))
  expect(width).toHaveBeenLastCalledWith(0)
  // An explicit innerWidth in px is scaled twice under compact/comfortable zoom.
  expect(screen.getByTestId("resizable-inspector").style.width).toBe("100%")
  expect(screen.queryByTestId("subagent-pin-split")).toBeNull()
  expect(screen.queryByTestId("inspector-resize-handle")).toBeNull()
  fireEvent.click(screen.getByTestId("subagent-back"))
  expect(onClose).toHaveBeenCalledOnce()
})

it("keeps independent child drafts, references and pending uploads through sibling and panel changes, and clears sent drafts", async () => {
  const { call, uploadAttachment } = setup()
  const input = () => screen.getByTestId<HTMLInputElement>("composer-input")
  const select = (name: RegExp) => {
    fireEvent.click(switcher())
    fireEvent.click(screen.getByRole("menuitem", { name }))
  }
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
  fireEvent.click(switcher())
  fireEvent.click(screen.getByRole("menuitem", { name: /Write/ }))
  expect(screen.queryByText("Reasoning")).toBeNull()
  fireEvent.click(switcher())
  fireEvent.click(screen.getByRole("menuitem", { name: /Review/ }))
  expect(screen.getByText("Reasoning")).toBeTruthy()
})
