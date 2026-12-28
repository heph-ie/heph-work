/** @vitest-environment jsdom */
import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react"
import type { ReactNode } from "react"
import { afterEach, expect, it, vi } from "vitest"
import { AppProvider, useApp } from "../app-context.js"
import { createClientKernel } from "../client-kernel.js"
import { en } from "../i18n/en.js"
import { DaemonRpcClient } from "../rpc-client.js"
import { createWorkbenchStores } from "../stores.js"
import { WorkbenchShell } from "../views/WorkbenchShell.js"
import { ChatComposer } from "./ChatComposer.js"
import { GlobalSearchModal } from "./GlobalSearchModal.js"
import { SessionImportModal } from "./SessionImportModal.js"

afterEach(cleanup)
const createdAt = "2026-12-27T12:00:00Z"
const workspace = { id: "ws", name: "demo", rootPath: "/demo", createdAt }
const target = { kind: "channel", channelId: "ch", threadId: "th" }

function Watch({
  capture,
}: {
  capture: (app: ReturnType<typeof useApp>) => void
}) {
  capture(useApp())
  return null
}

function mount(
  child: ReactNode,
  responses: Record<string, unknown> = {},
  stores = createWorkbenchStores(),
  ui?: ReturnType<typeof createClientKernel>["ui"],
) {
  const client = new DaemonRpcClient({
    endpoint: { url: "http://localhost", token: "test" },
  })
  const call = vi
    .spyOn(client, "call")
    .mockImplementation(async (method) => responses[method] ?? [])
  stores.workspace.set(() => [workspace])
  let app: ReturnType<typeof useApp>
  render(
    <AppProvider ui={ui} stores={stores} client={client} initialLocale="en">
      <Watch
        capture={(value) => {
          app = value
        }}
      />
      {child}
    </AppProvider>,
  )
  return { call, stores, context: () => app }
}

it("searches across workspaces, scopes results and jumps to the selected thread", async () => {
  const close = vi.fn()
  const { call, context } = mount(
    <GlobalSearchModal activeWorkspaceId="ws" onClose={close} />,
    {
      "message.search": {
        hits: [
          {
            ...target,
            messageId: "m",
            channelTitle: "Team",
            threadTitle: "Work",
            authorLabel: "Ada",
            snippet: "Find this Needle",
            createdAt,
          },
        ],
      },
    },
  )
  const input = screen.getByTestId("global-search-input")
  fireEvent.change(input, { target: { value: "needle" } })
  await screen.findByText("Needle")
  expect(call).toHaveBeenCalledWith("message.search", {
    query: "needle",
    workspaceId: undefined,
    limit: 30,
  })
  const current = screen.getByRole("button", {
    name: en.globalSearch.currentWorkspaceOnly,
  })
  expect(current.title).toBe(en.globalSearch.currentWorkspaceOnly)
  expect(current.textContent).toBe(en.globalSearch.currentShort)
  expect(
    screen.getByRole("button", { name: en.globalSearch.allWorkspaces })
      .textContent,
  ).toBe(en.all)
  fireEvent.click(current)
  const hit = await screen.findByText("Needle")
  expect(call).toHaveBeenCalledWith("message.search", {
    query: "needle",
    workspaceId: "ws",
    limit: 30,
  })
  fireEvent.keyDown(input, { key: "Enter", keyCode: 229 })
  expect(close).not.toHaveBeenCalled()
  fireEvent.click(hit)
  expect(context().route).toEqual(target)
  expect(close).toHaveBeenCalledOnce()
})

