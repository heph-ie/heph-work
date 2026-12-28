/** @vitest-environment jsdom */
import {
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react"
import type { ReactNode } from "react"
import { afterEach, expect, it, vi } from "vitest"
import { AppProvider } from "../app-context.js"
import { en } from "../i18n/en.js"
import { DaemonRpcClient } from "../rpc-client.js"
import { createWorkbenchStores } from "../stores.js"
import { FilesDrawer } from "./FilesDrawer.js"
import { OpenInMenu } from "./OpenInMenu.js"
import { ResizableInspector } from "./ResizableInspector.js"

afterEach(cleanup)
const labels = en.filesDrawer
function mount(
  children: ReactNode = <FilesDrawer workspaceId="w" threadId="t" />,
) {
  const client = new DaemonRpcClient({
    endpoint: { url: "https://daemon.test", token: "test" },
  })
  const call = vi
    .spyOn(client, "call")
    .mockImplementation(async (method, params) => {
      const { path, query = "" } = (params ?? {}) as {
        path?: string
        query?: string
      }
      switch (method) {
        case "workspace.listDir":
          return path === "src"
            ? [{ name: "a.ts", path: "src/a.ts", kind: "file" }]
            : [
                { name: "src", path: "src", kind: "dir" },
                { name: "a.bin", path: "a.bin", kind: "file" },
                { name: "a.png", path: "a.png", kind: "file" },
              ]
        case "workspace.listFiles":
          return ["src/a.ts", "a.png", "a.bin"]
            .filter((p) => p.includes(query))
            .map((path) => ({ path, name: path.split("/").at(-1) }))
        case "workspace.readFile": {
          const common = {
            path,
            size: 42,
            previewUrl: "/api/workspace-file?path=a.png",
          }
          if (path === "a.png")
            return { ...common, kind: "image", mimeType: "image/png" }
          if (path === "a.bin")
            return {
              ...common,
              kind: "binary",
              mimeType: "application/octet-stream",
            }
          return {
            ...common,
            kind: "text",
            language: "ts",
            content: "first\nsecond",
            truncated: true,
          }
        }
        case "workspace.listExternalApps":
          return [
            { id: "zed", label: "Zed", available: true },
            { id: "cursor", label: "Cursor", available: false },
          ]
        case "workspace.openIn":
          return { ok: true }
        default:
          throw Error(method)
      }
    })
  const stores = createWorkbenchStores()
  const view = render(children, {
    wrapper: ({ children }) => (
      <AppProvider client={client} stores={stores} initialLocale="en">
        {children}
      </AppProvider>
    ),
  })
  return { call, rerender: view.rerender }
}
it("loads folders lazily, caches children and refreshes expanded paths", async () => {
  const { call } = mount(<FilesDrawer workspaceId="w" />)
  await screen.findByRole("tree")
  const folder = await screen.findByRole("treeitem", { name: "src" })
  expect(screen.getAllByRole("treeitem").map((row) => row.textContent)).toEqual(
    ["src", "a.bin", "a.png"],
  )
  const paths = () =>
    call.mock.calls
      .filter(([method]) => method === "workspace.listDir")
      .map(([, args]) => args)
  const root = { workspaceId: "w", path: "" }
  const src = { workspaceId: "w", path: "src" }
  expect(paths()).toEqual([root])
  expect(call).not.toHaveBeenCalledWith(
    "workspace.listFiles",
    expect.anything(),
  )
  fireEvent.click(folder)
  const child = await screen.findByRole("treeitem", { name: "src/a.ts" })
  expect(child.style.paddingLeft).toBe("22px")
  expect(folder.getAttribute("aria-expanded")).toBe("true")
  fireEvent.click(folder)
  expect(screen.queryByText("a.ts")).toBeNull()
  fireEvent.click(folder)
  expect(screen.getByText("a.ts")).toBeTruthy()
  expect(paths()).toEqual([root, src])
  fireEvent.click(screen.getByLabelText(en.refresh))
  await screen.findByText("a.ts")
  expect(paths()).toEqual([root, src, root, src])
})
it("lists thread files and filters after composition", async () => {
  const { call } = mount()
  fireEvent.click(await screen.findByText("src"))
  await screen.findByText("a.ts")
  const input = screen.getByRole("searchbox")
  fireEvent.compositionStart(input)
  fireEvent.change(input, { target: { value: "src" } })
  fireEvent.keyDown(input, { key: "Enter", keyCode: 229 })
  expect(call).not.toHaveBeenCalledWith("workspace.readFile", expect.anything())
  fireEvent.compositionEnd(input)
  await waitFor(() =>
    expect(call).toHaveBeenCalledWith("workspace.listFiles", {
      workspaceId: "w",
      threadId: "t",
      query: "src",
      limit: 100,
    }),
  )
  expect(await screen.findByRole("button", { name: "src/a.ts" })).toBeTruthy()
  expect(screen.getByText("src")).toBeTruthy()
  expect(screen.getByText("a.ts")).toBeTruthy()
  expect(screen.queryByRole("tree")).toBeNull()
  expect(screen.queryByText("a.png")).toBeNull()
  fireEvent.change(input, { target: { value: "" } })
  expect(screen.getByRole("treeitem", { name: "src/a.ts" })).toBeTruthy()
})
it("reads numbered text, warns about truncation and inserts its path", async () => {
  const { call } = mount()
  fireEvent.click(await screen.findByText("src"))
  fireEvent.click(await screen.findByText("a.ts"))
  expect(screen.getByTestId("files-tab-item").title).toBe("src/a.ts")
  await screen.findByText("second")
  expect(screen.getByText("src/a.ts")).toBeTruthy()
  expect(call).toHaveBeenCalledWith("workspace.readFile", {
    threadId: "t",
    workspaceId: "w",
    path: "src/a.ts",
  })
  expect(screen.getByText("2").parentElement?.textContent).toBe("2second")
  expect(screen.getByText(labels.truncatedNotice)).toBeTruthy()
  const insert = vi.fn()
  window.addEventListener("heph:insert-composer-quote", insert, { once: true })
  fireEvent.click(screen.getByLabelText(labels.insertPath))
  expect(insert).toHaveBeenCalledWith(
    expect.objectContaining({ detail: { text: "@src/a.ts " } }),
  )
})
it("authenticates images and switches to binary metadata", async () => {
  mount()
  fireEvent.click(await screen.findByText("a.png"))
  expect((await screen.findByRole("img")).getAttribute("src")).toBe(
    "https://daemon.test/api/workspace-file?path=a.png&token=test",
  )
  expect(screen.queryByRole("searchbox")).toBeNull()
  fireEvent.click(screen.getByTestId("files-tab-tree"))
  fireEvent.click(screen.getByRole("treeitem", { name: "a.bin" }))
  await screen.findByText(labels.binaryNotice)
  expect(screen.getByText("application/octet-stream")).toBeTruthy()
  expect(screen.getByTitle(labels.sizeBytes(42))).toBeTruthy()
  expect(screen.getAllByText("a.bin")).toHaveLength(1)
  expect(screen.queryByRole("img")).toBeNull()
  expect(
    screen.getAllByTestId("files-tab-item").map((tab) => tab.title),
  ).toEqual(["a.png", "a.bin"])
  fireEvent.click(screen.getByLabelText(`${labels.closeTab} a.bin`))
  await screen.findByRole("img")
  fireEvent.click(screen.getByLabelText(`${labels.closeTab} a.png`))
  expect(
    screen.getByTestId("files-tab-tree").getAttribute("aria-pressed"),
  ).toBe("true")
  expect(screen.getByRole("searchbox")).toBeTruthy()
})
it("opens a file with an installed app", async () => {
  const { call } = mount(<OpenInMenu workspaceId="w" path="a.png" compact />)
  await waitFor(() =>
    expect(screen.getByRole("button").hasAttribute("disabled")).toBe(false),
  )
  expect(call).toHaveBeenCalledWith("workspace.listExternalApps")
  fireEvent.click(screen.getByRole("button"))
  expect(screen.queryByText("Cursor")).toBeNull()
  fireEvent.click(await screen.findByRole("menuitem", { name: "Zed" }))
  expect(call).toHaveBeenCalledWith("workspace.openIn", {
    workspaceId: "w",
    path: "a.png",
    app: "zed",
  })
})
it("opens the inspector at the linked file and line", async () => {
  mount(
    <ResizableInspector
      inspector={{
        kind: "files",
        workspaceId: "w",
        filePath: "src/a.ts",
        line: 2,
      }}
      onClose={vi.fn()}
    />,
  )
  const panel = screen.getByTestId("inspector-files-panel")
  const line = await screen.findByText("second")
  expect(panel.contains(line)).toBe(true)
  expect(line.classList.contains("bg-accent-soft")).toBe(true)
})

it("opens the workspace root from the tree and the active file from its toolbar", async () => {
  const { call } = mount()
  fireEvent.click(await screen.findByText("src"))
  await screen.findByText("a.ts")
  fireEvent.click(screen.getByTestId("files-open-in-menu"))
  fireEvent.click(await screen.findByRole("menuitem", { name: "Zed" }))
  expect(call).toHaveBeenCalledWith("workspace.openIn", {
    workspaceId: "w",
    threadId: "t",
    app: "zed",
  })
  fireEvent.click(screen.getByText("a.ts"))
  await screen.findByText("second")
  fireEvent.click(screen.getByRole("button", { name: labels.openIn }))
  fireEvent.click(await screen.findByRole("menuitem", { name: "Zed" }))
  expect(call).toHaveBeenCalledWith("workspace.openIn", {
    workspaceId: "w",
    threadId: "t",
    app: "zed",
    path: "src/a.ts",
  })
})

it("keeps linked files open, refocuses a line and resets on thread change", async () => {
  const { rerender } = mount(
    <FilesDrawer workspaceId="w" threadId="t" initialFilePath="src/a.ts" />,
  )
  await screen.findByText("second")
  rerender(<FilesDrawer workspaceId="w" threadId="t" initialFilePath="a.png" />)
  await screen.findByRole("img")
  expect(screen.getAllByTestId("files-tab-item")).toHaveLength(2)
  rerender(
    <FilesDrawer
      workspaceId="w"
      threadId="t"
      initialFilePath="src/a.ts"
      initialLine={2}
    />,
  )
  expect(
    (await screen.findByText("second")).classList.contains("bg-accent-soft"),
  ).toBe(true)
  expect(screen.getAllByTestId("files-tab-item")).toHaveLength(2)
  rerender(<FilesDrawer workspaceId="w" threadId="other" />)
  expect(screen.queryByTestId("files-tab-item")).toBeNull()
  await screen.findByRole("searchbox")
})

it("expands with the viewport and restores the saved inspector width", () => {
  const key = "heph.inspectorWidth"
  const saved = localStorage.getItem(key)
  try {
    vi.stubGlobal("innerWidth", 1600)
    localStorage.setItem(key, "495")
    mount(
      <ResizableInspector
        inspector={{ kind: "files", workspaceId: "w" }}
        onClose={vi.fn()}
      />,
    )
    const inspector = screen.getByTestId("resizable-inspector")
    const toggle = screen.getByTestId("inspector-expand-toggle")
    expect(inspector.dataset.width).toBe("495")
    expect(
      screen
        .getByTestId("inspector-resize-handle")
        .getAttribute("aria-valuemax"),
    ).toBe("1040")
    fireEvent.click(toggle)
    expect(inspector.dataset.width).toBe("896")
    expect(localStorage.getItem(key)).toBe("495")
    vi.stubGlobal("innerWidth", 1200)
    fireEvent(window, new Event("resize"))
    expect(inspector.dataset.width).toBe("672")
    fireEvent.click(toggle)
    expect(inspector.dataset.width).toBe("495")
  } finally {
    vi.unstubAllGlobals()
    if (saved === null) localStorage.removeItem(key)
    else localStorage.setItem(key, saved)
  }
})

it("renders a single unified floating tab header when Files is embedded in ResizableInspector", () => {
  mount(
    <ResizableInspector
      inspector={{ kind: "files", workspaceId: "w" }}
      onClose={vi.fn()}
    />,
  )
  const inspector = screen.getByTestId("resizable-inspector")
  expect(inspector.querySelectorAll("header")).toHaveLength(1)
  expect(screen.queryByRole("heading", { name: labels.tabLabel })).toBeNull()
  expect(screen.getByTestId("files-tab-tree").className).toContain(
    "shadow-pill",
  )
})
