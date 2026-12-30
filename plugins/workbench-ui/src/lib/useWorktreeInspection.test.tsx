/** @vitest-environment jsdom */
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react"
import { useRef } from "react"
import { afterEach, expect, it, vi } from "vitest"
import { AppProvider } from "../app-context.js"
import { Sidebar } from "../components/Sidebar.js"
import { WorktreeBranchPopover } from "../components/WorktreeBranchPopover.js"
import type { DaemonRpcClient } from "../rpc-client.js"
import { createWorkbenchStores } from "../stores.js"
import {
  useWorktreeInspection,
  useWorktreeInspectionResource,
} from "./useWorktreeInspection.js"

afterEach(() => {
  cleanup()
  vi.useRealTimers()
  vi.unstubAllGlobals()
})

const tree = {
  workspaceId: "w",
  id: "tree",
  path: "/wt",
  repoPath: "/repo",
  branch: "recorded",
  status: "active" as const,
  createdAt: "2026-12-01T00:00:00Z",
}
const thread = {
  workspaceId: "w",
  channelId: "c",
  id: "t",
  worktreeId: tree.id,
  createdAt: tree.createdAt,
}
const inspection = {
  isGit: true,
  branch: "live",
  headSha: "0123456789",
  baseRef: "HEAD",
  additions: 9,
  deletions: 3,
  ahead: 1,
  behind: 0,
  untrackedCount: 0,
  dirtyCount: 2,
  locked: false,
  activeWriterThreadId: null,
}

function Badge({
  id = tree.id,
  revision,
  owner,
}: {
  id?: string
  revision?: string
  owner?: string
}) {
  const anchor = useRef<HTMLSpanElement>(null)
  const info = useWorktreeInspection(
    anchor,
    { worktreeId: id },
    revision,
    owner,
  )
  return <span ref={anchor}>{info?.branch}</span>
}

function setup() {
  vi.useFakeTimers()
  const stores = createWorkbenchStores()
  const call = vi.fn().mockResolvedValue(inspection)
  const client = { call, endpointGeneration: 0 }
  const view = render(null)
  function show(node: React.ReactNode) {
    view.rerender(
      <AppProvider
        client={client as unknown as DaemonRpcClient}
        stores={stores}
        initialLocale="zh-CN"
      >
        {node}
      </AppProvider>,
    )
  }
  return { show, call, stores, client }
}

function advance(ms = 350) {
  return act(() => vi.advanceTimersByTimeAsync(ms))
}

it("shares a resolved inspection across remounts and revalidates expired data without blanking", async () => {
  const { show, call } = setup()
  show(<Badge revision="1" />)
  await advance()
  expect(screen.getByText("live")).toBeTruthy()
  show(null)
  show(<Badge revision="1" />)
  expect(screen.getByText("live")).toBeTruthy()
  await advance()
  expect(call).toHaveBeenCalledTimes(1)
  show(null)
  await advance(15_000)
  call.mockResolvedValue({ ...inspection, branch: "changed" })
  show(<Badge revision="1" />)
  expect(screen.getByText("live")).toBeTruthy()
  await advance()
  expect(screen.getByText("changed")).toBeTruthy()
  expect(call).toHaveBeenCalledTimes(2)
  show(null)
  await advance(61_000)
  show(<Badge revision="1" />)
  expect(screen.queryByText("changed")).toBeNull()
})

it("preserves an invalidation when the last subscriber unmounts during a refresh", async () => {
  const { show, call } = setup()
  show(<Badge revision="1" />)
  await advance()
  const old = Promise.withResolvers<typeof inspection>()
  call.mockReturnValueOnce(old.promise)
  show(<Badge revision="2" />)
  await advance()
  show(<Badge revision="3" />)
  show(null)
  await act(async () => old.resolve({ ...inspection, branch: "stale" }))
  call.mockResolvedValue({ ...inspection, branch: "final" })
  show(<Badge revision="3" />)
  expect(screen.getByText("live")).toBeTruthy()
  await advance()
  expect(screen.getByText("final")).toBeTruthy()
})

