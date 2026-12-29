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
    workspaces: [
      { id: "project", name: "Example", rootPath: "/example" },
      { id: "other", name: "Research", rootPath: "/research" },
    ],
    agents: [
      { id: "agent", workspaceId: "project", name: "Casey" },
      {
        id: "retired",
        workspaceId: "other",
        name: "Retired",
        archivedAt: "2026-12-01T12:00:00Z",
      },
      { id: "lead", workspaceId: "other", name: "Alex" },
      { id: "peer", workspaceId: "other", name: "Morgan" },
    ],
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
  const show = vi.fn()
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
    toast: { show },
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
  return { slots, responses, call, openThread, show }
}

function select(name: string, choice: string) {
  fireEvent.click(screen.getByRole("combobox", { name }))
  fireEvent.click(screen.getByRole("option", { name: choice }))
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
  screen.getByRole("dialog", { name: /创建任务/ })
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
  expect(screen.getAllByRole("button", { name: /^Add task to / })).toHaveLength(
    4,
  )
  fireEvent.click(screen.getAllByRole("button", { name: "New task" })[0])
  const dialog = within(screen.getByRole("dialog"))
  const title = dialog.getByRole("textbox", { name: "Title" })
  const prompt = dialog.getByRole("textbox", { name: "Description" })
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
      status: "backlog",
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
  expect(editor.queryByRole("switch", { name: "Create another" })).toBeNull()
  expect(
    editor.getByRole("combobox", { name: "Project" }).hasAttribute("disabled"),
  ).toBe(true)
  const title = "Triage urgent issues"
  fireEvent.change(editor.getByRole("textbox", { name: "Title" }), {
    target: { value: title },
  })
  fireEvent.click(editor.getByRole("combobox", { name: "Priority" }))
  fireEvent.click(screen.getByRole("option", { name: "High priority" }))
  responses["todos.list"] = [{ ...review, title, priority: "high" }]
  fireEvent.click(editor.getByRole("button", { name: /^Save/ }))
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
  await waitFor(() => expect(screen.queryByRole("article")).toBeNull())
  fireEvent.click(screen.getByRole("tab", { name: "List" }))
  screen.getByText("No tasks yet")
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

it("keeps board, editor, details and list separate from terminal classes", async () => {
  await fixture()
  function checkNamespace() {
    expect(document.querySelector('[class^="ht-"], [class*=" ht-"]')).toBeNull()
  }
  const page = document.querySelector(".htd-page")
  for (const name of ["tools", "tabs", "board", "add-card"]) {
    expect(page?.querySelector(`.htd-${name}`)).toBeTruthy()
  }
  fireEvent.click(screen.getByRole("button", { name: "New task" }))
  checkNamespace()
  fireEvent.click(screen.getByRole("button", { name: "Cancel" }))
  fireEvent.click(screen.getByRole("tab", { name: "List" }))
  expect(page?.querySelector(".htd-list")).toBeTruthy()
  fireEvent.click(screen.getByText(task.title))
  checkNamespace()
})

it.each([
  ["Todo", "backlog"],
  ["In Progress", "running"],
  ["In Review", "review"],
  ["Done", "done"],
] as const)(
  "quick-add targets %s and starts only requested runs",
  async (label, status) => {
    const { call, responses } = await fixture([])
    responses["todos.create"] = { ...task, id: "new-id" }
    const lane = column(label.toUpperCase())
    fireEvent.click(
      within(lane).getByRole("button", {
        name: `Add task to ${label.toUpperCase()}`,
      }),
    )
    const dialog = within(screen.getByRole("dialog", { name: /Create task/ }))
    dialog.getByText(`Goes to the ${label} column`)
    expect(dialog.getByRole("combobox", { name: "Status" }).textContent).toBe(
      label,
    )
    fireEvent.change(dialog.getByRole("textbox", { name: "Title" }), {
      target: { value: task.title },
    })
    fireEvent.change(dialog.getByRole("textbox", { name: "Description" }), {
      target: { value: task.prompt },
    })
    fireEvent.click(dialog.getByRole("button", { name: /^Create task/ }))
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull())
    const writes = call.mock.calls.filter(
      ([method]) => method === "todos.create" || method === "todos.start",
    )
    expect(writes).toEqual([
      [
        "todos.create",
        expect.objectContaining({
          status: status === "running" ? "backlog" : status,
        }),
      ],
      ...(status === "running" ? [["todos.start", { id: "new-id" }]] : []),
    ])
  },
)

