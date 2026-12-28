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
import { createClientKernel } from "../client-kernel.js"
import { DaemonRpcClient } from "../rpc-client.js"
import { createWorkbenchStores } from "../stores.js"
import { Sidebar } from "./Sidebar.js"

afterEach(cleanup)

it("groups plugin actions and passes the selected project root to each menu", async () => {
  const client = new DaemonRpcClient({
    endpoint: { url: "https://daemon.test", token: "test" },
  })
  const call = vi.spyOn(client, "call")
  const stores = createWorkbenchStores()
  const { ui } = createClientKernel(stores)
  const select = vi.fn()
  ui.register("projectMenuItem", {
    id: "test/open-in",
    getItems: ({ workspaceId, rootPath }) => [
      {
        id: "open",
        label: "Open project",
        onSelect: () => select(workspaceId, rootPath),
      },
      {
        id: "disabled",
        label: "Unavailable",
        disabled: true,
        onSelect: select,
      },
    ],
  })
  stores.workspace.set(() =>
    ["one", "two"].map((id) => ({
      id,
      name: id,
      rootPath: `/tmp/${id}`,
      createdAt: "2026-12-24T00:00:00.000Z",
    })),
  )
  render(
    <AppProvider ui={ui} client={client} stores={stores} initialLocale="en">
      <Sidebar />
    </AppProvider>,
  )
  for (const workspaceId of ["two", "one"]) {
    fireEvent.click(screen.getByTestId(`project-more-${workspaceId}`))
    const action = await screen.findByRole("menuitem", {
      name: "Open project",
    })
    expect(action.previousElementSibling?.tagName).toBe("HR")
    const disabled = screen.getByRole("menuitem", { name: "Unavailable" })
    expect(disabled.previousElementSibling).toBeNull()
    expect(disabled.hasAttribute("disabled")).toBe(true)
    fireEvent.click(action)
    await waitFor(() =>
      expect(select).toHaveBeenCalledWith(workspaceId, `/tmp/${workspaceId}`),
    )
  }
  expect(select).toHaveBeenCalledTimes(2)
  expect(call.mock.calls.map(([method]) => method)).not.toContain(
    "workspace.listExternalApps",
  )
})
