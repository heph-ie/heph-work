/** @vitest-environment jsdom */
import { createToastController, Toaster } from "@heph/ui"
import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react"
import { afterEach, expect, it, vi } from "vitest"
import { AppProvider } from "../app-context.js"
import { en } from "../i18n/en.js"
import { NavService } from "../nav.js"
import { type DaemonRpcClient, TransportError } from "../rpc-client.js"
import { createWorkbenchStores } from "../stores.js"
import { InlineConversationTitle } from "./InlineConversationTitle.js"
import { WorktreeBranchPopover } from "./WorktreeBranchPopover.js"
import { WorktreeRemovalDialog } from "./WorktreeRemovalDialog.js"

afterEach(cleanup)
const thread = {
  id: "first",
  workspaceId: "ws",
  channelId: "c",
  createdAt: "now",
}
const tree = {
  id: "wt",
  workspaceId: "ws",
  branch: "heph/first",
  createdAt: "now",
  path: "/wt",
  repoPath: "/repo",
  status: "active" as const,
}
const git = {
  isGit: true,
  branch: "release",
  headSha: "0123456789",
  baseRef: "abc",
  ahead: 2,
  behind: 1,
  untrackedCount: 4,
  dirtyCount: 3,
  locked: true,
  activeWriterThreadId: "child",
}
const branches = {
  current: "release",
  local: [
    { name: "release", worktreePath: "/repo" },
    { name: "feature", worktreePath: null },
    { name: "occupied", worktreePath: "/other" },
  ],
  remote: [{ name: "origin/feature", sha: "0123456789" }],
}
function mount(node: React.ReactNode, call: ReturnType<typeof vi.fn>) {
  render(
    <AppProvider
      stores={createWorkbenchStores()}
      client={{ call } as unknown as DaemonRpcClient}
    >
      {node}
    </AppProvider>,
  )
}
it("inspects on demand, shows branch drift and locks, and isolates from the live commit", async () => {
  const call = vi.fn(async (method: string) => {
    if (method === "worktree.branches") return branches
    if (method === "worktree.inspect") return git
    if (method === "worktree.isolate")
      return {
        thread: { ...thread, id: "second", worktreeId: tree.id },
        worktree: tree,
      }
    throw Error(method)
  })
  mount(
    <WorktreeBranchPopover
      tree={tree}
      thread={thread}
      path={tree.path}
      title="Fix"
    />,
    call,
  )
  expect(call).not.toHaveBeenCalled()
  fireEvent.click(screen.getByLabelText("Branch and worktree"))
  expect(await screen.findByText("Branch changed")).toBeTruthy()
  expect(screen.getByRole("dialog").textContent).toContain(
    "Write lock active · child",
  )
  expect(screen.getByRole("dialog").textContent).toContain("Ahead 2 · Behind 1")
  fireEvent.click(screen.getByText("New isolated thread from here"))
  await waitFor(() =>
    expect(call).toHaveBeenCalledWith("worktree.isolate", {
      sourceThreadId: "first",
      title: "Fix · 01234567",
      baseRef: "0123456789",
    }),
  )
})

it("retries an inspection failure in place and keeps the last branch on refresh failure", async () => {
  const call = vi
    .fn()
    .mockRejectedValueOnce(new Error("Git busy"))
    .mockResolvedValueOnce(git)
    .mockResolvedValueOnce(branches)
    .mockRejectedValueOnce(new Error("Offline"))
    .mockResolvedValue(branches)
  mount(
    <WorktreeBranchPopover thread={thread} path="/repo" title="Fix" />,
    call,
  )
  fireEvent.click(screen.getByLabelText("Branch and worktree"))
  expect((await screen.findByRole("alert")).textContent).toContain("Git busy")
  fireEvent.click(screen.getByRole("button", { name: "Retry" }))
  await screen.findByText(/release 01234567/)
  expect(screen.queryByRole("alert")).toBeNull()
  fireEvent.click(screen.getByRole("button", { name: "Refresh" }))
  expect((await screen.findByRole("alert")).textContent).toContain("Offline")
  expect(screen.getByText(/release 01234567/)).toBeTruthy()
  expect(screen.getByRole("button", { name: "Retry" })).toBeTruthy()
  expect(
    screen.getByText("New isolated thread from here").closest("button")
      ?.disabled,
  ).toBe(true)
})