it("updates the destination and keeps metadata for another task in the split editor", async () => {
  const { call, responses } = await fixture([])
  fireEvent.click(screen.getByRole("button", { name: "New task" }))
  const modal = screen.getByRole("dialog")
  const editor = within(modal)
  const title = editor.getByRole<HTMLInputElement>("textbox", { name: "Title" })
  const prompt = editor.getByRole<HTMLTextAreaElement>("textbox", {
    name: "Description",
  })
  expect(title.closest(".htd-editor-main")).toBeTruthy()
  expect(prompt.closest(".htd-editor-main")).toBeTruthy()
  expect(
    editor
      .getByRole("combobox", { name: "Status" })
      .closest(".htd-editor-rail"),
  ).toBeTruthy()
  select("Status", "In Review")
  editor.getByText("Goes to the In Review column")
  select("Project", "Research")
  fireEvent.click(editor.getByRole("combobox", { name: "Agent" }))
  expect(screen.queryByRole("option", { name: "Casey" })).toBeNull()
  expect(screen.queryByRole("option", { name: "Retired" })).toBeNull()
  fireEvent.click(screen.getByRole("option", { name: "Morgan" }))
  select("Priority", "High priority")
  fireEvent.click(
    editor.getByRole("switch", { name: "Worktree", checked: true }),
  )
  fireEvent.click(
    editor.getByRole("switch", { name: "Create another", checked: false }),
  )
  fireEvent.change(title, { target: { value: task.title } })
  fireEvent.change(prompt, { target: { value: task.prompt } })
  responses["todos.list"] = [review]
  fireEvent.keyDown(prompt, { key: "Enter", ctrlKey: true })
  await within(column("IN REVIEW")).findByText(task.title)
  expect(screen.getByRole("dialog")).toBe(modal)
  expect(title.value).toBe("")
  expect(prompt.value).toBe("")
  await waitFor(() => expect(document.activeElement).toBe(title))
  fireEvent.click(
    editor.getByRole("switch", { name: "Create another", checked: true }),
  )
  fireEvent.change(title, { target: { value: "Next" } })
  fireEvent.change(prompt, { target: { value: "Follow up" } })
  fireEvent.click(editor.getByRole("button", { name: /^Create task/ }))
  await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull())
  const metadata = {
    workspaceId: "other",
    agentProfileId: "peer",
    priority: "high",
    status: "review",
    isolation: "shared",
  }
  expect(
    call.mock.calls.filter(([method]) => method === "todos.create"),
  ).toEqual([
    ["todos.create", { ...metadata, title: task.title, prompt: task.prompt }],
    ["todos.create", { ...metadata, title: "Next", prompt: "Follow up" }],
  ])
})

it("refreshes the committed task and reports a failed start without resubmitting", async () => {
  const { responses, call, show } = await fixture([])
  const failed = { ...task, status: "failed" }
  responses["todos.start"] = failed
  responses["todos.list"] = [failed]
  fireEvent.click(
    screen.getByRole("button", { name: "Add task to IN PROGRESS" }),
  )
  fireEvent.change(screen.getByRole("textbox", { name: "Title" }), {
    target: { value: task.title },
  })
  fireEvent.change(screen.getByRole("textbox", { name: "Description" }), {
    target: { value: task.prompt },
  })
  fireEvent.click(screen.getByRole("button", { name: /^Create task/ }))
  await within(column("IN REVIEW")).findByText(task.title)
  expect(show).toHaveBeenCalledWith(expect.objectContaining({ tone: "fail" }))
  expect(screen.queryByRole("dialog")).toBeNull()
  expect(
    call.mock.calls.filter(([method]) => method === "todos.create"),
  ).toHaveLength(1)
})