it("filters local sessions, imports the selected transcript and refreshes messages", async () => {
  const close = vi.fn()
  const session = {
    source: "codex",
    filePath: "/a.jsonl",
    cwd: "/demo",
    title: "Plan",
    messageCount: 1,
    updatedAt: createdAt,
  }
  const { call, context, stores } = mount(
    <SessionImportModal onClose={close} />,
    {
      "sessionImport.list": [
        session,
        { ...session, source: "claude", title: "Review", filePath: "/b.jsonl" },
      ],
      "sessionImport.import": target,
      "workspace.list": [workspace],
      "channel.list": [{ id: "ch" }],
      "thread.list": [{ id: "th" }],
      "message.listByThread": [{ id: "msg" }],
    },
  )
  await screen.findByText("Review")
  expect(call).toHaveBeenCalledWith("sessionImport.list", { limit: 50 })
  fireEvent.change(
    screen.getByPlaceholderText(en.sessionImport.filterPlaceholder),
    { target: { value: "codex" } },
  )
  expect(screen.queryByText("Review")).toBeNull()
  const action = screen.getByRole("button", {
    name: en.sessionImport.importButton,
  })
  expect(action.title).toBe(en.sessionImport.importButton)
  expect(action.textContent).toBe("")
  fireEvent.click(action)
  await waitFor(() => expect(close).toHaveBeenCalledOnce())
  expect(call).toHaveBeenCalledWith("sessionImport.import", {
    source: "codex",
    filePath: "/a.jsonl",
  })
  expect(stores.message.getSnapshot()).toEqual([{ id: "msg" }])
  expect(context().route).toEqual(target)
})

it("inserts a workspace skill and appends a quote to the focused draft", async () => {
  const { call } = mount(
    <ChatComposer workspaceId="ws" threadId="th" memberAgentIds={[]} />,
    { "skills.list": [{ name: "review", description: "Check changes" }] },
  )
  const input = screen.getByTestId("composer-input") as HTMLTextAreaElement
  fireEvent.change(input, { target: { value: "/" } })
  fireEvent.click(await screen.findByText("/review"))
  expect(call).toHaveBeenCalledWith("skills.list", { workspaceId: "ws" })
  expect(input.value).toBe("/review ")
  act(() => {
    window.dispatchEvent(
      new CustomEvent("heph:insert-composer-quote", {
        detail: { text: "@src/main.ts" },
      }),
    )
  })
  expect(input.value).toBe("/review \n@src/main.ts")
  expect(document.activeElement).toBe(input)
})

it("opens a workspace file at the requested line in the shell inspector", () => {
  const stores = createWorkbenchStores()
  const kernel = createClientKernel(stores)
  kernel.ui.register("inspectorTab", {
    id: "test.files",
    title: "Files",
    kind: "files",
    patterns: ["heph://file/**"],
    mount: () => {},
  })
  const { context } = mount(<WorkbenchShell />, {}, stores, kernel.ui)
  act(() => {
    window.dispatchEvent(
      new CustomEvent("heph:open-workspace-file", {
        detail: { path: "src/main.ts", line: 9 },
      }),
    )
  })
  expect(context().inspector).toBeNull()
  expect(kernel.ui.inspector.getState()).toMatchObject({
    tabId: "test.files",
    params: {
      uri: "heph://file/src/main.ts",
      workspaceId: "ws",
      path: "src/main.ts",
      line: 9,
    },
  })
})

it("opens search with Ctrl+K and closes with Escape", () => {
  mount(<WorkbenchShell />)
  fireEvent.keyDown(window, { ctrlKey: true, key: "k" })
  const input = screen.getByTestId("global-search-input")
  expect(document.activeElement).toBe(input)
  fireEvent.keyDown(input, { key: "Escape" })
  expect(screen.queryByTestId("global-search-modal")).toBeNull()
})

it("runs the selected quick action on Enter", () => {
  const first = vi.fn()
  const second = vi.fn()
  mount(
    <GlobalSearchModal
      items={[
        { id: "1", label: "First", run: first },
        { id: "2", label: "Second", run: second },
      ]}
      onClose={vi.fn()}
    />,
  )
  const input = screen.getByTestId("global-search-input")
  fireEvent.keyDown(input, { key: "ArrowUp" })
  fireEvent.keyDown(input, { key: "ArrowDown" })
  fireEvent.keyDown(input, { key: "ArrowDown" })
  fireEvent.keyDown(input, { key: "Enter" })
  expect(second).toHaveBeenCalledOnce()
  expect(first).not.toHaveBeenCalled()
})