async function beginIsolation() {
  const stores = createWorkbenchStores()
  const nav = new NavService(stores)
  nav.setRoute({ kind: "channel", channelId: "c", threadId: "first" })
  const toast = createToastController()
  stores.thread.set(() => [thread])
  const next = {
    ...thread,
    id: "second",
    worktreeId: tree.id,
    repoPath: tree.path,
  }
  const checkout = Promise.withResolvers<{
    thread: typeof next
    worktree: typeof tree
  }>()
  const call = vi.fn(async (method: string) => {
    if (method === "worktree.branches") return branches
    if (method === "worktree.inspect") return git
    if (method === "worktree.isolate") return checkout.promise
    throw Error(method)
  })
  const client = { call, endpointGeneration: 0 }
  render(
    <AppProvider
      stores={stores}
      client={client as unknown as DaemonRpcClient}
      nav={nav}
      toast={toast}
    >
      <WorktreeBranchPopover thread={thread} path="/repo" title="Fix" />
      <Toaster controller={toast} />
    </AppProvider>,
  )
  fireEvent.click(screen.getByLabelText("Branch and worktree"))
  await screen.findByText(/release 01234567/)
  fireEvent.click(screen.getByText("New isolated thread from here"))
  await waitFor(() =>
    expect(call).toHaveBeenCalledWith("worktree.isolate", expect.anything()),
  )
  return {
    checkout,
    stores,
    nav,
    call,
    client,
    complete: () => checkout.resolve({ thread: next, worktree: tree }),
  }
}

it.each([new Error("Bad commit"), new TransportError("Lost connection")])(
  "leaves no unbound thread or destructive cleanup request on %s",
  async (error) => {
    const { checkout, stores, nav, call } = await beginIsolation()
    await act(async () => checkout.reject(error))
    expect(stores.thread.getSnapshot()).toEqual([thread])
    expect(stores.worktree.getSnapshot()).toEqual([])
    expect(nav.route.getSnapshot()).toMatchObject({ threadId: "first" })
    expect(screen.getByText(new RegExp(error.message))).toBeTruthy()
    expect(call.mock.calls.map(([method]) => method)).toEqual([
      "worktree.inspect",
      "worktree.branches",
      "worktree.isolate",
    ])
  },
)

it("opens the bound sibling on success", async () => {
  const { complete, nav } = await beginIsolation()
  await act(async () => complete())
  expect(nav.route.getSnapshot()).toMatchObject({ threadId: "second" })
})

it("records a successful checkout without navigating away from another thread", async () => {
  const { complete, stores, nav } = await beginIsolation()
  act(() =>
    nav.setRoute({ kind: "channel", channelId: "c", threadId: "third" }),
  )
  await act(async () => complete())
  expect(nav.route.getSnapshot()).toMatchObject({ threadId: "third" })
  expect(stores.worktree.getSnapshot()).toEqual([tree])
  expect(stores.thread.getSnapshot().at(-1)).toMatchObject({
    id: "second",
    worktreeId: tree.id,
  })
})

it("ignores late isolation success after a daemon switch", async () => {
  const { complete, stores, nav, client } = await beginIsolation()
  client.endpointGeneration++
  stores.resetEphemeral()
  await act(async () => complete())
  expect(stores.thread.getSnapshot()).toEqual([])
  expect(stores.worktree.getSnapshot()).toEqual([])
  expect(nav.route.getSnapshot()).toMatchObject({ threadId: "first" })
})
it("rechecks before removal and stops when a task and queue appeared", async () => {
  const clean = {
    canRemove: true,
    blockers: [],
    threadIds: ["first"],
    activeTaskIds: [],
    pendingGateIds: [],
    activeTurnIds: [],
    queuedDeliveryIds: [],
    untrackedCount: 0,
    dirtyCount: 0,
    unpushedCount: 0,
  }
  const call = vi
    .fn()
    .mockResolvedValueOnce(clean)
    .mockResolvedValue({
      ...clean,
      canRemove: false,
      blockers: ["tasks", "deliveries", "unpushed"],
      activeTaskIds: ["task-a"],
      queuedDeliveryIds: ["msg-a"],
      unpushedCount: 1,
    })
  mount(<WorktreeRemovalDialog trees={[tree]} onClose={vi.fn()} />, call)
  await screen.findByText("first")
  fireEvent.click(screen.getByText(en.confirmRemove))
  expect(await screen.findByText(/Removal blocked/)).toBeTruthy()
  expect(screen.getByRole("dialog").textContent).toContain("msg-a")
  expect(screen.getByRole("dialog").textContent).toContain("Unpushed commits 1")
  expect(call).not.toHaveBeenCalledWith("worktree.remove", expect.anything())
})
it.each([undefined, "child"])(
  "renames the right scope once after IME, with escape to cancel (%s)",
  async (threadId) => {
    const call = vi.fn().mockResolvedValue({ id: threadId ?? "c" })
    mount(
      <InlineConversationTitle
        title="Before"
        channelId="c"
        threadId={threadId}
      />,
      call,
    )
    const button = () =>
      screen.getByRole("button", {
        name: threadId ? "Rename thread" : "Rename conversation",
      })
    fireEvent.click(button())
    const input = screen.getByRole("textbox")
    fireEvent.change(input, { target: { value: "After" } })
    fireEvent.keyDown(input, { key: "Enter", keyCode: 229 })
    expect(call).not.toHaveBeenCalled()
    fireEvent.keyDown(input, { key: "Escape" })
    fireEvent.blur(input)
    expect(call).not.toHaveBeenCalled()
    fireEvent.click(button())
    const edit = screen.getByRole("textbox")
    fireEvent.change(edit, { target: { value: "Final" } })
    fireEvent.keyDown(edit, { key: "Enter" })
    fireEvent.blur(edit)
    await waitFor(() => expect(call).toHaveBeenCalledTimes(1))
    expect(call).toHaveBeenCalledWith(
      threadId ? "thread.rename" : "channel.rename",
      threadId
        ? { threadId, title: "Final" }
        : { channelId: "c", name: "Final" },
    )
  },
)

