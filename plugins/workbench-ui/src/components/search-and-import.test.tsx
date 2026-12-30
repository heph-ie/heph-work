/** @vitest-environment jsdom */
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react"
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

afterEach(cleanup)
const createdAt = "2026-12-27T12:00:00Z"
const workspace = {
  kind: "project" as const,
  id: "ws",
  name: "demo",
  rootPath: "/demo",
  createdAt,
}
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
      uri: "heph://file/src/main.ts?workspaceId=ws&line=9",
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

function paletteStores() {
  const stores = createWorkbenchStores()
  stores.channel.set(() => [
    {
      id: "ch",
      workspaceId: "ws",
      kind: "channel",
      name: "Design",
      leadAgentId: "ada",
      memberAgentIds: ["ada"],
      maxAutoHops: 5,
    },
  ])
  stores.thread.set(() =>
    Array.from({ length: 8 }, (_, i) => ({
      id: `t${i}`,
      workspaceId: "ws",
      channelId: "ch",
      title: `Draft ${i}`,
      createdAt: new Date(Date.parse(createdAt) + 1000 * i).toISOString(),
    })),
  )
  stores.gate.set(() => [
    {
      id: "gate",
      workspaceId: "ws",
      threadId: "t0",
      kind: "permission",
      status: "pending",
      title: "Run build?",
      createdAt,
      payload: {},
    },
  ])
  stores.turn.set(() => [
    {
      id: "run",
      memberSessionId: "s",
      agentProfileId: "ada",
      threadId: "t1",
      triggerSequence: 0,
      status: "running",
      handedOff: false,
      createdAt,
    },
  ])
  return stores
}

it("prioritizes gates, six active or recent threads and five quick actions, with independent digit jumps", () => {
  const { context } = mount(<WorkbenchShell />, {}, paletteStores())
  fireEvent.keyDown(window, { metaKey: true, key: "k" })
  const input = screen.getByTestId("global-search-input")
  const modal = screen.getByTestId("global-search-modal")
  expect(
    Array.from(modal.querySelectorAll("h3"), (el) => el.textContent),
  ).toEqual([en.needsYou, en.globalSearch.recent, en.globalSearch.quick])
  const results = Array.from(
    modal.querySelectorAll("button[aria-current]"),
    (el) => el.textContent,
  )
  expect(results[0]).toContain("Run build?")
  expect(results.slice(1, 7).map((text) => text?.slice(0, 7))).toEqual([
    "Draft 0",
    "Draft 1",
    "Draft 7",
    "Draft 6",
    "Draft 5",
    "Draft 4",
  ])
  expect(results.slice(7).map((text) => text?.split("⌘")[0])).toEqual([
    en.newThread,
    en.newProject,
    en.openDiff,
    en.globalSearch.openFiles,
    en.settings,
  ])
  fireEvent.keyDown(input, { key: "1", metaKey: true, isComposing: true })
  expect(context().commandMenuOpen).toBe(true)
  fireEvent.keyDown(input, { key: "1", metaKey: true })
  expect(context().route).toEqual({ ...target, threadId: "t0" })
  expect(context().commandMenuOpen).toBe(false)
})

it("filters commands and fuzzy thread matches without remote requests", () => {
  const stores = paletteStores()
  const kernel = createClientKernel(stores)
  const run = vi.fn()
  kernel.ui.register("command", {
    id: "probe",
    label: "Inspect project",
    shortcut: "Ctrl+I",
    run,
  })
  const { context, call } = mount(<WorkbenchShell />, {}, stores, kernel.ui)
  fireEvent.keyDown(window, { ctrlKey: true, key: "k" })
  const input = screen.getByTestId("global-search-input")
  fireEvent.change(input, { target: { value: "> inspect" } })
  expect(
    screen.getByTestId("global-search-modal").querySelector("kbd")?.textContent,
  ).toBe("Ctrl")
  fireEvent.keyDown(input, { key: "Enter" })
  expect(run).toHaveBeenCalledOnce()
  fireEvent.keyDown(window, { ctrlKey: true, key: "k" })
  const next = screen.getByTestId("global-search-input")
  fireEvent.change(next, { target: { value: "@ dmo dsgn dr7" } })
  expect(screen.queryByText("Inspect project")).toBeNull()
  fireEvent.keyDown(next, { key: "Enter" })
  expect(context().route).toEqual({ ...target, threadId: "t7" })
  expect(
    call.mock.calls.some(
      ([method]) =>
        method === "message.search" || method === "workspace.searchFiles",
    ),
  ).toBe(false)
})

it("opens quick file search with Ctrl+P and routes Enter through workspace.openFile", async () => {
  const stores = paletteStores()
  const kernel = createClientKernel(stores)
  kernel.ui.register("inspectorTab", {
    id: "heph.files/files",
    kind: "files",
    patterns: ["heph://file/**"],
    title: "Files",
    mount: () => {},
  })
  const { call, context } = mount(
    <WorkbenchShell />,
    {
      "workspace.searchFiles": [
        { path: "src/main.ts", name: "main.ts", dir: "src" },
      ],
    },
    stores,
    kernel.ui,
  )
  act(() =>
    context().navigate({ kind: "channel", channelId: "ch", threadId: "t1" }),
  )
  fireEvent.keyDown(window, { ctrlKey: true, key: "p", keyCode: 229 })
  expect(screen.queryByTestId("global-search-input")).toBeNull()
  fireEvent.keyDown(window, { ctrlKey: true, key: "p" })
  const input = screen.getByTestId("global-search-input") as HTMLInputElement
  expect(input.value).toBe("# ")
  fireEvent.change(input, { target: { value: "# main" } })
  expect((await screen.findByText("main.ts")).parentElement?.title).toBe(
    "src/main.ts",
  )
  expect(call).toHaveBeenCalledWith("workspace.searchFiles", {
    workspaceId: "ws",
    threadId: "t1",
    query: "main",
    limit: 50,
  })
  expect(call.mock.calls.some(([method]) => method === "message.search")).toBe(
    false,
  )
  fireEvent.keyDown(input, { key: "Enter" })
  expect(kernel.ui.inspector.getState()).toMatchObject({
    tabId: "heph.files/files",
    params: { workspaceId: "ws", threadId: "t1", path: "src/main.ts" },
  })
})
