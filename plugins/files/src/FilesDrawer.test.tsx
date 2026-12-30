/** @vitest-environment jsdom */

import type {
  FilePreviewerSpec,
  HephClientContext,
  InspectorTabSpec,
} from "@heph/plugin-sdk/client"
import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react"
import * as react from "react"
import * as reactDOMClient from "react-dom/client"
import { afterEach, expect, it, vi } from "vitest"
import client from "./client.js"
import { renderMarkdown } from "./markdown.js"
import { resolvePreviewer } from "./preview-registry.js"

function signal() {
  const listeners = new Set<() => void>()
  return {
    subscribe(listener: () => void) {
      listeners.add(listener)
      return () => {
        listeners.delete(listener)
      }
    },
    notify() {
      act(() => {
        for (const listener of listeners) listener()
      })
    },
  }
}
const disposers: Array<() => void> = []
afterEach(async () => {
  await act(async () => {
    for (const dispose of disposers.splice(0)) dispose()
  })
  cleanup()
  document.body.replaceChildren()
})
function mount() {
  const inspector = signal(),
    ui = signal(),
    workbench = signal()
  const snapshot = { activeWorkspaceId: "w", activeThreadId: "t", locale: "en" }
  let selection: ReturnType<HephClientContext["inspector"]["getState"]> = null
  const previewers: FilePreviewerSpec[] = []
  const action = {
    id: "external",
    mount(el: HTMLElement, target: { testId?: string; path?: string }) {
      el.dataset.testid = target.testId ?? "file-action"
      el.textContent = target.path ?? "Open"
    },
  }
  let tab!: InspectorTabSpec
  const call = vi.fn(async (method: string, { path }: { path?: string }) => {
    switch (method) {
      case "workspace.listDir":
        return path
          ? [{ name: "a.ts", path: "src/a.ts", kind: "file" }]
          : [{ name: "src", path: "src", kind: "dir" }]
      case "workspace.listFiles":
        return [{ name: "a.ts", path: "src/a.ts" }]
      case "workspace.readFile": {
        const base = { path, size: 42, previewUrl: "/file" }
        if (path?.endsWith(".pdf"))
          return { ...base, kind: "binary", mimeType: "application/pdf" }
        if (path?.endsWith(".png"))
          return { ...base, kind: "image", mimeType: "image/png" }
        return {
          ...base,
          kind: "text",
          language: "ts",
          content: path?.endsWith(".md")
            ? "# Heading\n![photo](img.png)"
            : "first\nsecond",
        }
      }
      default:
        throw Error(method)
    }
  })
  const invoke = vi.fn(async () => {})
  function openTab(tabId: string, params: Record<string, unknown>) {
    selection = { tabId, params }
    inspector.notify()
  }
  const ctx = {
    runtime: { react, reactDOMClient },
    rpc: { call },
    actions: { invoke },
    resourceUrl: (path: string) => `/authenticated${path}`,
    toast: { show: vi.fn() },
    workbench: { ...workbench, getSnapshot: () => snapshot },
    inspector: {
      ...inspector,
      getState: () => selection,
      openTab,
      openResource: (uri: string, params?: Record<string, unknown>) =>
        openTab(tab.id, { uri, ...params }),
    },
    ui: {
      ...ui,
      register: (_: string, spec: InspectorTabSpec) => {
        tab = spec
      },
      list: (kind: string) =>
        kind === "filePreviewer" ? previewers : [action],
    },
  }
  client(ctx as unknown as HephClientContext)
  expect(tab).toMatchObject({
    id: "heph.files/files",
    keepAlive: true,
    customHeader: true,
    patterns: ["heph://file/**"],
  })
  const el = document.body.appendChild(document.createElement("div"))
  act(() => {
    const dispose = tab.mount(el)
    if (dispose) disposers.push(dispose)
  })
  return { call, invoke, previewers, ui, workbench, snapshot, ...ctx.inspector }
}

it("drags folders and files with scoped paths and plain text fallbacks", async () => {
  mount()
  for (const [path, kind] of [
    ["src", "dir"],
    ["src/a.ts", "file"],
  ] as const) {
    const row = await screen.findByRole("treeitem", { name: path })
    expect(row.draggable).toBe(true)
    const data = new Map<string, string>()
    const dataTransfer = { setData: data.set.bind(data), effectAllowed: "" }
    fireEvent.dragStart(row, { dataTransfer })
    expect(dataTransfer.effectAllowed).toBe("copy")
    expect(data.get("text/plain")).toBe(`@${path}`)
    expect(
      JSON.parse(data.get("application/x-heph-workspace-file") ?? "null"),
    ).toEqual({
      workspaceId: "w",
      threadId: "t",
      path,
      kind,
    })
    if (kind === "dir") fireEvent.click(row)
  }
})

