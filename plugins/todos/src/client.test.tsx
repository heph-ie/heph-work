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
  assigneeKind: "agent",
  createdByKind: "human",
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
    activeWorkspaceId: "home",
    workspaces: [
      {
        kind: "bot_home",
        id: "home",
        name: "Private home",
        rootPath: "/bots/lead",
      },
      { id: "project", name: "Example", rootPath: "/example" },
      { id: "other", name: "Research", rootPath: "/research" },
    ],
    agents: [
      {
        id: "engine:claude-code",
        kind: "engine",
        name: "Claude Code",
        providerId: "claude-code",
      },
      {
        id: "engine-project-claude-code.ask",
        kind: "engine",
        name: "Claude Code",
        providerId: "claude-code",
        workspaceId: "project",
      },
      { id: "agent", kind: "role", workspaceId: "project", name: "Casey" },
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
    "acp.probePresets": [],
    "todos.list": rows,
    "todos.listNotes": [],
    "todos.create": task,
    "todos.start": { ...task, ...thread, status: "running" },
    "todos.update": { ...task, ...thread, status: "done" },
  }
  const call = vi.fn(
    async (method: string, _params?: unknown) => responses[method],
  )
  const openThread = vi.fn()
  const openTab = vi.fn()
  const show = vi.fn()
  const subscribe = () => () => {}
  type Subscription = Parameters<HephClientContext["events"]["subscribe"]>
  const subscriptions = new Set<Subscription>()
  const events: HephClientContext["events"] = {
    subscribe(...args) {
      subscriptions.add(args)
      return () => {
        subscriptions.delete(args)
      }
    },
  }
  const actions = new Map<string, (payload: unknown) => unknown>()
  await register({
    ui: {
      agentAvatar: (agent: { kind: string; providerId: string }) => (
        <span
          aria-hidden
          data-avatar-kind={agent.kind}
          data-provider={agent.providerId}
        />
      ),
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
    events,
    nav: { openThread },
    inspector: { openTab },
    actions: { invoke: vi.fn(), register: actions.set.bind(actions) },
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
  return {
    subscriptions,
    actions,
    slots,
    responses,
    call,
    openThread,
    openTab,
    show,
  }
}

it("refreshes the board and matching notes immediately and converges on reconnect", async () => {
  const { subscriptions, responses, call, actions } = await fixture()
  await act(async () => {
    fireEvent.click(screen.getByText(task.title))
  })
  const notify = async (entityId: string) =>
    act(async () => {
      for (const [listener] of subscriptions)
        listener({
          type: "work_todo.changed",
          workspaceId: task.workspaceId,
          id: "event",
          seq: 1,
          createdAt: task.createdAt,
          payload: { entityId },
        })
    })
  const input = screen.getByRole("textbox", { name: "Add a note" })
  input.focus()
  fireEvent.change(input, { target: { value: "Draft" } })
  call.mockClear()
  await notify("another")
  expect(call).toHaveBeenCalledWith("todos.list", {})
  expect(call).not.toHaveBeenCalledWith("todos.listNotes", expect.anything())
  responses["todos.listNotes"] = [
    {
      id: "note",
      body: "Remote note",
      createdAt: task.createdAt,
      authorKind: "human",
    },
  ]
  await notify(task.id)
  screen.getByText("Remote note")
  await act(async () => {
    actions.get("todos.openDetail")?.(task.id)
  })
  expect(screen.getByDisplayValue("Draft")).toBe(input)
  expect(document.activeElement).toBe(input)
  responses["todos.list"] = [
    task,
    { ...task, id: "offline", title: "Added offline" },
  ]
  responses["todos.listNotes"] = []
  await act(async () => {
    for (const [, resync] of subscriptions) resync?.()
  })
  screen.getByText("Added offline")
  expect(screen.queryByText("Remote note")).toBeNull()
  expect(screen.getByDisplayValue("Draft")).toBe(input)
  expect(document.activeElement).toBe(input)
})

it("locks only the task being mutated and releases each task independently", async () => {
  const other = { ...task, id: "second", title: "Second" }
  const { call, responses } = await fixture([task, other])
  const first = Promise.withResolvers<void>()
  const second = Promise.withResolvers<void>()
  const [runA, runB] = screen.getAllByRole<HTMLButtonElement>("button", {
    name: "Run",
  })
  responses["todos.start"] = first.promise
  fireEvent.click(runA)
  expect(runA.disabled).toBe(true)
  expect(runB.disabled).toBe(false)
  responses["todos.start"] = second.promise
  fireEvent.click(runB)
  expect(call).toHaveBeenCalledWith("todos.start", { id: other.id })
  expect(runB.disabled).toBe(true)
  await act(async () => second.resolve())
  expect(runB.disabled).toBe(false)
  expect(runA.disabled).toBe(true)
  await act(async () => first.resolve())
  expect(runA.disabled).toBe(false)
})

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
  select("Assignee", "Casey")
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
      assigneeKind: "agent",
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
      assigneeKind: "agent",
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

it.each(["human", "unassigned"] as const)(
  "moves %s cards without launching a turn",
  async (assigneeKind) => {
    const manual = {
      ...task,
      id: "manual",
      title: "Plan",
      prompt: "",
      agentProfileId: undefined,
      assigneeKind,
      sourceChannelId: "source",
      sourceThreadId: "origin",
      createdByKind: "agent" as const,
      createdByAgentId: "agent",
    }
    const { call, openThread } = await fixture([task, manual])
    fireEvent.click(
      screen.getByText(assigneeKind === "human" ? "Mine" : "Unassigned"),
    )
    expect(screen.queryByText(task.title)).toBeNull()
    const card = screen.getByRole("article")
    expect(card.querySelector("p")).toBeNull()
    within(card).getByText("by Casey")
    expect(within(card).queryByRole("button", { name: "Run" })).toBeNull()
    fireEvent.click(within(card).getByRole("button", { name: "Open thread" }))
    await waitFor(() =>
      expect(openThread).toHaveBeenCalledWith("source", "origin"),
    )
    fireEvent.dragStart(card, { dataTransfer: { setData: vi.fn() } })
    fireEvent.drop(column("IN PROGRESS"))
    await waitFor(() =>
      expect(call).toHaveBeenCalledWith("todos.update", {
        id: "manual",
        patch: { status: "running" },
      }),
    )
    expect(call).not.toHaveBeenCalledWith("todos.start", expect.anything())
    fireEvent.click(screen.getByText("Agents"))
    screen.getByText(task.title)
  },
)

it("opens a chat draft with provenance and allows a title-only task", async () => {
  const { actions, call } = await fixture([])
  const draft = {
    title: "From chat",
    prompt: "Details",
    workspaceId: "other",
    sourceChannelId: "source",
    sourceThreadId: "origin",
  }
  await act(async () => {
    actions.get("todos.openCreateModal")?.(draft)
  })
  screen.getByDisplayValue(draft.title)
  fireEvent.change(screen.getByDisplayValue(draft.prompt), {
    target: { value: "" },
  })
  expect(screen.queryByRole("switch", { name: "Worktree" })).toBeNull()
  select("Assignee", "Me")
  fireEvent.click(screen.getByRole("button", { name: /^Create task/ }))
  await waitFor(() =>
    expect(call).toHaveBeenCalledWith(
      "todos.create",
      expect.objectContaining({ ...draft, prompt: "", assigneeKind: "human" }),
    ),
  )
})

it("retains Me across projects and clears the previous project's agent", async () => {
  await fixture([])
  fireEvent.click(screen.getByText("New task"))
  select("Assignee", "Me")
  select("Project", "Research")
  const assignee = screen.getByRole("combobox", { name: "Assignee" })
  expect(assignee.textContent).toBe("Me")
  select("Assignee", "Morgan")
  screen.getByRole("switch", { name: "Worktree" })
  select("Project", "Example")
  expect(assignee.textContent).toBe("Unassigned")
  expect(screen.queryByRole("switch", { name: "Worktree" })).toBeNull()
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
      title: "No owner",
      assigneeKind: "unassigned",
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
  expect(screen.queryByText("No owner")).toBeNull()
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
    select("Assignee", "Casey")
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
  fireEvent.click(editor.getByRole("combobox", { name: "Assignee" }))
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
    assigneeKind: "agent",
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
  select("Assignee", "Casey")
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

it("loads delivery stats on demand, confirms a merge and opens the bound diff", async () => {
  const worktreeId = "tree"
  const worktreePath = "/example/feature"
  const { call, responses, openTab } = await fixture([
    { ...review, worktreeId },
  ])
  responses["worktree.status"] = {
    isGit: true,
    activeTurns: 0,
    dirty: false,
    branch: "feature",
    path: worktreePath,
  }
  responses["worktree.diff"] = {
    sourceSha: "child",
    targetBranch: "main",
    targetSha: "base",
    diff: "diff --git a/f b/f\n--- a/f\n+++ b/f\n@@ -1 +1,2 @@\n-old\n+new\n+more",
  }
  responses["worktree.merge"] = { ok: true }
  expect(call).not.toHaveBeenCalledWith("worktree.status", { worktreeId })
  fireEvent.click(screen.getByText(task.title))
  const dialog = within(screen.getByRole("dialog"))
  await dialog.findByText("+2 / -1 · 1 file")
  expect(call).toHaveBeenCalledWith("worktree.status", { worktreeId })
  expect(call).toHaveBeenCalledWith("worktree.diff", { worktreePath })
  fireEvent.click(dialog.getByText("Merge"))
  expect(call).not.toHaveBeenCalledWith("worktree.merge", expect.anything())
  fireEvent.click(dialog.getByText("Confirm merge"))
  await dialog.findByText("Merge")
  expect(call).toHaveBeenCalledWith("worktree.merge", {
    worktreePath,
    expectedSourceSha: "child",
    targetBranch: "main",
    expectedTargetSha: "base",
  })
  fireEvent.click(dialog.getByText("View Diff"))
  expect(openTab).toHaveBeenCalledWith("diff", {
    ...thread,
    workspaceId: task.workspaceId,
    worktreePath,
  })
})

it("shows notes, guards composition and transfers ownership without dropping the origin", async () => {
  const source = { sourceChannelId: "source", sourceThreadId: "origin" }
  const { call, responses, openThread } = await fixture([
    { ...review, ...source },
  ])
  const note = {
    id: "1",
    authorKind: "agent",
    authorLabel: "Casey",
    body: "Ready",
    createdAt: task.createdAt,
  }
  responses["todos.listNotes"] = [note]
  fireEvent.click(screen.getByText(task.title))
  const dialog = within(screen.getByRole("dialog"))
  await dialog.findByText("Ready")
  const input = dialog.getByRole("textbox", { name: "Add a note" })
  expect(input.getAttribute("placeholder")).toBe(
    "Add a progress note or review comment...",
  )
  dialog.getByRole("button", { name: "Post" })
  fireEvent.change(input, { target: { value: "  已阅 " } })
  for (const signal of [
    { isComposing: true },
    { keyCode: 229 },
    { key: "Process" },
  ])
    fireEvent.keyDown(input, { key: "Enter", ...signal })
  expect(call).not.toHaveBeenCalledWith("todos.addNote", expect.anything())
  responses["todos.listNotes"] = [
    note,
    { ...note, id: "2", authorKind: "human", body: "已阅" },
  ]
  fireEvent.keyDown(input, { key: "Enter", metaKey: true })
  await dialog.findByText("已阅")
  expect(call).toHaveBeenCalledWith("todos.addNote", {
    todoId: task.id,
    body: "已阅",
  })
  responses["todos.list"] = [
    { ...review, ...source, assigneeKind: "human", agentProfileId: undefined },
  ]
  select("Assignee", "Me")
  await waitFor(() => expect(dialog.queryByText("Run")).toBeNull())
  expect(call).toHaveBeenCalledWith("todos.update", {
    id: task.id,
    patch: { assigneeKind: "human", agentProfileId: null },
  })
  dialog.getByText("Open thread")
  fireEvent.click(dialog.getByText("From thread"))
  await waitFor(() =>
    expect(openThread).toHaveBeenCalledWith("source", "origin"),
  )
})

it("requests a follow-up and locks assignment until the turn settles", async () => {
  const { call, responses } = await fixture([review])
  fireEvent.click(screen.getByText(task.title))
  const dialog = within(screen.getByRole("dialog"))
  const input = dialog.getByRole("textbox", { name: "Request changes" })
  fireEvent.change(input, { target: { value: "Fix tests" } })
  responses["todos.list"] = [{ ...review, status: "running" }]
  fireEvent.keyDown(input, { key: "Enter" })
  await waitFor(() => expect(dialog.queryByText("Request changes")).toBeNull())
  expect(call).toHaveBeenCalledWith("todos.requestChanges", {
    id: task.id,
    body: "Fix tests",
  })
  expect(
    dialog.getByRole("combobox", { name: "Assignee" }).hasAttribute("disabled"),
  ).toBe(true)
  expect(dialog.queryByText("Mark done")).toBeNull()
})

it("pins the reviewed merge through polling and refreshes a stale review", async () => {
  const worktreePath = "/example/feature"
  const { call, responses } = await fixture([{ ...review, worktreeId: "tree" }])
  responses["worktree.status"] = {
    isGit: true,
    activeTurns: 0,
    dirty: false,
    branch: "feature",
    path: worktreePath,
  }
  responses["worktree.diff"] = {
    diff: "diff --git a/f b/f",
    sourceSha: "reviewed",
    targetBranch: "main",
    targetSha: "base",
  }
  responses["worktree.merge"] = { ok: false, code: "STALE_REVIEW" }
  vi.useFakeTimers()
  try {
    await act(async () => {
      fireEvent.click(screen.getByText(task.title))
    })
    const dialog = within(screen.getByRole("dialog"))
    fireEvent.click(dialog.getByText("Merge"))
    responses["worktree.diff"] = {
      diff: "",
      sourceSha: "new",
      targetBranch: "next",
      targetSha: "new-base",
    }
    await act(async () => {
      await vi.advanceTimersByTimeAsync(60_000)
    })
    expect(call.mock.calls.filter(([m]) => m === "worktree.diff")).toHaveLength(
      2,
    )
    dialog.getByText("Merge feature into main?")
    dialog.getByText("+0 / -0 · 1 file")
    await act(async () => {
      fireEvent.click(dialog.getByText("Confirm merge"))
    })
    expect(call).toHaveBeenCalledWith("worktree.merge", {
      worktreePath,
      expectedSourceSha: "reviewed",
      targetBranch: "main",
      expectedTargetSha: "base",
    })
    dialog.getByText(/Review the refreshed diff/)
    dialog.getByText("+0 / -0 · 0 files")
    expect(call.mock.calls.filter(([m]) => m === "worktree.diff")).toHaveLength(
      3,
    )
    fireEvent.click(dialog.getByText("Merge"))
    responses["worktree.merge"] = { ok: false, staleReview: true }
    dialog.getByText("Merge feature into next?")
    await act(async () => {
      fireEvent.click(dialog.getByText("Confirm merge"))
    })
    expect(call).toHaveBeenCalledWith("worktree.merge", {
      worktreePath,
      expectedSourceSha: "new",
      targetBranch: "next",
      expectedTargetSha: "new-base",
    })
    dialog.getByText(/Review the refreshed diff/)
  } finally {
    vi.useRealTimers()
  }
})

it.each(["resolve", "reject"] as const)(
  "keeps a replacement editor open when a previous delete settles (%s)",
  async (outcome) => {
    const { actions, responses, call } = await fixture()
    const request = Promise.withResolvers<void>()
    responses["todos.delete"] = request.promise
    fireEvent.click(screen.getByText(task.title))
    const remove = () =>
      fireEvent.click(
        within(screen.getByRole("dialog")).getByRole("button", {
          name: "Delete",
        }),
      )
    remove()
    remove()
    expect(call).toHaveBeenCalledWith("todos.delete", { id: task.id })
    fireEvent.click(screen.getByRole("button", { name: "Cancel" }))
    await act(async () => {
      actions.get("todos.openCreateModal")?.({ title: "Replacement" })
    })
    const replacement = screen.getByDisplayValue("Replacement")
    await act(async () => {
      if (outcome === "reject") request.reject(new Error("Delete failed"))
      else request.resolve()
    })
    expect(screen.getByDisplayValue("Replacement")).toBe(replacement)
    expect(within(screen.getByRole("dialog")).queryByRole("alert")).toBeNull()
  },
)

it("assigns a task to an engine directly from the editor or detail dialog", async () => {
  const { call, responses } = await fixture()
  responses["acp.probePresets"] = [
    { id: "claude-code", label: "Claude Code", available: true },
  ]
  responses["agent.ensureEngine"] = { id: "engine:claude-code" }
  const choose = async () => {
    fireEvent.click(screen.getByRole("combobox", { name: "Assignee" }))
    const engine = await screen.findByRole("option", { name: "Claude Code" })
    expect(
      engine.querySelector(
        '[data-avatar-kind="engine"][data-provider="claude-code"]',
      ),
    ).toBeTruthy()
    expect(
      screen
        .getByRole("option", { name: "Casey" })
        .querySelector('[data-avatar-kind="role"]'),
    ).toBeTruthy()
    fireEvent.click(engine)
  }
  fireEvent.click(screen.getByText(task.title))
  await choose()
  const assignment = {
    assigneeKind: "agent",
    agentProfileId: "engine:claude-code",
  }
  await waitFor(() =>
    expect(call).toHaveBeenCalledWith("todos.update", {
      id: task.id,
      patch: assignment,
    }),
  )
  fireEvent.click(
    within(screen.getByRole("dialog")).getByRole("button", { name: "Edit" }),
  )
  await choose()
  fireEvent.click(
    within(screen.getByRole("dialog")).getByRole("button", { name: "Save" }),
  )
  await waitFor(() =>
    expect(call).toHaveBeenCalledWith("todos.update", {
      id: task.id,
      patch: expect.objectContaining({ ...assignment, title: task.title }),
    }),
  )
  expect(
    call.mock.calls.filter(([method]) => method === "agent.ensureEngine"),
  ).toEqual(
    Array(2).fill(["agent.ensureEngine", { providerId: "claude-code" }]),
  )
})

it("excludes Bot Homes from project choices even when Home is active", async () => {
  await fixture([])
  fireEvent.click(screen.getAllByRole("button", { name: "New task" })[0])
  const picker = within(screen.getByRole("dialog")).getByRole("combobox", {
    name: "Project",
  })
  expect(picker.textContent).toContain("Example")
  fireEvent.click(picker)
  expect(screen.getByRole("option", { name: "Example" })).toBeTruthy()
  expect(screen.queryByRole("option", { name: "Private home" })).toBeNull()
})

it("opens the assigned task by id from Bot Home", async () => {
  const { actions } = await fixture()
  await act(async () => {
    actions.get("todos.openDetail")?.(task.id)
  })
  expect(within(screen.getByRole("dialog")).getByText(task.prompt)).toBeTruthy()
})
