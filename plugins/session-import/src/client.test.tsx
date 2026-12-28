// @vitest-environment jsdom
import type {
  ClientCommandSpec,
  HephClientContext,
  OverlaySpec,
  ProjectMenuItemSpec,
} from "@heph/plugin-sdk/client"
import { act, fireEvent, screen, waitFor } from "@testing-library/react"
import { afterEach, expect, it, vi } from "vitest"
import register from "./client.js"

const sessions = ["claude", "codex", "opencode", "antigravity"].map(
  (source, i) => ({
    source,
    id: source,
    externalSessionId: String(i),
    locator: `file-${i}`,
    cwd: "/project",
    isWorktree: i === 1,
    title: ["First", "Second", "Third", "Fourth"][i],
    updatedAt: "2026-12-01T12:00:00Z",
    messageCount: 2,
    status: i === 2 ? "imported" : "new",
  }),
)
let dispose: () => void
afterEach(async () => {
  await act(async () => dispose())
})

async function fixture(command = false) {
  const slots = {} as {
    projectMenuItem: ProjectMenuItemSpec
    overlay: OverlaySpec
    command: ClientCommandSpec
  }
  const call = vi
    .fn()
    .mockResolvedValueOnce({
      workspaceName: "Example",
      rootPath: "/project",
      sessions,
    })
    .mockResolvedValue({
      skipped: 0,
      failed: [],
      imported: [
        { channelId: "a", threadId: "first" },
        { channelId: "b", threadId: "last" },
      ],
    })
  const invoke = vi.fn()
  const show = vi.fn()
  const openThread = vi.fn()
  await register({
    ui: {
      register: (key: string, value: unknown) =>
        Object.assign(slots, { [key]: value }),
    },
    rpc: { call },
    workbench: {
      subscribe: () => () => {},
      getSnapshot: () => ({
        activeWorkspaceId: "active",
        locale: command ? "zh-CN" : "en",
      }),
    },
    actions: { invoke },
    toast: { show },
    nav: { openThread },
  } as unknown as HephClientContext)
  const item = slots.projectMenuItem.getItems({ workspaceId: "target" })[0]
  expect(item).toMatchObject({
    id: "import-local-sessions",
    label: command ? "导入本地会话…" : "Import local sessions…",
  })
  expect(slots.overlay.active?.getSnapshot()).toBe(false)
  if (command) await slots.command.run()
  else await item.onSelect()
  expect(slots.overlay.active?.getSnapshot()).toBe(true)
  const container = document.body.appendChild(document.createElement("div"))
  await act(async () => {
    const cleanup = slots.overlay.mount(container)
    dispose = () => {
      cleanup?.()
      container.remove()
    }
  })
  expect(call).toHaveBeenCalledWith("sessionImport.scanProject", {
    workspaceId: command ? "active" : "target",
  })
  return { call, invoke, show, openThread, active: slots.overlay.active }
}

it("opens the active project from the localized command", async () => {
  const { active } = await fixture(true)
  fireEvent.click(screen.getByRole("button", { name: "关闭" }))
  expect(active?.getSnapshot()).toBe(false)
})

it.each([true, false])(
  "filters to Antigravity and shows its source badge (Chinese=%s)",
  async (zh) => {
    await fixture(zh)
    fireEvent.click(screen.getByRole("button", { name: "Antigravity" }))
    screen.getByText("Fourth")
    screen.getByText("Antigravity", { selector: "span" })
    for (const title of ["First", "Second", "Third"]) {
      expect(screen.queryByText(title)).toBeNull()
    }
    fireEvent.click(screen.getByRole("button", { name: zh ? "全部" : "All" }))
    screen.getByText("First")
  },
)

it("filters the target project by source, import status and text and guards IME keys", async () => {
  await fixture()
  screen.getByTestId("session-import-modal")
  screen.getByText("Example")
  screen.getByText("/project")
  screen.getByText("Worktree")
  screen.getByText("Imported")
  fireEvent.click(screen.getByRole("button", { name: "Codex" }))
  screen.getByText("Second")
  expect(screen.queryByText("First")).toBeNull()
  fireEvent.click(screen.getByRole("button", { name: "All" }))
  fireEvent.click(screen.getByLabelText("Only new"))
  expect(screen.queryByText("Third")).toBeNull()
  const input = screen.getByRole("searchbox")
  const listener = vi.fn()
  document.addEventListener("keydown", listener)
  try {
    fireEvent.keyDown(input, { key: "Enter", isComposing: true })
    fireEvent.keyDown(input, { key: "Enter", keyCode: 229 })
    fireEvent.keyDown(input, { key: "Process" })
    expect(listener).not.toHaveBeenCalled()
    fireEvent.keyDown(input, { key: "Enter" })
    expect(listener).toHaveBeenCalledTimes(1)
  } finally {
    document.removeEventListener("keydown", listener)
  }
  fireEvent.change(input, { target: { value: "FIRST" } })
  screen.getByText("First")
  expect(screen.queryByText("Second")).toBeNull()
})

it.each([1, 2])(
  "imports %i rows and hydrates before opening the first thread",
  async (count) => {
    const { call, invoke, openThread, show, active } = await fixture()
    if (count === 1)
      fireEvent.click(screen.getAllByTestId("session-import-action")[0])
    else {
      fireEvent.click(screen.getByLabelText("First"))
      fireEvent.click(screen.getByLabelText("Second"))
      fireEvent.click(screen.getByTestId("session-import-batch"))
    }
    await waitFor(() => expect(openThread).toHaveBeenCalledWith("a", "first"))
    expect(call).toHaveBeenLastCalledWith("sessionImport.importSelected", {
      workspaceId: "target",
      items: sessions
        .slice(0, count)
        .map(({ source, locator, externalSessionId }) => ({
          source,
          locator,
          externalSessionId,
        })),
    })
    expect(invoke).toHaveBeenCalledWith("workbench.hydrate")
    expect(invoke).toHaveBeenCalledBefore(openThread)
    expect(show).toHaveBeenCalledWith(expect.objectContaining({ tone: "done" }))
    expect(active?.getSnapshot()).toBe(false)
    expect(screen.queryByTestId("session-import-modal")).toBeNull()
  },
)

