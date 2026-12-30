/** @vitest-environment jsdom */
import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from "@testing-library/react"
import { afterEach, expect, it, vi } from "vitest"
import { AppProvider } from "../app-context.js"
import { en } from "../i18n/en.js"
import type { DaemonRpcClient } from "../rpc-client.js"
import { createWorkbenchStores } from "../stores.js"
import { SettingsWorkspacesView } from "./SettingsWorkspacesView.js"

afterEach(cleanup)

function mount(
  stores = createWorkbenchStores(),
  patch = vi.fn(async (_params: unknown) => {}),
) {
  const call = vi.fn(
    async (
      method: string,
      params?: { workspaceId?: string; worktreeId?: string },
    ) => {
      switch (method) {
        case "settings.get":
          return { worktreeSetupPolicy: "auto", worktreeBranchPrefix: "heph/" }
        case "settings.patch":
          return patch(params)
        case "worktree.inspect":
          return { isGit: params?.workspaceId !== "notes" }
        case "workspace.projectConfig":
          if (params?.workspaceId === "other")
            throw new Error("Config unreadable")
          if (params?.workspaceId !== "git") return { warnings: [] }
          return {
            hasHephJson: true,
            hasWorktreeInclude: true,
            includeCount: 3,
            warnings: ["Unknown icon"],
            config: {
              defaultEnvMode: "worktree",
              worktree: { setup: "pnpm install", settle: "pnpm test" },
            },
          }
        case "worktree.status":
          return {
            isGit: true,
            activeTurns: 0,
            dirty: params?.worktreeId === "dirty",
            changedFiles: 2,
          }
        case "worktree.inspectRemoval":
          return {
            canRemove: true,
            blockers: [],
            threadIds: [],
            activeTurnIds: [],
            activeTaskIds: [],
            pendingGateIds: [],
            queuedDeliveryIds: [],
          }
      }
    },
  )
  render(
    <AppProvider
      client={{ call } as unknown as DaemonRpcClient}
      stores={stores}
      initialLocale="en"
    >
      <SettingsWorkspacesView />
    </AppProvider>,
  )
  return { call, patch }
}

it("saves only valid changed text on Enter or blur, guarding IME and preserving failed drafts", async () => {
  const pending = Promise.withResolvers<void>()
  const patch = vi
    .fn(async (_params: unknown) => {})
    .mockReturnValueOnce(pending.promise)
  mount(undefined, patch)
  const input = await screen.findByDisplayValue<HTMLInputElement>("heph/")
  expect(screen.queryByRole("button", { name: en.save })).toBeNull()
  fireEvent.blur(input)
  fireEvent.change(input, { target: { value: "../oops" } })
  fireEvent.blur(input)
  expect(screen.getByText(en.invalidBranchPrefix)).toBeTruthy()
  fireEvent.change(input, { target: { value: "feat" } })
  fireEvent.keyDown(input, { key: "Enter", keyCode: 229, isComposing: true })
  expect(patch).not.toHaveBeenCalled()
  fireEvent.keyDown(input, { key: "Enter" })
  fireEvent.blur(input)
  expect(patch).toHaveBeenCalledExactlyOnceWith({
    worktreeBranchPrefix: "feat/",
  })
  expect(screen.getByText(en.saving)).toBeTruthy()
  await act(async () => pending.reject(new Error("Disk full")))
  expect(screen.getByText("Disk full")).toBeTruthy()
  expect(input.value).toBe("feat")
  fireEvent.blur(input)
  await screen.findByText(`✓ ${en.saved}`)
  expect(input.value).toBe("feat/")
  fireEvent.keyDown(input, { key: "Enter" })
  fireEvent.blur(input)
  expect(patch).toHaveBeenCalledTimes(2)
})

it("locks the hook setting during a patch and keeps its previous value after a failed write", async () => {
  const pending = Promise.withResolvers<void>()
  const patch = vi
    .fn(async (_params: unknown) => {})
    .mockReturnValueOnce(pending.promise)
  mount(undefined, patch)
  await screen.findByDisplayValue("heph/")
  const skip = screen.getByRole("tab", { name: en.worktreeSetupSkip })
  fireEvent.click(skip)
  expect(skip.matches(":disabled")).toBe(true)
  expect(patch).toHaveBeenCalledExactlyOnceWith({ worktreeSetupPolicy: "skip" })
  await act(async () => pending.reject(new Error("Write denied")))
  expect(screen.getByText("Write denied")).toBeTruthy()
  expect(skip.getAttribute("aria-selected")).toBe("false")
  fireEvent.click(skip)
  await waitFor(() => expect(skip.getAttribute("aria-selected")).toBe("true"))
  expect(screen.queryByText("Write denied")).toBeNull()
})

it("scopes config, errors and clean worktree review to the expanded Git project", async () => {
  const stores = createWorkbenchStores()
  const createdAt = "2026-12-29T00:00:00Z"
  stores.workspace.set(() =>
    ["git", "notes", "other"].map((id) => ({
      kind: "project" as const,
      id,
      name: id,
      rootPath: `/repos/${id}`,
      createdAt,
    })),
  )
  stores.worktree.set(() =>
    ["clean", "dirty", "sibling"].map((id) => ({
      id,
      workspaceId: id === "sibling" ? "other" : "git",
      repoPath: "/repos/git",
      path: `/data/worktrees/git-abcdef/${id}`,
      branch: `feat/${id}`,
      status: "active" as const,
      createdAt,
    })),
  )
  const { call } = mount(stores)
  await screen.findByText(en.localFolder)
  expect(call).not.toHaveBeenCalledWith("worktree.status", expect.anything())
  fireEvent.click(screen.getByTestId("workspace-toggle-notes"))
  expect(screen.queryByText(/Active Worktrees/)).toBeNull()
  fireEvent.click(screen.getByTestId("workspace-toggle-other"))
  await screen.findByTestId("worktree-row-sibling")
  expect(
    within(screen.getByTestId("workspace-row-other")).getByRole("alert")
      .textContent,
  ).toBe("Config unreadable")
  fireEvent.click(screen.getByTestId("workspace-toggle-git"))
  const project = within(screen.getByTestId("workspace-row-git"))
  expect(project.getByText(/\.worktreeinclude \(3\)/)).toBeTruthy()
  for (const value of ["Unknown icon", "pnpm install", "pnpm test", "worktree"])
    expect(project.getByText(value)).toBeTruthy()
  fireEvent.click(screen.getByRole("tab", { name: en.worktreeSetupSkip }))
  await project.findByText(en.hooksSkipped)
  expect(project.getByTestId("worktree-status-dirty").textContent).toContain(
    "2 changes",
  )
  fireEvent.click(await project.findByRole("button", { name: "Clean up 1" }))
  await screen.findByTestId("worktree-confirm-clean")
  expect(screen.queryByTestId("worktree-confirm-sibling")).toBeNull()
  expect(screen.queryByTestId("worktree-confirm-dirty")).toBeNull()
  expect(call).not.toHaveBeenCalledWith("worktree.remove", expect.anything())
})