const scope = { workspaceId: thread.workspaceId, threadId: thread.id }
async function openPicker(managed = false, locked = false) {
  let current = branches.current
  const call = vi.fn(async (method: string) => {
    if (method === "worktree.inspect")
      return { ...git, branch: current, locked, activeWriterThreadId: null }
    if (method === "worktree.checkout") current = "feature"
    return { ...branches, current }
  })
  mount(
    <WorktreeBranchPopover
      thread={thread}
      tree={managed ? tree : undefined}
      path={managed ? tree.path : "/repo"}
      title="Fix"
    />,
    call,
  )
  fireEvent.click(screen.getByLabelText("Branch and worktree"))
  await screen.findByText("feature")
  expect(call).toHaveBeenCalledWith("worktree.branches", scope)
  return call
}

it("filters both groups and switches only an available local branch against the inspected HEAD", async () => {
  const call = await openPicker()
  const current = screen.getByRole("button", { name: "release" })
  expect(current.getAttribute("aria-current")).toBe("true")
  fireEvent.click(current)
  fireEvent.click(screen.getByTitle("In use · /other"))
  fireEvent.click(screen.getByText("origin/feature"))
  expect(call).not.toHaveBeenCalledWith("worktree.checkout", expect.anything())
  const search = screen.getByRole("searchbox")
  fireEvent.change(search, { target: { value: "FeAt" } })
  expect(screen.queryByText("occupied")).toBeNull()
  expect(screen.getByText("origin/feature")).toBeTruthy()
  fireEvent.click(screen.getByText("feature"))
  expect(call).toHaveBeenCalledWith("worktree.checkout", {
    ...scope,
    branch: "feature",
    expectedHead: git.headSha,
  })
  await screen.findByText(/feature 01234567/)
  await waitFor(() =>
    expect(
      screen
        .getByRole("button", { name: "feature" })
        .getAttribute("aria-current"),
    ).toBe("true"),
  )
})

it.each([true, false])(
  "creates from the reviewed commit after IME and respects managed checkout (%s)",
  async (managed) => {
    const call = await openPicker(managed)
    if (managed) {
      fireEvent.click(screen.getByText("feature"))
      expect(call).not.toHaveBeenCalledWith(
        "worktree.checkout",
        expect.anything(),
      )
      expect(screen.getByText(en.branchPopover.managed)).toBeTruthy()
    }
    fireEvent.click(screen.getByLabelText("Create branch"))
    const edit = screen.getByLabelText("Branch name")
    fireEvent.change(edit, { target: { value: "feature" } })
    fireEvent.keyDown(edit, { key: "Enter" })
    fireEvent.change(edit, { target: { value: " 新功能 " } })
    fireEvent.keyDown(edit, { key: "Enter", keyCode: 229 })
    fireEvent.keyDown(edit, { key: "Enter", isComposing: true })
    fireEvent.keyDown(edit, { key: "Process" })
    expect(call).not.toHaveBeenCalledWith(
      "worktree.createBranch",
      expect.anything(),
    )
    fireEvent.keyDown(edit, { key: "Enter" })
    await screen.findByRole("searchbox")
    expect(call).toHaveBeenCalledWith("worktree.createBranch", {
      ...scope,
      name: "新功能",
      startRef: git.headSha,
      checkout: !managed,
    })
  },
)

it("allows browsing with a writer lock while guarding both mutations", async () => {
  const call = await openPicker(false, true)
  fireEvent.click(screen.getByText("feature"))
  fireEvent.click(screen.getByLabelText("Create branch"))
  expect(screen.queryByLabelText("Branch name")).toBeNull()
  expect(call).toHaveBeenCalledTimes(2)
})

