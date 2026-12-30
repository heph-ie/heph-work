// @vitest-environment jsdom

import type {
  FileActionSpec,
  HephClientContext,
  ProjectMenuItemSpec,
} from "@heph/plugin-sdk/client"
import { act, fireEvent, screen } from "@testing-library/react"
import * as react from "react"
import * as reactDOMClient from "react-dom/client"
import { expect, it, vi } from "vitest"
import register from "./client.js"

async function fixture(terminalAvailable = false, call = vi.fn()) {
  call.mockResolvedValueOnce([
    { id: "finder", label: "Finder", available: true },
    { id: "terminal", label: "Terminal", available: terminalAvailable },
    { id: "zed", label: "Zed", available: true },
    { id: "vscode", label: "VS Code", available: true },
    { id: "cursor", label: "Cursor", available: true },
  ])
  const show = vi.fn()
  let locale = "en"
  const slots = {} as {
    projectMenuItem: ProjectMenuItemSpec
    fileAction: FileActionSpec
  }
  await register({
    runtime: { react, reactDOMClient },
    rpc: { call },
    toast: { show },
    ui: {
      register: (key: string, value: unknown) =>
        Object.assign(slots, { [key]: value }),
    },
    workbench: { getSnapshot: () => ({ locale }), subscribe: () => () => {} },
  } as unknown as HephClientContext)
  return {
    call,
    show,
    ...slots,
    chinese: () => {
      locale = "zh-CN"
    },
  }
}

const scope = { workspaceId: "w", threadId: "t" }

it("provides localized project actions for available apps and reports launch errors", async () => {
  const { projectMenuItem, call, show, chinese } = await fixture()
  expect(projectMenuItem).toMatchObject({
    id: "heph.open-in/project-menu",
    order: 20,
  })
  const items = projectMenuItem.getItems(scope)
  expect(items.map((item) => item.label)).toEqual([
    "Open in Finder",
    "Open in Zed",
    "Open in VS Code",
    "Open in Cursor",
  ])
  call.mockRejectedValueOnce(new Error("Unavailable"))
  await items[0].onSelect()
  expect(call).toHaveBeenCalledWith("workspace.openIn", {
    ...scope,
    app: "finder",
  })
  expect(show).toHaveBeenCalledWith({ tone: "fail", title: "Unavailable" })
  chinese()
  expect(projectMenuItem.getItems(scope)[0].label).toBe("在访达中打开")
})

it("mounts and disposes a compact file action targeting the selected path", async () => {
  const { fileAction, call } = await fixture(true)
  expect(fileAction).toMatchObject({
    id: "heph.open-in/file-action",
    order: 90,
  })
  const container = document.body.appendChild(document.createElement("div"))
  let dispose: ReturnType<FileActionSpec["mount"]>
  await act(async () => {
    dispose = fileAction.mount(container, {
      ...scope,
      path: "doc.md",
      compact: true,
      testId: "files-open-in-menu",
    })
  })
  const trigger = screen.getByTestId("files-open-in-menu")
  expect(trigger.getAttribute("aria-label")).toBe("Open in")
  fireEvent.click(trigger)
  expect(
    screen.getAllByRole("menuitem").map((item) => item.textContent),
  ).toEqual(["Finder", "Terminal", "Zed", "VS Code", "Cursor"])
  fireEvent.click(screen.getByRole("menuitem", { name: "VS Code" }))
  expect(call).toHaveBeenCalledWith("workspace.openIn", {
    ...scope,
    path: "doc.md",
    app: "vscode",
  })
  await act(async () => {
    dispose?.()
  })
  expect(container.childElementCount).toBe(0)
  container.remove()
})

it.each(["throw", "reject"])(
  "registers before probing and retries inventory after %s",
  async (failure) => {
    const call = vi
      .fn()
      .mockImplementationOnce(() => {
        if (failure === "throw") throw Error("offline")
        return Promise.reject(Error("offline"))
      })
      .mockResolvedValueOnce([{ id: "zed", label: "Zed", available: true }])
    const slots = {} as {
      projectMenuItem: ProjectMenuItemSpec
      fileAction: FileActionSpec
    }
    const registered = register({
      rpc: { call },
      ui: {
        register: (key: string, value: unknown) =>
          Object.assign(slots, { [key]: value }),
      },
      workbench: { getSnapshot: () => ({ locale: "en" }) },
    } as unknown as HephClientContext)
    expect(slots.fileAction).toBeDefined()
    await act(async () => {
      await registered
    })
    await slots.projectMenuItem.getItems(scope)[0].onSelect()
    expect(slots.projectMenuItem.getItems(scope)[0].label).toBe("Open in Zed")
  },
)

it("retries failed discovery once when reopening after backoff and retains cached apps", async () => {
  const now = vi.spyOn(Date, "now").mockReturnValue(0)
  try {
    const { call, projectMenuItem } = await fixture(
      false,
      vi.fn().mockRejectedValueOnce(Error("offline")),
    )
    const firstLabel = () => projectMenuItem.getItems(scope)[0].label
    now.mockReturnValue(4999)
    expect(firstLabel()).toBe("Refresh external apps")
    expect(call).toHaveBeenCalledTimes(1)
    now.mockReturnValue(5000)
    await act(async () => {
      firstLabel()
      firstLabel()
    })
    expect(call).toHaveBeenCalledTimes(2)
    expect(firstLabel()).toBe("Open in Finder")
    call.mockRejectedValueOnce(Error("offline"))
    now.mockReturnValue(65000)
    await act(async () => {
      expect(firstLabel()).toBe("Open in Finder")
    })
    expect(firstLabel()).toBe("Open in Finder")
    expect(call).toHaveBeenCalledTimes(3)
  } finally {
    now.mockRestore()
  }
})
