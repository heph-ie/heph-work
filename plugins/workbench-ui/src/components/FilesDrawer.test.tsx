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
  render(
    <AppProvider
      client={client}
      stores={createWorkbenchStores()}
      initialLocale="en"
    >
      {children}
    </AppProvider>,
  )
  return call
}
it("lists thread files and filters after composition", async () => {
  const call = mount()
  await screen.findByText("a.png")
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
  expect(await screen.findByText("src/a.ts")).toBeTruthy()
  expect(screen.queryByText("a.png")).toBeNull()
})
it("reads numbered text, warns about truncation and inserts its path", async () => {
  const call = mount()
  fireEvent.click(await screen.findByText("src/a.ts"))
  await screen.findByText("second")
  expect(call).toHaveBeenCalledWith("workspace.readFile", {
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
  fireEvent.click(screen.getByRole("button", { name: "a.bin" }))
  await screen.findByText(labels.binaryNotice)
  expect(screen.getByText(/application\/octet-stream/).textContent).toContain(
    labels.sizeBytes(42),
  )
  expect(screen.queryByRole("img")).toBeNull()
})
it("opens a file with an installed app", async () => {
  const call = mount(<OpenInMenu workspaceId="w" path="a.png" compact />)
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
