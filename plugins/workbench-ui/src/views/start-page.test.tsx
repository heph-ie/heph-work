/** @vitest-environment jsdom */

import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react"
import { afterEach, expect, it, vi } from "vitest"
import { AppProvider } from "../app-context.js"
import { ChatComposer } from "../components/ChatComposer.js"
import { NavService } from "../nav.js"
import type { DaemonRpcClient } from "../rpc-client.js"
import { createWorkbenchStores } from "../stores.js"
import { StartPageView } from "./StartPageView.js"

afterEach(() => {
  cleanup()
  localStorage.clear()
})

const createdAt = "2026-12-24T00:00:00Z"
const agent = {
  id: "lead",
  name: "Lead",
  providerId: "codex",
  permissionPolicy: "full_access" as const,
  createdAt,
}

function mount(
  intercept?: (
    method: string,
    workspaceId: string,
  ) => Promise<unknown> | undefined,
) {
  const stores = createWorkbenchStores()
  const nav = new NavService(stores)
  stores.workspace.set(() =>
    ["alpha", "beta"].map((id) => ({
      id,
      name: id,
      rootPath: `/tmp/${id}`,
      createdAt,
    })),
  )
  stores.agent.set(() => [agent])
  let channel = 0
  const call = vi.fn(
    async (method: string, params: Record<string, string> = {}) => {
      const request = intercept?.(method, params.workspaceId)
      if (request) return request
      switch (method) {
        case "acp.probePresets":
          return [{ id: "codex", available: true }]
        case "worktree.inspect":
          return { isGit: true }
        case "agent.create":
          return { ...params, id: "created", createdAt }
        case "channel.create":
          return { ...params, id: `channel-${++channel}`, maxAutoHops: 5 }
        case "thread.create":
          return { ...params, id: `thread-${channel}`, createdAt }
        case "worktree.create":
          return {
            ...params,
            id: `tree-${channel}`,
            path: `/tmp/tree-${channel}`,
            status: "active",
            createdAt,
          }
        default:
          return {}
      }
    },
  )
  const uploadAttachment = vi.fn(async () => ({ id: "artifact" }))
  const endpoint = { call, uploadAttachment, endpointGeneration: 0 }
  const client = endpoint as unknown as DaemonRpcClient
  const view = (workspaceId: string) => (
    <AppProvider client={client} stores={stores} nav={nav} initialLocale="en">
      <StartPageView workspaceId={workspaceId} />
    </AppProvider>
  )
  const { rerender } = render(view("alpha"))
  return {
    stores,
    nav,
    call,
    endpoint,
    uploadAttachment,
    switchWorkspace: () => rerender(view("beta")),
    openThread: () =>
      rerender(
        <AppProvider
          client={client}
          stores={stores}
          nav={nav}
          initialLocale="en"
        >
          <ChatComposer
            workspaceId="alpha"
            threadId="thread-1"
            channelId="channel-1"
            memberAgentIds={["lead"]}
          />
        </AppProvider>,
      ),
  }
}

function send(body: string) {
  fireEvent.change(screen.getByTestId("composer-input"), {
    target: { value: body },
  })
  fireEvent.click(screen.getByTestId("composer-send"))
}

it("applies draft permissions to the new thread without changing a shared agent", async () => {
  const { call, stores } = mount()
  fireEvent.click(screen.getByTestId("composer-permissions-chip"))
  fireEvent.click(screen.getByTestId("composer-access-option-readonly"))
  send("Read the changes")
  await waitFor(() =>
    expect(call).toHaveBeenCalledWith(
      "channels.postHumanMessage",
      expect.objectContaining({
        threadId: "thread-1",
        requestId: expect.any(String),
      }),
    ),
  )
  expect(call).not.toHaveBeenCalledWith("agent.update", expect.anything())
  expect(call).toHaveBeenCalledWith(
    "thread.create",
    expect.objectContaining({ permissionPolicyCeiling: "readonly" }),
  )
  expect(stores.agent.getSnapshot()).toEqual([agent])
  expect(stores.thread.getSnapshot()[0]?.permissionPolicyCeiling).toBe(
    "readonly",
  )
})

it("drops late draft creation before it can populate or post to another daemon", async () => {
  const pending = Promise.withResolvers<unknown>()
  const { call, endpoint, stores } = mount((method) =>
    method === "channel.create" ? pending.promise : undefined,
  )
  send("Daemon A")
  await waitFor(() =>
    expect(call).toHaveBeenCalledWith("channel.create", expect.anything()),
  )
  endpoint.endpointGeneration++
  await act(async () =>
    pending.resolve({ id: "old", workspaceId: "alpha", name: "Daemon A" }),
  )
  expect(stores.channel.getSnapshot()).toEqual([])
  expect(call).not.toHaveBeenCalledWith("thread.create", expect.anything())
  expect(call).not.toHaveBeenCalledWith(
    "channels.postHumanMessage",
    expect.anything(),
  )
})