it("allows retry after an error and avoids navigating for skipped sessions", async () => {
  const { call, active, openThread, show } = await fixture()
  call
    .mockRejectedValueOnce(new Error("import_in_progress"))
    .mockResolvedValueOnce({ imported: [], skipped: 1, failed: [] })
    .mockResolvedValueOnce({
      workspaceName: "Example",
      rootPath: "/project",
      sessions,
    })
  const action = screen.getAllByTestId("session-import-action")[0]
  fireEvent.click(action)
  expect((await screen.findByRole("alert")).textContent).toContain(
    "already in progress",
  )
  expect(active?.getSnapshot()).toBe(true)
  fireEvent.click(action)
  await waitFor(() => expect(show).toHaveBeenCalled())
  expect(active?.getSnapshot()).toBe(true)
  expect(show).toHaveBeenCalledWith(expect.objectContaining({ tone: "info" }))
  expect(openThread).not.toHaveBeenCalled()
})

it.each([true, false])(
  "keeps failed items selected and refreshes committed rows (Chinese=%s)",
  async (zh) => {
    const { call, active, openThread, invoke } = await fixture(zh)
    call
      .mockResolvedValueOnce({
        imported: [{ ...sessions[0], channelId: "a", threadId: "first" }],
        skipped: 0,
        failed: [
          { source: "codex", locator: "file-1", reason: "import_failed" },
        ],
      })
      .mockResolvedValueOnce({
        workspaceName: "Example",
        rootPath: "/project",
        sessions: [{ ...sessions[0], status: "imported" }, sessions[1]],
      })
    fireEvent.click(screen.getByLabelText("First"))
    fireEvent.click(screen.getByLabelText("Second"))
    fireEvent.click(screen.getByTestId("session-import-batch"))
    await waitFor(() => expect(screen.queryByLabelText("First")).toBeNull())
    expect(screen.getByRole("alert").textContent).toBe(
      zh ? "有 1 个会话导入失败。" : "Failed to import 1 session.",
    )
    expect(invoke).toHaveBeenCalledWith("workbench.hydrate")
    expect(call).toHaveBeenLastCalledWith("sessionImport.scanProject", {
      workspaceId: zh ? "active" : "target",
    })
    screen.getByText(zh ? "已导入" : "Imported")
    expect(screen.getByTestId("session-import-batch").textContent).toContain(
      "(1)",
    )
    expect(screen.getByLabelText("Second")).toHaveProperty("checked", true)
    expect(active?.getSnapshot()).toBe(true)
    expect(openThread).not.toHaveBeenCalled()
  },
)

it.each([
  ["import_in_progress", "正在导入会话，请稍后重试。"],
  ["scan_failed", "扫描会话失败，请重试。"],
  ["import_failed", "导入会话失败，请重试。"],
])("localizes RPC error %s", async (code, expected) => {
  const { call } = await fixture(true)
  call.mockRejectedValueOnce(new Error(code))
  fireEvent.click(screen.getAllByTestId("session-import-action")[0])
  expect((await screen.findByRole("alert")).textContent).toBe(expected)
})

it("retries only hydration after a committed import", async () => {
  const { call, invoke, openThread } = await fixture()
  invoke.mockRejectedValueOnce(new Error("offline"))
  fireEvent.click(screen.getAllByTestId("session-import-action")[0])
  const alert = await screen.findByRole("alert")
  expect(alert.textContent).toContain("refresh")
  expect(screen.queryByLabelText("First")).toBeNull()
  expect(openThread).not.toHaveBeenCalled()
  fireEvent.click(screen.getByRole("button", { name: "Refresh" }))
  await waitFor(() => expect(openThread).toHaveBeenCalledWith("a", "first"))
  expect(call).toHaveBeenCalledTimes(2)
  expect(invoke).toHaveBeenCalledTimes(2)
})

it("preserves failed selections while a partial import awaits refresh", async () => {
  const { call, invoke, openThread } = await fixture()
  invoke.mockRejectedValueOnce(new Error("offline"))
  call
    .mockResolvedValueOnce({
      imported: [{ channelId: "a", threadId: "first" }],
      skipped: 0,
      failed: [{ source: "codex", locator: "file-1", reason: "import_failed" }],
    })
    .mockResolvedValueOnce({
      workspaceName: "Example",
      rootPath: "/project",
      sessions: [{ ...sessions[0], status: "imported" }, sessions[1]],
    })
  fireEvent.click(screen.getByLabelText("First"))
  fireEvent.click(screen.getByLabelText("Second"))
  fireEvent.click(screen.getByTestId("session-import-batch"))
  const refresh = await screen.findByRole("button", { name: "Refresh" })
  expect(screen.queryByTestId("session-import-batch")).toBeNull()
  expect(screen.getByLabelText("Second")).toHaveProperty("disabled", true)
  fireEvent.click(refresh)
  await screen.findByTestId("session-import-batch")
  await waitFor(() =>
    expect(screen.getByLabelText("Second")).toHaveProperty("disabled", false),
  )
  expect(screen.getByLabelText("Second")).toHaveProperty("checked", true)
  expect(call).toHaveBeenCalledTimes(3)
  expect(call).toHaveBeenLastCalledWith("sessionImport.scanProject", {
    workspaceId: "target",
  })
  expect(openThread).not.toHaveBeenCalled()
})
