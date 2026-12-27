/** @vitest-environment jsdom */
import {
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react"
import { afterEach, expect, it, vi } from "vitest"
import { AppProvider } from "../app-context.js"
import { en } from "../i18n/en.js"
import { DaemonRpcClient } from "../rpc-client.js"
import { createWorkbenchStores } from "../stores.js"
import { Sidebar } from "./Sidebar.js"

afterEach(cleanup)

it("shares available apps across project menus and opens the selected workspace root", async () => {
  const client = new DaemonRpcClient({
    endpoint: { url: "https://daemon.test", token: "test" },
  })
  const call = vi.spyOn(client, "call").mockImplementation(async (method) =>
    method === "workspace.listExternalApps"
      ? [
          { id: "finder", label: "Finder", available: true },
          { id: "terminal", label: "Terminal", available: false },
        ]
      : { ok: true },
  )
  const stores = createWorkbenchStores()
  stores.workspace.set(() =>
    ["one", "two"].map((id) => ({
      id,
      name: id,
      rootPath: `/tmp/${id}`,
      createdAt: "2026-12-24T00:00:00.000Z",
    })),
  )
  render(
    <AppProvider client={client} stores={stores} initialLocale="en">
      <Sidebar />
    </AppProvider>,
  )
  for (const workspaceId of ["two", "one"]) {
    fireEvent.click(screen.getByTestId(`project-more-${workspaceId}`))
    const action = await screen.findByRole("menuitem", {
      name: en.filesDrawer.openInApp("Finder"),
    })
    expect(screen.queryByText(en.filesDrawer.openInApp("Terminal"))).toBeNull()
    fireEvent.click(action)
    await waitFor(() =>
      expect(call).toHaveBeenCalledWith("workspace.openIn", {
        workspaceId,
        app: "finder",
      }),
    )
  }
  expect(
    call.mock.calls.filter(
      ([method]) => method === "workspace.listExternalApps",
    ),
  ).toHaveLength(1)
})