it("moves a single tab stop through visible rows and opens the focused file", async () => {
  const { call } = mount()
  const folder = await screen.findByRole("treeitem", { name: "src" })
  const press = (key: string) =>
    fireEvent.keyDown(document.activeElement ?? document.body, { key })
  expect(folder.tabIndex).toBe(0)
  act(() => folder.focus())
  press("ArrowRight")
  const file = await screen.findByRole("treeitem", { name: "src/a.ts" })
  expect(folder.ariaExpanded).toBe("true")
  expect(file.tabIndex).toBe(-1)
  press("ArrowDown")
  expect(document.activeElement).toBe(file)
  expect(file.tabIndex).toBe(0)
  expect(folder.tabIndex).toBe(-1)
  press("ArrowUp")
  expect(document.activeElement).toBe(folder)
  press("End")
  expect(document.activeElement).toBe(file)
  press("Home")
  expect(document.activeElement).toBe(folder)
  press("ArrowRight")
  expect(document.activeElement).toBe(file)
  press("ArrowLeft")
  expect(document.activeElement).toBe(folder)
  press("ArrowLeft")
  expect(folder.ariaExpanded).toBe("false")
  expect(file.isConnected).toBe(false)
  press("ArrowRight")
  press("ArrowDown")
  press("Enter")
  await screen.findByText("second")
  expect(call).toHaveBeenCalledWith("workspace.readFile", {
    workspaceId: "w",
    threadId: "t",
    path: "src/a.ts",
  })
})

it("loads folders lazily and filters only after IME composition", async () => {
  const { call } = mount()
  const folder = await screen.findByText("src")
  expect(call).toHaveBeenCalledTimes(1)
  fireEvent.click(folder)
  await screen.findByText("a.ts")
  const input = screen.getByRole("searchbox")
  fireEvent.compositionStart(input)
  fireEvent.change(input, { target: { value: "src" } })
  fireEvent.keyDown(input, { key: "Enter", keyCode: 229 })
  expect(call).toHaveBeenCalledTimes(2)
  fireEvent.compositionEnd(input)
  await screen.findByRole("button", { name: "src/a.ts" })
  expect(call).toHaveBeenCalledWith("workspace.listFiles", {
    workspaceId: "w",
    threadId: "t",
    query: "src",
    limit: 100,
  })
})

it("retains tabs and expanded directories through resource and tab navigation, then resets on thread change", async () => {
  const { openResource, openTab, invoke, snapshot, workbench } = mount()
  expect(await screen.findByTestId("files-open-in-menu")).toBeTruthy()
  fireEvent.click(await screen.findByText("src"))
  await screen.findByText("a.ts")
  openResource("heph://file/README.md", { path: "README.md" })
  await screen.findByTestId("files-tab-item")
  openResource("heph://file/src/a.ts", { path: "src/a.ts", line: 2 })
  await waitFor(() =>
    expect(
      screen.getByText("second").classList.contains("bg-accent-soft"),
    ).toBe(true),
  )
  expect(screen.getAllByTestId("files-tab-item").map((el) => el.title)).toEqual(
    ["README.md", "src/a.ts"],
  )
  expect(screen.getByTestId("file-action").textContent).toBe("src/a.ts")
  fireEvent.click(screen.getByLabelText("Insert path into chat"))
  expect(invoke).toHaveBeenCalledWith("composer.insertText", {
    text: "@src/a.ts ",
  })
  fireEvent.click(screen.getByTestId("files-tab-tree"))
  expect(screen.getByRole("treeitem", { name: "src/a.ts" })).toBeTruthy()
  openTab("files", { filePath: "image.png" })
  expect((await screen.findByRole("img")).getAttribute("src")).toBe(
    "/authenticated/file",
  )
  snapshot.activeThreadId = "new"
  workbench.notify()
  await screen.findByText("src")
  expect(screen.queryByTestId("files-tab-item")).toBeNull()
})