it("retries with current profile permissions without restoring a stale agent", async () => {
  let fail = true
  const { call, stores } = mount((method) => {
    if (method === "thread.create" && fail) {
      fail = false
      return Promise.reject(new Error("Thread unavailable"))
    }
  })
  send("Review")
  await screen.findByRole("alert")
  act(() =>
    stores.agent.set(() => [{ ...agent, permissionPolicy: "readonly" }]),
  )
  fireEvent.click(screen.getByTestId("composer-send"))
  await waitFor(() =>
    expect(call).toHaveBeenCalledWith(
      "channels.postHumanMessage",
      expect.objectContaining({ threadId: "thread-1" }),
    ),
  )
  expect(call).toHaveBeenCalledWith(
    "thread.create",
    expect.objectContaining({ permissionPolicyCeiling: "readonly" }),
  )
  expect(stores.agent.getSnapshot()[0]?.permissionPolicy).toBe("readonly")
})

it("keeps a materialized preset's access limit when retrying after channel creation fails", async () => {
  const { call } = mount((method) => {
    if (method === "channel.create")
      return Promise.reject(new Error("Channel unavailable"))
  })
  fireEvent.click(screen.getByTestId("start-agent-picker"))
  fireEvent.click(await screen.findByText("Codex", { selector: "span" }))
  send("Review")
  await screen.findByRole("alert")
  expect(call).toHaveBeenCalledWith(
    "agent.create",
    expect.objectContaining({ permissionPolicy: "ask" }),
  )
  fireEvent.click(screen.getByTestId("composer-permissions-chip"))
  expect(screen.getByTestId("composer-access-option-ask")).toBeTruthy()
  expect(screen.queryByTestId("composer-access-option-full_access")).toBeNull()
})

it.each(["thread.create", "worktree.create"])(
  "can discard a partially created draft after %s fails",
  async (step) => {
    let fail = true
    const { call } = mount((method) => {
      if (fail && method === step) {
        fail = false
        return Promise.reject(new Error("Creation failed"))
      }
    })
    const toggle = screen.getByTestId("start-worktree-toggle")
    await waitFor(() => expect(toggle.hasAttribute("disabled")).toBe(false))
    fireEvent.click(toggle)
    send("First")
    expect((await screen.findByRole("alert")).textContent).toContain(
      "Creation failed",
    )
    expect(
      screen.getByTestId("start-agent-picker").hasAttribute("disabled"),
    ).toBe(true)
    fireEvent.click(screen.getByRole("button", { name: "Discard draft" }))
    expect(screen.queryByRole("alert")).toBeNull()
    expect(
      screen.getByTestId("start-agent-picker").hasAttribute("disabled"),
    ).toBe(false)
    expect(
      screen.getByTestId("start-worktree-toggle").getAttribute("aria-pressed"),
    ).toBe("false")
    expect(screen.getByTestId("composer-send").hasAttribute("disabled")).toBe(
      true,
    )
    send("Second")
    await waitFor(() =>
      expect(call).toHaveBeenCalledWith(
        "channels.postHumanMessage",
        expect.objectContaining({ threadId: "thread-2", body: "Second" }),
      ),
    )
    expect(call).toHaveBeenCalledWith(
      "thread.create",
      expect.objectContaining({ channelId: "channel-2", title: "Second" }),
    )
  },
)

it("keeps the new workspace locked while a previous draft fails late", async () => {
  const alpha = Promise.withResolvers<never>()
  const beta = Promise.withResolvers<never>()
  const { call, switchWorkspace } = mount((method, id) =>
    method === "thread.create"
      ? id === "alpha"
        ? alpha.promise
        : beta.promise
      : undefined,
  )
  const creating = (workspaceId: string) =>
    waitFor(() =>
      expect(call).toHaveBeenCalledWith(
        "thread.create",
        expect.objectContaining({ workspaceId }),
      ),
    )
  send("First")
  await creating("alpha")
  switchWorkspace()
  send("Second")
  await creating("beta")
  await act(async () => alpha.reject(new Error("Old draft")))
  expect(
    screen.getByTestId("start-project-switcher").hasAttribute("disabled"),
  ).toBe(true)
  await act(async () => beta.reject(new Error("Current draft")))
  expect(screen.getByRole("alert").textContent).toContain("Current draft")
})

