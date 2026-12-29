// @vitest-environment jsdom
import type {
  ClientCommandSpec,
  HephClientContext,
  MainViewSpec,
  SidebarItemSpec,
} from "@heph/plugin-sdk/client"
import type { WorkTodo } from "@heph/protocol"
import { act, fireEvent, screen, waitFor, within } from "@testing-library/react"
import * as react from "react"
import * as reactDOMClient from "react-dom/client"
import { afterEach, expect, it, vi } from "vitest"
import register from "./client.js"

const task: WorkTodo = {
  workspaceId: "project",
  agentProfileId: "agent",
  id: "todo",
  title: "Triage",
  prompt: "Check issues",
  isolation: "worktree",
  priority: "normal",
  status: "backlog",
  createdAt: "2026-12-01T12:00:00Z",
  updatedAt: "2026-12-01T12:00:00Z",
}
const thread = { channelId: "channel", threadId: "thread" }
const review: WorkTodo = { ...task, ...thread, status: "review" }

let dispose: (() => void) | undefined
afterEach(async () => {
  await act(async () => dispose?.())
  dispose = undefined
  vi.restoreAllMocks()
})

async function fixture(rows: WorkTodo[] = [task], locale = "en") {
  const slots: {
    sidebarItem: SidebarItemSpec[]
    mainView: MainViewSpec[]
    command: ClientCommandSpec[]
  } = { sidebarItem: [], mainView: [], command: [] }
  const snapshot = {
    locale,
    activeWorkspaceId: "project",
    workspaces: [{ id: "project", name: "Example", rootPath: "/example" }],
    agents: [{ id: "agent", workspaceId: "project", name: "Casey" }],
  }
  const responses: Record<string, unknown> = {
    "todos.list": rows,
    "todos.queueConfig": { autoRun: false, maxConcurrent: 2 },
    "todos.create": task,
    "todos.start": { ...task, ...thread, status: "running" },
    "todos.update": { ...task, ...thread, status: "done" },
  }
  const call = vi.fn(
    async (method: string, _params?: unknown) => responses[method],
  )
  const openThread = vi.fn()
  const subscribe = () => () => {}
  await register({
    ui: {
      register<K extends keyof typeof slots>(
        key: K,
        value: (typeof slots)[K][number],
      ) {
        const entries: (typeof value)[] = slots[key]
        entries.push(value)
      },
    },
    runtime: { react, reactDOMClient },
    workbench: { getSnapshot: () => snapshot, subscribe },
    events: { subscribe },
    nav: { openThread },
    actions: { invoke: vi.fn() },
    toast: { show: vi.fn() },
    rpc: { call },
  } as unknown as HephClientContext)
  const spec = slots.mainView.find((item) => item.id === "heph.todos.board")
  if (!spec) throw new Error("Missing board")
  const container = document.body.appendChild(document.createElement("div"))
  await act(async () => {
    const unmount = spec.mount(container)
    dispose = () => {
      unmount?.()
      container.remove()
    }
  })
  return { slots, responses, call, openThread }
}

function column(label: string) {
  const section = screen.getByText(label).closest("section")
  if (!section) throw new Error(`Missing column ${label}`)
  return section
}

it("registers the sidebar, board and commands and opens a localized editor", async () => {
  const { slots } = await fixture([], "zh-CN")
  expect(slots.sidebarItem[0]).toMatchObject({
    id: "heph.todos.board",
    mainViewId: "heph.todos.board",
    order: 20,
    title: "任务看板",
  })
  expect(slots.command.map((entry) => entry.id).sort()).toEqual([
    "heph.todos.new",
    "heph.todos.open",
  ])
  await act(async () => {
    await slots.command.find((entry) => entry.id === "heph.todos.new")?.run()
  })
  screen.getByRole("dialog", { name: "新建任务" })
})