it("mounts a PDF extension and restores binary metadata on disposal", async () => {
  const { openResource, previewers, ui } = mount()
  const dispose = vi.fn()
  previewers.push({
    id: "pdf",
    patterns: ["*.pdf"],
    priority: "extension",
    mount(el, target) {
      el.textContent = `Viewing ${target.path}`
      return dispose
    },
  })
  ui.notify()
  openResource("heph://file/docs/a.pdf", { path: "docs/a.pdf" })
  await screen.findByText("Viewing docs/a.pdf")
  expect(screen.queryByText("application/pdf")).toBeNull()
  previewers.pop()
  ui.notify()
  await screen.findByText("application/pdf")
  expect(dispose).toHaveBeenCalledOnce()
})

it("selects by priority, matching pattern length and registration order after vetoes", () => {
  const spec: FilePreviewerSpec = {
    id: "first",
    patterns: ["*.pdf"],
    mount: vi.fn(),
  }
  const target = {
    workspaceId: "w",
    path: "docs/a.pdf",
    file: { kind: "binary" as const, size: 1 },
  }
  expect(
    resolvePreviewer(
      [
        { ...spec, priority: "builtin", patterns: ["docs/a.pdf"] },
        { ...spec, patterns: ["**"] },
        { ...spec, patterns: ["docs/*.pdf"], canPreview: () => false },
        spec,
        { ...spec, id: "last" },
      ],
      target,
    ),
  ).toBe(spec)
})

it("previews Markdown with authenticated relative images", async () => {
  const { openTab } = mount()
  openTab("files", { filePath: "docs/readme.md" })
  fireEvent.click(await screen.findByLabelText("Markdown"))
  await screen.findByText("Heading")
  expect(screen.getByRole("img").getAttribute("src")).toBe(
    "/authenticated/api/workspace-file?workspaceId=w&threadId=t&path=docs%2Fimg.png",
  )
})

it("opens file resources from the URI alone", async () => {
  const { openResource } = mount()
  openResource("heph://file/src/sample.ts")
  await screen.findByText("second")
  expect(screen.getByTestId("files-tab-item").title).toBe("src/sample.ts")
  openResource("heph://file/%2Fsrc/a%20b.ts?view=source#L2")
  await screen.findByText("second")
  expect(screen.getAllByTestId("files-tab-item")[1]?.title).toBe("src/a b.ts")
})

it("skips throwing preview predicates and restores source after a failed mount", async () => {
  const { openTab, previewers } = mount()
  const canPreview = vi.fn(() => {
    throw Error("predicate failed")
  })
  const mountPreview = vi.fn((el: HTMLElement) => {
    el.textContent = "partial preview"
    throw Error("mount failed")
  })
  previewers.push(
    { id: "broken-predicate", canPreview, mount: vi.fn() },
    { id: "broken-mount", mount: mountPreview },
  )
  openTab("files", { path: "sample.ts" })
  await screen.findByText("second")
  expect(canPreview).toHaveBeenCalled()
  expect(mountPreview).toHaveBeenCalled()
  expect(screen.queryByText("partial preview")).toBeNull()
})

it("retries a failed folder on re-expansion and by button", async () => {
  const { call } = mount()
  const folder = await screen.findByText("src")
  call
    .mockRejectedValueOnce(Error("offline"))
    .mockRejectedValueOnce(Error("again"))
  fireEvent.click(folder)
  await screen.findByText(/offline/)
  fireEvent.click(folder)
  fireEvent.click(folder)
  await screen.findByText(/again/)
  fireEvent.click(screen.getByRole("button", { name: "Retry" }))
  await screen.findByText("a.ts")
})

it("decodes reserved characters and jumps lines without reading twice", async () => {
  const { call, openResource } = mount()
  const uri = "heph://file/a%23%3F%25.ts?workspaceId=w&threadId=t&line="
  openResource(`${uri}1`)
  await screen.findByText("first")
  openResource(`${uri}2`)
  expect(screen.getByText("second").classList.contains("bg-accent-soft")).toBe(
    true,
  )
  expect(call.mock.calls.filter(([m]) => m === "workspace.readFile")).toEqual([
    [
      "workspace.readFile",
      { workspaceId: "w", threadId: "t", path: "a#?%.ts" },
    ],
  ])
})

it.each(["~~~~", "````"])(
  "keeps short and opposite fences inside %s",
  (marker) => {
    const body = "a\n~~~\n```\nb"
    const { container } = render(
      renderMarkdown([marker, body, marker, "after"].join("\n"), {
        locale: "en",
        workspaceId: "w",
        path: "doc.md",
        ctx: {} as HephClientContext,
      }),
    )
    expect(container.querySelector("pre code")?.textContent).toBe(body)
  },
)
