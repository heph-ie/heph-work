// @vitest-environment jsdom
import type {
  ClientCommandSpec,
  HephClientContext,
  MainViewSpec,
  SidebarItemSpec,
} from "@heph/plugin-sdk/client"
import { act, fireEvent, screen, waitFor, within } from "@testing-library/react"
import * as react from "react"
import * as reactDOMClient from "react-dom/client"
import { afterEach, expect, it, vi } from "vitest"
import register from "./client.js"

const target = { workspaceId: "project", agentProfileId: "agent" }
const thread = { channelId: "channel", threadId: "thread" }
const task = {
  ...target,
  id: "todo",
  title: "Triage",
  prompt: "Check issues",
  isolation: "worktree",
  priority: "normal",
  status: "backlog",
}
const automation = {
  ...target,
  id: "daily",
  name: "Daily report",
  prompt: "Write a report",
  isolation: "worktree",
  scheduleKind: "manual",
  enabled: true,
}
let dispose: (() => void) | undefined
afterEach(async () => {
  await act(async () => dispose?.())
  dispose = undefined
  vi.restoreAllMocks()
})

async function fixture(view: "tasks" | "schedules", locale = "en") {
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
    "todos.list": [],
    "todos.queueConfig": { autoRun: false, maxConcurrent: 2 },
    "todos.create": task,
    "todos.start": { ...task, ...thread, status: "running" },
    "todos.update": { ...task, ...thread, status: "done" },
    "automations.list": [],
    "automations.create": automation,
    "automations.update": { ...automation, enabled: false },
    "automations.runNow": { id: "run", ...thread, status: "running" },
  }
  const call = vi.fn(
    async (method: string, _params?: unknown) => responses[method],
  )
  const invoke = vi.fn()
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
    actions: { invoke },
    toast: { show: vi.fn() },
    rpc: { call },
  } as unknown as HephClientContext)
  async function mount() {
    const spec = slots.mainView.find(
      (item) => item.id === `heph.automations.${view}`,
    )
    if (!spec) throw new Error("Missing main view")
    const container = document.body.appendChild(document.createElement("div"))
    await act(async () => {
      const unmount = spec.mount(container)
      dispose = () => {
        unmount?.()
        container.remove()
      }
    })
  }
  return { slots, mount, responses, call, invoke, openThread }
}
function click(name: string) {
  fireEvent.click(screen.getByRole("button", { name }))
}
function fill(label: string, value: string) {
  const field = screen.getByRole("textbox", { name: label })
  fireEvent.change(field, { target: { value } })
  return field
}

it("registers both ordered views and three commands", async () => {
  const { slots } = await fixture("tasks")
  expect(slots.sidebarItem).toEqual(
    expect.arrayContaining([
      expect.objectContaining({
        mainViewId: "heph.automations.tasks",
        order: 20,
      }),
      expect.objectContaining({
        mainViewId: "heph.automations.schedules",
        order: 21,
      }),
    ]),
  )
  expect(slots.command).toHaveLength(3)
  expect(new Set(slots.command.map((entry) => entry.id)).size).toBe(3)
})

it("creates and starts a worktree task, guarding IME keystrokes in both fields", async () => {
  const { mount, call, responses } = await fixture("tasks")
  await mount()
  click("New task")
  const fields = [fill("Title", task.title), fill("Prompt", task.prompt)]
  const listener = vi.fn()
  document.addEventListener("keydown", listener)
  try {
    for (const field of fields) {
      fireEvent.keyDown(field, { key: "Enter", isComposing: true })
      fireEvent.keyDown(field, { key: "Enter", keyCode: 229 })
      fireEvent.keyDown(field, { key: "Process" })
    }
    expect(listener).not.toHaveBeenCalled()
    expect(call).not.toHaveBeenCalledWith("todos.create", expect.anything())
  } finally {
    document.removeEventListener("keydown", listener)
  }
  responses["todos.list"] = [task]
  click("Create")
  await screen.findByText(task.title)
  expect(call).toHaveBeenCalledWith(
    "todos.create",
    expect.objectContaining({
      ...target,
      title: task.title,
      prompt: task.prompt,
      isolation: "worktree",
      priority: "normal",
    }),
  )
  responses["todos.list"] = [responses["todos.start"]]
  click("Run")
  await screen.findByRole("button", { name: "Open thread" })
  expect(call).toHaveBeenCalledWith("todos.start", { id: task.id })
  expect(screen.queryByRole("button", { name: "Run" })).toBeNull()
})