it("only inspects visible rows and drops off-screen work from the two-slot queue", async () => {
  const { show, call } = setup()
  const visibility: ((visible: boolean) => void)[] = []
  vi.stubGlobal(
    "IntersectionObserver",
    class {
      constructor(callback: (entries: { isIntersecting: boolean }[]) => void) {
        visibility.push((isIntersecting) => callback([{ isIntersecting }]))
      }
      observe() {}
      disconnect() {}
    },
  )
  const deferred = Promise.withResolvers<typeof inspection>()
  call.mockReturnValue(deferred.promise)
  show(
    <>
      <Badge id="a" />
      <Badge id="b" />
      <Badge id="c" />
    </>,
  )
  await advance()
  expect(call).not.toHaveBeenCalled()
  act(() => {
    for (const setVisible of visibility) setVisible(true)
  })
  await advance()
  expect(call).toHaveBeenCalledTimes(2)
  act(() => visibility[2](false))
  await act(async () => deferred.resolve(inspection))
  expect(call).toHaveBeenCalledTimes(2)
  act(() => visibility[2](true))
  await advance()
  expect(call).toHaveBeenCalledWith("worktree.inspect", { worktreeId: "c" })
  expect(screen.getAllByText("live")).toHaveLength(3)
})

it("refreshes when an initially missing activity revision becomes available", async () => {
  const { show, call } = setup()
  show(<Badge />)
  await advance()
  call.mockResolvedValue({ ...inspection, branch: "changed" })
  show(<Badge revision="1" />)
  await advance()
  expect(screen.getByText("changed")).toBeTruthy()
})

it("shares a cached checkout without comparing unrelated row revisions", async () => {
  const { show, call } = setup()
  show(<Badge owner="sidebar" revision="timestamp" />)
  await advance()
  show(<Badge owner="task" revision="tool" />)
  await advance()
  show(<Badge owner="sidebar" revision="timestamp" />)
  await advance()
  expect(call).toHaveBeenCalledTimes(1)
  show(<Badge owner="task" revision="new tool" />)
  await advance()
  expect(call).toHaveBeenCalledTimes(2)
})

it("coalesces fast stream revisions even when Git responds immediately", async () => {
  const { show, call } = setup()
  show(<Badge revision="1" />)
  await advance()
  const badge = screen.getByText("live")
  call.mockResolvedValue({ ...inspection, branch: "final" })
  for (let i = 2; i <= 6; i++) {
    show(<Badge revision={String(i)} />)
    await advance(30)
    expect(screen.getByText("live")).toBe(badge)
  }
  await advance()
  expect(call).toHaveBeenCalledTimes(2)
  expect(screen.getByText("final")).toBe(badge)
})

it("queues a superseding revision behind older requests without opening a third slot", async () => {
  const { show, call } = setup()
  const a = Promise.withResolvers<typeof inspection>()
  const b = Promise.withResolvers<typeof inspection>()
  const c = Promise.withResolvers<typeof inspection>()
  call
    .mockReturnValueOnce(a.promise)
    .mockReturnValueOnce(b.promise)
    .mockReturnValueOnce(c.promise)
  function list(revision: string) {
    show(
      <>
        <Badge id="a" revision={revision} />
        <Badge id="b" />
        <Badge id="c" />
      </>,
    )
  }
  const order = () => call.mock.calls.map(([, target]) => target.worktreeId)
  list("1")
  await advance()
  list("2")
  await advance()
  expect(order()).toEqual(["a", "b"])
  await act(async () => a.resolve(inspection))
  expect(order()).toEqual(["a", "b", "c"])
  await act(async () => b.resolve(inspection))
  expect(order()).toEqual(["a", "b", "c", "a"])
  await act(async () => c.resolve(inspection))
  expect(screen.getAllByText("live")).toHaveLength(3)
})

it("coalesces revision bursts and ignores superseded in-flight results", async () => {
  const { show, call } = setup()
  function pair(revision: string) {
    show(
      <>
        <Badge revision={revision} />
        <Badge revision={revision} />
      </>,
    )
  }
  pair("1")
  await advance()
  const old = Promise.withResolvers<typeof inspection>()
  call.mockReturnValueOnce(old.promise)
  pair("2")
  expect(screen.getAllByText("live")).toHaveLength(2)
  await advance()
  pair("3")
  pair("4")
  await advance()
  expect(call).toHaveBeenCalledTimes(2)
  const latest = Promise.withResolvers<typeof inspection>()
  call.mockReturnValueOnce(latest.promise)
  await act(async () => old.resolve({ ...inspection, branch: "stale" }))
  await advance()
  expect(screen.getAllByText("live")).toHaveLength(2)
  expect(call).toHaveBeenCalledTimes(3)
  await act(async () => latest.resolve({ ...inspection, branch: "final" }))
  expect(screen.getAllByText("final")).toHaveLength(2)
})