it("finishes a submitted draft without navigating away from the new workspace", async () => {
  const pending = Promise.withResolvers<unknown>()
  const { call, nav, switchWorkspace } = mount((method) =>
    method === "thread.create" ? pending.promise : undefined,
  )
  send("First")
  await waitFor(() =>
    expect(call).toHaveBeenCalledWith("thread.create", expect.anything()),
  )
  act(() => nav.setRoute({ kind: "start", workspaceId: "beta" }))
  switchWorkspace()
  await act(async () =>
    pending.resolve({
      id: "thread-1",
      channelId: "channel-1",
      workspaceId: "alpha",
      createdAt,
    }),
  )
  expect(call).toHaveBeenCalledWith(
    "channels.postHumanMessage",
    expect.objectContaining({ threadId: "thread-1", body: "First" }),
  )
  expect(nav.route.getSnapshot()).toEqual({
    kind: "start",
    workspaceId: "beta",
  })
})

it("locks the created thread's permissions and worktree across upload retries", async () => {
  const { call, uploadAttachment, stores } = mount()
  act(() => stores.agent.set(() => [{ ...agent, permissionPolicy: "ask" }]))
  uploadAttachment.mockRejectedValueOnce(new Error("Upload failed"))
  const toggle = screen.getByTestId("start-worktree-toggle")
  await waitFor(() => expect(toggle.hasAttribute("disabled")).toBe(false))
  fireEvent.click(toggle)
  fireEvent.change(
    document.querySelector('input[type="file"]') as HTMLInputElement,
    {
      target: { files: [new File(["a"], "file.txt")] },
    },
  )
  send("First")
  expect((await screen.findByRole("alert")).textContent).toContain(
    "Upload failed",
  )
  expect(toggle.hasAttribute("disabled")).toBe(true)
  act(() => stores.agent.set(() => [agent]))
  expect(
    screen.getByTestId("composer-permissions-chip").dataset.accessValue,
  ).toBe("ask")
  expect(
    screen.getByTestId("composer-permissions-chip").hasAttribute("disabled"),
  ).toBe(true)
  fireEvent.click(screen.getByTestId("composer-send"))
  await waitFor(() =>
    expect(call).toHaveBeenCalledWith(
      "channels.postHumanMessage",
      expect.objectContaining({
        threadId: "thread-1",
        attachmentArtifactIds: ["artifact"],
      }),
    ),
  )
  for (const method of ["channel.create", "thread.create", "worktree.create"]) {
    expect(call.mock.calls.filter(([name]) => name === method)).toHaveLength(1)
  }
})

it("forwards a selected CLI chip to the first DM turn without adding a member", async () => {
  const { call } = mount((method) => {
    if (method === "acp.probePresets")
      return Promise.resolve([
        { id: "codex", label: "Codex", available: true },
        { id: "claude-code", label: "Claude Code", available: true },
      ])
  })
  fireEvent.change(screen.getByTestId("composer-input"), {
    target: { value: "让@cc" },
  })
  fireEvent.click(await screen.findByRole("option", { name: /Claude Code/ }))
  fireEvent.click(screen.getByTestId("composer-send"))
  await waitFor(() =>
    expect(call).toHaveBeenCalledWith(
      "channels.postHumanMessage",
      expect.objectContaining({
        body: "让@Claude Code",
        delegationTargets: [
          { kind: "engine", providerId: "claude-code", label: "Claude Code" },
        ],
      }),
    ),
  )
  expect(call).toHaveBeenCalledWith(
    "channel.create",
    expect.objectContaining({ kind: "dm", memberAgentIds: ["lead"] }),
  )
})

it.each(["before", "after"])(
  "recovers a first message and its uploads rejected %s the thread mounts",
  async (timing) => {
    const post = Promise.withResolvers<unknown>()
    let first = true
    const { call, nav, openThread, uploadAttachment } = mount((method) => {
      if (method === "channels.postHumanMessage" && first) {
        first = false
        return post.promise
      }
    })
    fireEvent.change(
      document.querySelector('input[type="file"]') as HTMLInputElement,
      {
        target: { files: [new File(["a"], "report.txt")] },
      },
    )
    send("Review report")
    await waitFor(() =>
      expect(nav.route.getSnapshot()).toMatchObject({ threadId: "thread-1" }),
    )
    if (timing === "after") openThread()
    await act(async () => post.reject(new Error("Admission rejected")))
    if (timing === "before") openThread()
    expect((await screen.findByRole("alert")).textContent).toContain(
      "Admission rejected",
    )
    expect(screen.getByTestId("composer-input").textContent).toBe(
      "Review report",
    )
    expect(screen.getByText(/report.txt/)).toBeTruthy()
    await act(async () => fireEvent.click(screen.getByTestId("composer-send")))
    const posts = call.mock.calls.filter(
      ([method]) => method === "channels.postHumanMessage",
    )
    expect(posts).toHaveLength(2)
    expect(posts[1][1]).toEqual(posts[0][1])
    expect(uploadAttachment).toHaveBeenCalledTimes(1)
  },
)