it("groups all six statuses, filters by completion and keeps the tab in list mode", async () => {
  const statuses: WorkTodo["status"][] = [
    "backlog",
    "running",
    "review",
    "failed",
    "done",
    "cancelled",
  ]
  await fixture(
    statuses.map((status) => ({
      ...task,
      id: status,
      title: `Item ${status}`,
      status,
    })),
  )
  const columns = [
    "TODO",
    "IN PROGRESS",
    "IN REVIEW",
    "IN REVIEW",
    "DONE",
    "DONE",
  ]
  statuses.forEach((status, i) => {
    within(column(columns[i])).getByText(`Item ${status}`)
  })
  fireEvent.click(screen.getByText("Open"))
  for (const status of statuses.slice(0, 4)) screen.getByText(`Item ${status}`)
  expect(screen.queryByText("Item cancelled")).toBeNull()
  expect(screen.queryByText("Item done")).toBeNull()
  fireEvent.click(screen.getByText("Completed"))
  expect(screen.getAllByText(/^Item /)).toHaveLength(2)
  fireEvent.click(screen.getByRole("tab", { name: "List" }))
  expect(screen.queryByText("IN PROGRESS")).toBeNull()
  screen.getByText("Item done")
  screen.getByText("Item cancelled")
  expect(screen.queryByText("Item failed")).toBeNull()
  fireEvent.click(screen.getByText("All tasks"))
  expect(screen.getAllByText(/^Item /)).toHaveLength(6)
  fireEvent.click(screen.getByRole("tab", { name: "Board" }))
  within(column("IN REVIEW")).getByText("Item failed")
})

it.each([
  ["IN PROGRESS", "todos.start", { id: task.id }],
  ["DONE", "todos.update", { id: task.id, patch: { status: "done" } }],
] as const)("drops onto %s via %s", async (label, method, params) => {
  const { call, responses } = await fixture()
  const card = screen.getByText(task.title).closest("article")
  if (!card) throw new Error("Missing card")
  expect(card.draggable).toBe(true)
  const data = new Map<string, string>()
  const dataTransfer = {
    setData: (key: string, value: string) => data.set(key, value),
    getData: (key: string) => data.get(key) ?? "",
    get types() {
      return [...data.keys()]
    },
  }
  const target = column(label)
  fireEvent.dragStart(card, { dataTransfer })
  expect(fireEvent.dragOver(target, { dataTransfer })).toBe(false)
  responses["todos.list"] = [responses[method]]
  fireEvent.drop(target, { dataTransfer })
  fireEvent.dragEnd(card, { dataTransfer })
  await within(target).findByText(task.title)
  expect(call).toHaveBeenCalledWith(method, params)
})

it("creates from the empty board on Cmd+Enter, ignoring CJK composition in both fields", async () => {
  const { call, responses } = await fixture([])
  screen.getByText("No tasks yet")
  fireEvent.click(screen.getAllByRole("button", { name: "New task" })[0])
  const dialog = within(screen.getByRole("dialog"))
  const title = dialog.getByRole("textbox", { name: "Title" })
  const prompt = dialog.getByRole("textbox", { name: "Prompt" })
  fireEvent.change(title, { target: { value: task.title } })
  fireEvent.change(prompt, { target: { value: task.prompt } })
  const globalShortcut = vi.fn()
  document.addEventListener("keydown", globalShortcut)
  try {
    for (const field of [title, prompt]) {
      fireEvent.keyDown(field, {
        key: "Enter",
        metaKey: true,
        isComposing: true,
      })
      fireEvent.keyDown(field, { key: "Enter", metaKey: true, keyCode: 229 })
      fireEvent.keyDown(field, { key: "Process", metaKey: true })
    }
    expect(globalShortcut).not.toHaveBeenCalled()
  } finally {
    document.removeEventListener("keydown", globalShortcut)
  }
  expect(call).not.toHaveBeenCalledWith("todos.create", expect.anything())
  responses["todos.list"] = [task]
  fireEvent.keyDown(prompt, { key: "Enter", metaKey: true })
  await screen.findByText(task.title)
  expect(call).toHaveBeenCalledWith(
    "todos.create",
    expect.objectContaining({
      title: task.title,
      prompt: task.prompt,
      workspaceId: task.workspaceId,
      agentProfileId: task.agentProfileId,
      isolation: task.isolation,
      priority: task.priority,
    }),
  )
})