it("opens a review thread, marks it done and requires dialog confirmation to delete", async () => {
  const confirm = vi.spyOn(window, "confirm").mockReturnValue(false)
  const { mount, call, responses, openThread, invoke } = await fixture("tasks")
  responses["todos.list"] = [{ ...task, ...thread, status: "review" }]
  await mount()
  click("Open thread")
  await waitFor(() =>
    expect(openThread).toHaveBeenCalledWith("channel", "thread"),
  )
  expect(invoke).toHaveBeenCalledWith("workbench.hydrate")
  responses["todos.list"] = [responses["todos.update"]]
  click("Mark done")
  await waitFor(() =>
    expect(screen.queryByRole("button", { name: "Mark done" })).toBeNull(),
  )
  expect(call).toHaveBeenCalledWith("todos.update", {
    id: task.id,
    patch: expect.objectContaining({ status: "done" }),
  })
  click("Delete")
  const dialog = screen.getByRole("dialog")
  expect(call).not.toHaveBeenCalledWith("todos.delete", { id: task.id })
  responses["todos.list"] = []
  fireEvent.click(within(dialog).getByRole("button", { name: "Delete" }))
  await waitFor(() => expect(screen.queryByText(task.title)).toBeNull())
  expect(call).toHaveBeenCalledWith("todos.delete", { id: task.id })
  expect(confirm).not.toHaveBeenCalled()
})

it("creates a manual automation, disables it and runs it on demand", async () => {
  const { mount, call, responses } = await fixture("schedules")
  await mount()
  click("New automation")
  fill("Name", automation.name)
  fill("Prompt", automation.prompt)
  responses["automations.list"] = [automation]
  click("Create")
  await screen.findByText(automation.name)
  expect(call).toHaveBeenCalledWith(
    "automations.create",
    expect.objectContaining({
      ...target,
      name: automation.name,
      prompt: automation.prompt,
      scheduleKind: "manual",
      enabled: true,
    }),
  )
  responses["automations.list"] = [responses["automations.update"]]
  fireEvent.click(screen.getByRole("switch", { checked: true }))
  await screen.findByRole("switch", { checked: false })
  expect(call).toHaveBeenCalledWith("automations.update", {
    id: automation.id,
    patch: { enabled: false },
  })
  click("Run now")
  await waitFor(() =>
    expect(call).toHaveBeenCalledWith("automations.runNow", {
      id: automation.id,
    }),
  )
})

it("shows skipped prechecks and navigates to completed runs in history", async () => {
  const { mount, call, responses, openThread } = await fixture("schedules")
  responses["automations.list"] = [automation]
  const run = { automationId: automation.id, startedAt: "2026-12-01T12:00:00Z" }
  responses["automations.listRuns"] = [
    {
      ...run,
      id: "skip",
      status: "skipped_precheck",
      error: "No changes",
      trigger: "schedule",
    },
    { ...run, id: "ok", status: "completed", trigger: "manual", ...thread },
  ]
  await mount()
  click("History")
  await screen.findByText("No changes")
  expect(call).toHaveBeenCalledWith(
    "automations.listRuns",
    expect.objectContaining({ automationId: automation.id }),
  )
  click("Open thread")
  await waitFor(() =>
    expect(openThread).toHaveBeenCalledWith("channel", "thread"),
  )
})

it("saves auto-run without overriding the concurrency limit", async () => {
  const { mount, call, responses } = await fixture("tasks")
  await mount()
  responses["todos.queueConfig"] = { autoRun: true, maxConcurrent: 2 }
  fireEvent.click(
    screen.getByRole("switch", { name: "Auto-run", checked: false }),
  )
  await screen.findByRole("switch", { checked: true })
  expect(call).toHaveBeenCalledWith("todos.queueConfig", { autoRun: true })
})

it("edits an automation using the hourly schedule preset", async () => {
  const { mount, responses, call } = await fixture("schedules")
  responses["automations.list"] = [automation]
  await mount()
  click("Edit")
  fireEvent.click(screen.getByRole("combobox", { name: "Schedule" }))
  fireEvent.click(screen.getByRole("option", { name: "Hourly" }))
  click("Save")
  await waitFor(() =>
    expect(call).toHaveBeenCalledWith("automations.update", {
      id: automation.id,
      patch: expect.objectContaining({
        scheduleKind: "cron",
        cronExpr: "0 * * * *",
      }),
    }),
  )
})

it("opens the task editor from the Chinese palette before the view has mounted", async () => {
  const { slots, mount } = await fixture("tasks", "zh-CN")
  const button = document.createElement("button")
  const navigate = vi.fn()
  button.addEventListener("click", navigate)
  const item = slots.sidebarItem.find((entry) => entry.getLabel?.() === "任务")
  const command = slots.command.find((entry) => entry.label === "新建任务")
  expect(command).toBeDefined()
  await act(async () => {
    const unmount = item?.iconMount?.(button)
    try {
      await command?.run()
      expect(navigate).toHaveBeenCalledOnce()
    } finally {
      unmount?.()
    }
  })
  await mount()
  screen.getByRole("dialog", { name: "新建任务" })
})

it("filters the task list by status and retries failed tasks", async () => {
  const { mount, responses, call } = await fixture("tasks")
  const failed = {
    ...task,
    id: "retry",
    status: "failed",
    title: "Update docs",
  }
  responses["todos.list"] = [task, failed]
  await mount()
  click("Backlog")
  screen.getByText(task.title)
  expect(screen.queryByText(failed.title)).toBeNull()
  click("All")
  const row = screen.getByText(failed.title).closest("article")
  if (!row) throw new Error("Missing failed task")
  fireEvent.click(within(row).getByRole("button", { name: "Run" }))
  await waitFor(() =>
    expect(call).toHaveBeenCalledWith("todos.start", { id: "retry" }),
  )
})
