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

async function fixture(locale = "en") {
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
      {
        id: "agent",
        kind: "role",
        workspaceId: "project",
        name: "Casey",
        providerId: "cli",
      },
    ],
  }
  const responses: Record<string, unknown> = {
    "acp.probePresets": [],
    "automations.capabilities": { canEnqueueTodo: false },
    "automations.previewNextRun": {
      valid: true,
      nextRunAt: "2030-01-01T09:00:00Z",
    },
    "automations.list": [],
    "automations.create": automation,
    "automations.update": { ...automation, enabled: false },
    "automations.runNow": { id: "run", ...thread, status: "running" },
  }
  const call = vi.fn(
    async (method: string, _params?: unknown) => responses[method],
  )
  const invoke = vi.fn()
  const actions = new Map<string, (payload: unknown) => unknown>()
  const openThread = vi.fn()
  const subscribe = () => () => {}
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
    events: { subscribe },
    nav: { openThread },
    actions: { invoke, register: actions.set.bind(actions) },
    toast: { show: vi.fn() },
    rpc: { call },
  } as unknown as HephClientContext)
  async function mount() {
    const spec = slots.mainView.find(
      (item) => item.id === "heph.automations.schedules",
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
  return { slots, mount, responses, call, invoke, openThread, actions }
}
function click(name: string) {
  fireEvent.click(screen.getByRole("button", { name }))
}
function fill(label: string, value: string) {
  const field = screen.getByRole("textbox", { name: label })
  fireEvent.change(field, { target: { value } })
  return field
}

function tab(name: string) {
  fireEvent.click(screen.getByRole("tab", { name }))
}

it("registers only the Automations sidebar, view and commands", async () => {
  const { slots } = await fixture()
  const id = "heph.automations.schedules"
  expect(slots.sidebarItem).toEqual([
    expect.objectContaining({ id, mainViewId: id, order: 21 }),
  ])
  expect(slots.mainView.map((v) => v.id)).toEqual([id])
  expect(slots.command.map((c) => c.id)).toEqual([`${id}.open`, `${id}.new`])
})

it("offers six starters and opens a prefilled split editor with live preview", async () => {
  const { mount, call, responses } = await fixture()
  responses["automations.capabilities"] = { canEnqueueTodo: true }
  await mount()
  expect(document.querySelectorAll(".ha-card")).toHaveLength(6)
  fireEvent.click(screen.getByRole("button", { name: /Flaky Test Sweep/ }))
  const dialog = screen.getByRole("dialog")
  expect(dialog.querySelector(".ha-editor > .ha-author")).toBeTruthy()
  expect(dialog.querySelector(".ha-editor > .ha-settings")).toBeTruthy()
  screen.getByDisplayValue("Flaky Test Sweep")
  screen.getByDisplayValue(/CI logs/)
  expect(screen.queryByText("Precheck command")).toBeNull()
  click("Advanced")
  screen.getByRole("textbox", { name: "Precheck command" })
  await screen.findByText(/Next run: .*·/)
  expect(call).toHaveBeenCalledWith(
    "automations.previewNextRun",
    expect.objectContaining({ cronExpr: "0 8 * * 1" }),
  )
  tab("Enqueue task")
  click("Create")
  await waitFor(() =>
    expect(call).toHaveBeenCalledWith(
      "automations.create",
      expect.objectContaining({
        action: "enqueue_todo",
        cronExpr: "0 8 * * 1",
      }),
    ),
  )
})

it.each([
  ["en", /Morning Brief/, /overnight progress/, "30 8 * * 1-5"],
  ["zh-CN", /每周项目体检/, /附上依据/, "0 16 * * 5"],
] as const)(
  "offers a localized Bot summary in %s",
  async (locale, name, prompt, cronExpr) => {
    const { mount, call } = await fixture(locale)
    await mount()
    fireEvent.click(screen.getByRole("button", { name }))
    screen.getByDisplayValue(prompt)
    await waitFor(() =>
      expect(call).toHaveBeenCalledWith(
        "automations.previewNextRun",
        expect.objectContaining({ cronExpr }),
      ),
    )
  },
)

it("applies a template in place and blocks invalid schedules", async () => {
  const { mount, responses } = await fixture()
  await mount()
  click("Blank automation")
  click("Templates")
  fireEvent.click(
    await screen.findByRole("menuitem", { name: "Dependency Health Check" }),
  )
  screen.getByDisplayValue("Dependency Health Check")
  screen.getByDisplayValue(/lockfiles/)
  await screen.findByText(/Next run: .*·/)
  expect(screen.queryByRole("tab", { name: "Enqueue task" })).toBeNull()
  responses["automations.previewNextRun"] = {
    valid: false,
    error: "Invalid cron expression",
  }
  fireEvent.change(screen.getByDisplayValue("0 10 * * 1"), {
    target: { value: "bad" },
  })
  await screen.findByRole("alert")
  expect(
    (screen.getByRole("button", { name: "Create" }) as HTMLButtonElement)
      .disabled,
  ).toBe(true)
})

it("guards title and prompt shortcuts during IME composition", async () => {
  const { mount, call } = await fixture()
  await mount()
  click("New automation")
  await screen.findByText("Casey")
  tab("Manual")
  const fields = [fill("Name", "测试"), fill("Prompt", "详情")]
  const listener = vi.fn()
  document.addEventListener("keydown", listener)
  try {
    for (const field of fields) {
      fireEvent.keyDown(field, {
        key: "Enter",
        metaKey: true,
        isComposing: true,
      })
      fireEvent.keyDown(field, { key: "Enter", metaKey: true, keyCode: 229 })
      fireEvent.keyDown(field, { key: "Process" })
    }
    expect(listener).not.toHaveBeenCalled()
    expect(call).not.toHaveBeenCalledWith(
      "automations.create",
      expect.anything(),
    )
  } finally {
    document.removeEventListener("keydown", listener)
  }

  fireEvent.keyDown(fields[1], { key: "Enter", metaKey: true })
  await waitFor(() =>
    expect(call).toHaveBeenCalledWith("automations.create", expect.anything()),
  )
})

it("filters paused rules and confirms deletion in a dialog", async () => {
  const { mount, responses, call } = await fixture()
  responses["automations.list"] = [
    automation,
    { ...automation, id: "paused", name: "Weekly", enabled: false },
  ]
  await mount()
  tab("Paused")
  expect(screen.queryByText(automation.name)).toBeNull()
  click("Delete")
  expect(call).not.toHaveBeenCalledWith("automations.delete", expect.anything())
  fireEvent.click(
    within(screen.getByRole("dialog")).getByRole("button", { name: "Delete" }),
  )
  await waitFor(() =>
    expect(call).toHaveBeenCalledWith("automations.delete", { id: "paused" }),
  )
})

it("keeps deletion pending, reports failure in the dialog and closes on retry success", async () => {
  const { mount, responses, call } = await fixture()
  responses["automations.list"] = [automation]
  const deletion = Promise.withResolvers<void>()
  responses["automations.delete"] = deletion.promise
  await mount()
  click("Delete")
  const dialog = screen.getByRole("dialog")
  const confirm = within(dialog).getByRole("button", { name: "Delete" })
  fireEvent.click(confirm)
  expect(screen.getByRole("dialog")).toBe(dialog)
  expect(confirm.hasAttribute("disabled")).toBe(true)
  expect(
    within(dialog)
      .getByRole("button", { name: "Cancel" })
      .hasAttribute("disabled"),
  ).toBe(true)
  await act(async () => deletion.reject(new Error("Unavailable")))
  expect(within(dialog).getByRole("alert").textContent).toContain("Unavailable")
  expect(confirm.hasAttribute("disabled")).toBe(false)
  responses["automations.delete"] = undefined
  responses["automations.list"] = []
  fireEvent.click(confirm)
  await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull())
  expect(screen.queryByText(automation.name)).toBeNull()
  expect(
    call.mock.calls.filter(([method]) => method === "automations.delete"),
  ).toHaveLength(2)
})