it("keeps isolation available after a branch listing error and retries both reads", async () => {
  const call = vi
    .fn()
    .mockResolvedValueOnce(git)
    .mockRejectedValueOnce(new Error("Branch listing failed"))
    .mockResolvedValueOnce(git)
    .mockResolvedValueOnce(branches)
  mount(
    <WorktreeBranchPopover thread={thread} path="/repo" title="Fix" />,
    call,
  )
  fireEvent.click(screen.getByLabelText("Branch and worktree"))
  expect((await screen.findByRole("alert")).textContent).toContain(
    "Branch listing failed",
  )
  expect(
    screen.getByText(en.branchPopover.isolate).closest("button")?.disabled,
  ).toBe(false)
  fireEvent.click(screen.getByRole("button", { name: "Refresh" }))
  expect(await screen.findByText("feature")).toBeTruthy()
  expect(screen.queryByRole("alert")).toBeNull()
})

it("keeps the branch list visible during refresh", async () => {
  const pending = Promise.withResolvers<typeof branches>()
  const call = vi
    .fn()
    .mockResolvedValueOnce(git)
    .mockResolvedValueOnce(branches)
    .mockResolvedValueOnce(git)
    .mockReturnValueOnce(pending.promise)
  mount(
    <WorktreeBranchPopover thread={thread} path="/repo" title="Fix" />,
    call,
  )
  fireEvent.click(screen.getByLabelText("Branch and worktree"))
  const feature = await screen.findByText("feature")
  fireEvent.click(screen.getByRole("button", { name: "Refresh" }))
  await waitFor(() => expect(call).toHaveBeenCalledTimes(4))
  expect(screen.getByText("feature")).toBe(feature)
  await act(async () => pending.resolve({ ...branches, local: [] }))
  expect(screen.queryByText("feature")).toBeNull()
})

it("rechecks only remaining trees after a partial removal failure", async () => {
  const clean = {
    canRemove: true,
    blockers: [],
    threadIds: [],
    activeTaskIds: [],
    pendingGateIds: [],
    activeTurnIds: [],
    queuedDeliveryIds: [],
    untrackedCount: 0,
    dirtyCount: 0,
    unpushedCount: 0,
  }
  const call = vi
    .fn()
    .mockResolvedValueOnce(clean)
    .mockResolvedValueOnce(clean)
    .mockResolvedValueOnce(clean)
    .mockResolvedValueOnce(true)
    .mockResolvedValueOnce(clean)
    .mockRejectedValueOnce(new Error("locked"))
    .mockResolvedValue(clean)
  const close = vi.fn()
  mount(
    <WorktreeRemovalDialog
      trees={[tree, { ...tree, id: "remaining" }]}
      onClose={close}
    />,
    call,
  )
  await screen.findByTestId("worktree-confirm-wt")
  fireEvent.click(screen.getByText(en.confirmRemove))
  await waitFor(() =>
    expect(screen.queryByTestId("worktree-confirm-wt")).toBeNull(),
  )
  expect(screen.getByTestId("worktree-confirm-remaining")).toBeTruthy()
  expect(call.mock.calls.slice(6)).toEqual([
    ["worktree.inspectRemoval", { worktreeId: "remaining" }],
  ])
  fireEvent.click(screen.getByText(en.confirmRemove))
  await waitFor(() => expect(close).toHaveBeenCalledOnce())
  expect(
    call.mock.calls
      .filter(([method]) => method === "worktree.remove")
      .map(([, args]) => args.worktreeId),
  ).toEqual(["wt", "remaining", "remaining"])
})

it("closes removal review when the displayed checkout changes", async () => {
  const call = vi.fn(async (method: string) => {
    if (method === "worktree.inspect") return git
    if (method === "worktree.branches") return branches
    return new Promise(() => {})
  })
  const stores = createWorkbenchStores()
  const client = { call } as unknown as DaemonRpcClient
  const popover = (id: string) => (
    <AppProvider stores={stores} client={client}>
      <WorktreeBranchPopover
        thread={thread}
        tree={{ ...tree, id }}
        path={tree.path}
        title="Fix"
      />
    </AppProvider>
  )
  const view = render(popover(tree.id))
  fireEvent.click(screen.getByLabelText("Branch and worktree"))
  await screen.findByText("feature")
  fireEvent.click(screen.getByText(en.branchPopover.remove))
  expect(screen.getByText(en.confirmRemove)).toBeTruthy()
  view.rerender(popover("other"))
  view.rerender(popover(tree.id))
  expect(screen.queryByText(en.confirmRemove)).toBeNull()
  expect(
    call.mock.calls.filter(([method]) => method === "worktree.inspectRemoval"),
  ).toHaveLength(1)
})