it("drops resolved and pending data immediately when the same client switches daemon", async () => {
  const { show, call, stores, client } = setup()
  show(<Badge revision="1" />)
  await advance()
  const old = Promise.withResolvers<typeof inspection>()
  call.mockReturnValueOnce(old.promise)
  show(<Badge revision="2" />)
  await advance()
  call.mockResolvedValue({ ...inspection, branch: "second" })
  act(() => {
    client.endpointGeneration++
    stores.daemon.set((prev) => ({ ...prev, state: "switching" }))
  })
  expect(screen.queryByText("live")).toBeNull()
  await advance()
  expect(screen.getByText("second")).toBeTruthy()
  await act(async () => old.resolve({ ...inspection, branch: "stale" }))
  expect(screen.getByText("second")).toBeTruthy()
  show(<Badge id="another" />)
  expect(screen.queryByText("second")).toBeNull()
})

it("keeps a sidebar diff mounted on activity and shares explicit popover refreshes", async () => {
  const { show, call, stores } = setup()
  vi.setSystemTime(new Date("2026-12-01T00:04:00Z"))
  stores.workspace.set(() => [
    {
      kind: "project" as const,
      id: "w",
      name: "Project",
      rootPath: "/repo",
      createdAt: tree.createdAt,
    },
  ])
  stores.channel.set(() => [
    {
      id: "c",
      workspaceId: "w",
      name: "topic",
      kind: "channel",
      memberAgentIds: ["lead"],
      leadAgentId: "lead",
      maxAutoHops: 5,
    },
  ])
  stores.thread.set(() => [thread])
  stores.worktree.set(() => [tree])
  show(
    <>
      <Sidebar />
      <WorktreeBranchPopover
        thread={thread}
        tree={tree}
        title="Topic"
        path={tree.path}
      />
    </>,
  )
  expect(screen.getByText("4分钟前")).toBeTruthy()
  await advance()
  const diff = screen.getByText("+9")
  act(() => {
    stores.message.set(() => [
      {
        id: "msg",
        threadId: thread.id,
        authorLabel: "User",
        authorType: "human",
        sequence: 1,
        hopCount: 0,
        body: "new",
        createdAt: "2026-12-01T00:03:00Z",
      },
    ])
  })
  expect(screen.getByText("+9")).toBe(diff)
  call.mockResolvedValue({ ...inspection, additions: 12 })
  await advance()
  expect(screen.getByText("+12")).toBeTruthy()
  const callsFor = (method: string) =>
    call.mock.calls.filter(([name]) => name === method)
  call.mockImplementation(async (method) =>
    method === "worktree.branches"
      ? { current: "live", local: [], remote: [] }
      : { ...inspection, additions: 17 },
  )
  fireEvent.click(screen.getByRole("button", { name: "分支与工作树" }))
  expect(screen.getByText(/live 01234567/)).toBeTruthy()
  expect(callsFor("worktree.inspect")).toHaveLength(2)
  expect(callsFor("worktree.branches")).toHaveLength(1)
  fireEvent.click(screen.getByRole("button", { name: "刷新" }))
  await advance()
  expect(screen.getByText("+17")).toBeTruthy()
  expect(callsFor("worktree.inspect")).toHaveLength(3)
  expect(callsFor("worktree.branches")).toHaveLength(2)
})

function Inspector() {
  const { data, state, refresh } = useWorktreeInspectionResource({
    worktreeId: tree.id,
  })
  return (
    <button type="button" data-state={state} onClick={refresh}>
      {data?.branch ?? "pending"}
    </button>
  )
}

it("coalesces explicit post-mutation refreshes during an inspection into a trailing read", async () => {
  const { show, call } = setup()
  const pending = Promise.withResolvers<typeof inspection>()
  call.mockReturnValueOnce(pending.promise)
  show(<Inspector />)
  fireEvent.click(screen.getByText("pending"))
  fireEvent.click(screen.getByText("pending"))
  expect(call).toHaveBeenCalledTimes(1)
  await act(async () => pending.resolve({ ...inspection, branch: "stale" }))
  expect(call).toHaveBeenCalledTimes(2)
  expect(screen.getByText("live")).toBeTruthy()
})

it("distinguishes unavailable from non-Git and keeps the last valid checkout on errors", async () => {
  const { show, call } = setup()
  call
    .mockRejectedValueOnce(new Error("offline"))
    .mockResolvedValueOnce(inspection)
    .mockRejectedValueOnce(new Error("busy"))
    .mockResolvedValueOnce({ isGit: false })
  show(<Inspector />)
  await advance()
  const button = screen.getByRole("button")
  expect(button.dataset.state).toBe("unavailable")
  fireEvent.click(button)
  await advance()
  expect(button.dataset.state).toBe("ready")
  fireEvent.click(button)
  await advance()
  expect(button.dataset.state).toBe("unavailable")
  expect(button.textContent).toBe("live")
  fireEvent.click(button)
  await advance()
  expect(button.dataset.state).toBe("non_git")
  expect(button.textContent).not.toBe("live")
})