it("creates a manual automation, disables it and runs it on demand", async () => {
  const { mount, call, responses } = await fixture()
  await mount()
  click("New automation")
  await screen.findByText("Casey")
  tab("Manual")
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

async function choose(name: string, choice: string) {
  fireEvent.click(await screen.findByRole("combobox", { name }))
  fireEvent.click(await screen.findByRole("option", { name: choice }))
}

it("probes the selected model before offering and saving its reasoning options", async () => {
  const { mount, call, responses } = await fixture()
  const models = { availableModels: [{ modelId: "small", name: "Small" }] }
  responses["acp.describeOptions"] = { models }
  await mount()
  expect(call).not.toHaveBeenCalledWith(
    "acp.describeOptions",
    expect.anything(),
  )
  click("New automation")
  tab("Manual")
  fill("Name", automation.name)
  fill("Prompt", automation.prompt)
  await waitFor(() =>
    expect(
      screen.getByRole("combobox", { name: "Model" }).hasAttribute("disabled"),
    ).toBe(false),
  )
  expect(call).toHaveBeenCalledWith("acp.describeOptions", {
    providerId: "cli",
    cwd: "/example",
  })
  expect(screen.queryByRole("combobox", { name: "Effort" })).toBeNull()
  responses["acp.describeOptions"] = {
    models,
    configOptions: [
      { id: "permission_mode", options: [{ value: "full_access" }] },
      { id: "reasoning_effort", options: [{ value: "low", name: "Low" }] },
    ],
  }
  await choose("Model", "Small")
  await choose("Effort", "Low")
  expect(call).toHaveBeenCalledWith("acp.describeOptions", {
    providerId: "cli",
    cwd: "/example",
    modelId: "small",
  })
  click("Create")
  await waitFor(() =>
    expect(call).toHaveBeenCalledWith(
      "automations.create",
      expect.objectContaining({
        model: "small",
        configOptions: { reasoning_effort: "low" },
      }),
    ),
  )
})

it("keeps unavailable overrides visible and explicitly clears them on reset", async () => {
  const { mount, call, responses } = await fixture()
  responses["automations.list"] = [
    { ...automation, model: "retired", configOptions: { effort: "low" } },
  ]
  responses["acp.describeOptions"] = { available: false }
  await mount()
  click("Edit")
  await screen.findByText("retired (unavailable)")
  await screen.findByText("low (unavailable)")
  await choose("Model", "Provider default")
  click("Save")
  await waitFor(() =>
    expect(call).toHaveBeenCalledWith("automations.update", {
      id: automation.id,
      patch: expect.objectContaining({ model: null, configOptions: null }),
    }),
  )
})

it("shows skipped prechecks and navigates to completed runs in history", async () => {
  const { mount, call, responses, openThread } = await fixture()
  responses["automations.list"] = [{ ...automation, model: "configured-model" }]
  const run = { automationId: automation.id, startedAt: "2026-12-01T12:00:00Z" }
  responses["automations.listRuns"] = [
    {
      ...run,
      id: "skip",
      status: "skipped_precheck",
      error: "No changes",
      trigger: "schedule",
    },
    {
      ...run,
      id: "ok",
      model: "historical-model",
      status: "completed",
      trigger: "manual",
      ...thread,
    },
  ]
  await mount()
  screen.getByText("configured-model")
  click("History")
  await screen.findByText("historical-model")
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

it("edits an automation using the hourly schedule preset", async () => {
  const { mount, responses, call } = await fixture()
  responses["automations.list"] = [automation]
  await mount()
  click("Edit")
  tab("Schedule")
  click("Hourly")
  await screen.findByText(/Next run: .*·/)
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

it("opens the automation editor from the Chinese palette before the view has mounted", async () => {
  const { slots, mount } = await fixture("zh-CN")
  const button = document.createElement("button")
  const navigate = vi.fn()
  button.addEventListener("click", navigate)
  const item = slots.sidebarItem.find(
    (entry) => entry.getLabel?.() === "自动化",
  )
  const command = slots.command.find((entry) => entry.label === "新建自动化")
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
  screen.getByRole("dialog", { name: "新建自动化" })
})

it.each(["reject", "resolve"] as const)(
  "keeps the replacement editor when a previous save settles (%s)",
  async (settlement) => {
    const { mount, slots, responses, call } = await fixture()
    const save = Promise.withResolvers<unknown>()
    responses["automations.create"] = save.promise
    await mount()
    click("New automation")
    await screen.findByText("Casey")
    tab("Manual")
    fill("Name", "First")
    fill("Prompt", "First prompt")
    click("Create")
    await waitFor(() =>
      expect(call).toHaveBeenCalledWith(
        "automations.create",
        expect.anything(),
      ),
    )

    const command = slots.command.find(
      (item) => item.label === "New automation",
    )
    await act(async () => {
      await command?.run()
    })
    expect(screen.queryByDisplayValue("First")).toBeNull()
    fill("Name", "Second")
    await act(async () => {
      if (settlement === "reject") save.reject(new Error("Old failure"))
      else save.resolve(automation)
    })
    const dialog = screen.getByRole("dialog", { name: "New automation" })
    within(dialog).getByDisplayValue("Second")
    expect(within(dialog).queryByRole("alert")).toBeNull()
  },
)

it("keeps a failed save editable and accepts a retry", async () => {
  const { mount, responses } = await fixture()
  responses["automations.list"] = [automation]
  const save = Promise.withResolvers<unknown>()
  responses["automations.update"] = save.promise
  await mount()
  click("Edit")
  fill("Name", "Edited")
  click("Save")
  await act(async () => save.reject(new Error("Unavailable")))
  const dialog = screen.getByRole("dialog")
  expect(within(dialog).getByRole("alert").textContent).toContain("Unavailable")
  within(dialog).getByDisplayValue("Edited")
  responses["automations.update"] = automation
  click("Save")
  await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull())
})

it("offers available engines once before roles and resolves on submit", async () => {
  const { mount, call, responses } = await fixture()
  responses["acp.probePresets"] = [
    { id: "claude-code", label: "Claude Code", available: true },
    { id: "disabled", label: "Disabled", available: true, enabled: false },
    { id: "missing", label: "Missing", available: false },
  ]
  responses["agent.ensureEngine"] = { id: "engine:claude-code" }
  await mount()
  click("New automation")
  tab("Manual")
  fill("Name", automation.name)
  fill("Prompt", automation.prompt)
  const selector = screen.getByRole("combobox", { name: "Agent" })
  await within(selector).findByText("Claude Code")
  fireEvent.click(selector)
  const options = screen.getAllByRole("option")
  expect(options.map((option) => option.textContent)).toEqual([
    "CLI Engines",
    "Claude Code",
    "Bots",
    "Casey",
  ])
  expect(
    options[1].querySelector(
      '[data-avatar-kind="engine"][data-provider="claude-code"]',
    ),
  ).toBeTruthy()
  expect(options[3].querySelector('[data-avatar-kind="role"]')).toBeTruthy()
  fireEvent.click(options[1])
  expect(call).not.toHaveBeenCalledWith("agent.ensureEngine", expect.anything())
  click("Create")
  await waitFor(() =>
    expect(call).toHaveBeenCalledWith(
      "automations.create",
      expect.objectContaining({ agentProfileId: "engine:claude-code" }),
    ),
  )
  expect(call).toHaveBeenCalledWith("agent.ensureEngine", {
    providerId: "claude-code",
  })
})

it("excludes Bot Homes from project choices even when Home is active", async () => {
  const { mount } = await fixture()
  await mount()
  click("New automation")
  const picker = within(screen.getByRole("dialog")).getByRole("combobox", {
    name: "Workspace",
  })
  expect(picker.textContent).toContain("Example")
  fireEvent.click(picker)
  expect(screen.getByRole("option", { name: "Example" })).toBeTruthy()
  expect(screen.queryByRole("option", { name: "Private home" })).toBeNull()
})

it("opens an assigned automation by id on the first mount", async () => {
  const { actions, responses, mount } = await fixture()
  responses["automations.list"] = [automation]
  actions.get("automations.openDetail")?.(automation.id)
  await mount()
  expect(
    within(screen.getByRole("dialog")).getByDisplayValue(automation.name),
  ).toBeTruthy()
})
