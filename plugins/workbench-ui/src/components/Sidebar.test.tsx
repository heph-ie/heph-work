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
import { AppProvider } from "../app-context.js"
import { createClientKernel } from "../client-kernel.js"
import { DaemonRpcClient } from "../rpc-client.js"
import { createWorkbenchStores } from "../stores.js"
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
    { id: "w", name: "Project", rootPath: "/project", createdAt },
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
      p: { channelId: string; pinned?: boolean; archived?: boolean },
    ) => {
      const row = stores.channel.getSnapshot().find((c) => c.id === p.channelId)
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