it("edits title and priority without changing workspace or status", async () => {
  const { call, responses } = await fixture([review])
  fireEvent.click(screen.getByText(task.title))
  fireEvent.click(
    within(screen.getByRole("dialog")).getByRole("button", { name: "Edit" }),
  )
  const editor = within(screen.getByRole("dialog"))
  const title = "Triage urgent issues"
  fireEvent.change(editor.getByRole("textbox", { name: "Title" }), {
    target: { value: title },
  })
  fireEvent.click(editor.getByRole("combobox", { name: "Priority" }))
  fireEvent.click(screen.getByRole("option", { name: "High" }))
  responses["todos.list"] = [{ ...review, title, priority: "high" }]
  fireEvent.click(editor.getByRole("button", { name: "Save" }))
  await within(column("IN REVIEW")).findByText(title)
  expect(call).toHaveBeenCalledWith("todos.update", {
    id: task.id,
    patch: {
      title,
      priority: "high",
      prompt: task.prompt,
      agentProfileId: task.agentProfileId,
      isolation: task.isolation,
    },
  })
})

it("opens the linked thread from task details", async () => {
  const { openThread } = await fixture([review])
  fireEvent.click(screen.getByText(task.title))
  const dialog = within(screen.getByRole("dialog"))
  dialog.getByText(task.prompt)
  fireEvent.click(dialog.getByRole("button", { name: /open thread/i }))
  await waitFor(() =>
    expect(openThread).toHaveBeenCalledWith(thread.channelId, thread.threadId),
  )
})

it("requires an in-app confirmation before deleting", async () => {
  const confirm = vi.spyOn(window, "confirm").mockReturnValue(false)
  const { call, responses } = await fixture()
  fireEvent.click(screen.getByText(task.title))
  const detail = within(screen.getByRole("dialog"))
  fireEvent.click(detail.getByRole("button", { name: "Delete" }))
  expect(call).not.toHaveBeenCalledWith("todos.delete", { id: task.id })
  responses["todos.list"] = []
  const confirmation = within(screen.getByRole("dialog"))
  fireEvent.click(confirmation.getByRole("button", { name: "Delete" }))
  await screen.findByText("No tasks yet")
  expect(call).toHaveBeenCalledWith("todos.delete", { id: task.id })
  expect(confirm).not.toHaveBeenCalled()
})

it("changes auto-run without overriding the concurrency limit", async () => {
  const { call, responses } = await fixture()
  responses["todos.queueConfig"] = { autoRun: true, maxConcurrent: 2 }
  fireEvent.click(
    screen.getByRole("switch", { name: "Auto-run", checked: false }),
  )
  await screen.findByRole("switch", { checked: true })
  expect(call).toHaveBeenCalledWith("todos.queueConfig", { autoRun: true })
})

it("sorts within lanes and counts active workspace, priority and agent filters", async () => {
  await fixture([
    task,
    {
      ...task,
      id: "urgent",
      priority: "high",
      title: "Release",
      createdAt: "2026-11-01T12:00:00Z",
      updatedAt: "2026-12-02T12:00:00Z",
    },
    { ...task, id: "remote", title: "Other workspace", workspaceId: "other" },
    {
      ...task,
      id: "unassigned",
      title: "Unassigned",
      agentProfileId: undefined,
    },
  ])
  function select(name: string, choice: string) {
    fireEvent.click(screen.getByRole("combobox", { name }))
    fireEvent.click(screen.getByRole("option", { name: choice }))
  }
  const first = () => within(column("TODO")).getAllByRole("article")[0]
  within(first()).getByText("Release")
  select("Sort by", "Newest")
  within(first()).getByText(task.title)
  select("Sort by", "Updated")
  within(first()).getByText("Release")
  fireEvent.click(screen.getByRole("button", { name: "Filter" }))
  select("Workspace", "Example")
  expect(screen.queryByText("Other workspace")).toBeNull()
  select("Agent", "Casey")
  expect(screen.queryByText("Unassigned")).toBeNull()
  select("Priority", "Normal")
  screen.getByRole("button", { name: /Filter\s*3/ })
  screen.getByRole("tab", { name: /All tasks\s*1/ })
  within(first()).getByText(task.title)
  expect(screen.queryByText("Release")).toBeNull()
})
