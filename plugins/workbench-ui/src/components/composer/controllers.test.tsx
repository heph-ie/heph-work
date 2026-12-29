/** @vitest-environment jsdom */
import type { AgentProfile } from "@heph/protocol"
import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react"
import { afterEach, expect, it } from "vitest"
import { AppProvider } from "../../app-context.js"
import type { DaemonRpcClient } from "../../rpc-client.js"
import { createWorkbenchStores } from "../../stores.js"
import { ChatComposer } from "../ChatComposer.js"

afterEach(() => {
  cleanup()
  localStorage.clear()
})

function setup(call: (method: string, params?: unknown) => Promise<unknown>) {
  const stores = createWorkbenchStores()
  stores.agent.set(() => [
    {
      id: "agent",
      name: "Helper",
      providerId: "codex",
      permissionPolicy: "ask",
    } as AgentProfile,
  ])
  const composer = (threadId: string) => (
    <AppProvider
      stores={stores}
      client={{ call } as unknown as DaemonRpcClient}
      initialLocale="en"
    >
      <ChatComposer
        workspaceId="ws"
        threadId={threadId}
        memberAgentIds={["agent"]}
      />
    </AppProvider>
  )
  const { rerender } = render(composer("thread"))
  const input = screen.getByTestId("composer-input")
  return {
    input,
    switchThread: () => rerender(composer("other")),
    type: (value: string) => fireEvent.change(input, { target: { value } }),
    send: () => fireEvent.click(screen.getByTestId("composer-send")),
  }
}

it.each([true, false])(
  "rolls back both failed model changes to the server baseline (latest first: %s)",
  async (latestFirst) => {
    const requests = [Promise.withResolvers(), Promise.withResolvers()]
    let next = 0
    setup(async (method) => {
      if (method === "acp.getSessionMeta")
        return {
          models: {
            currentModelId: "a",
            availableModels: ["a", "b", "c"].map((modelId) => ({ modelId })),
          },
        }
      if (method === "acp.setSessionConfig") return requests[next++].promise
      return []
    })
    fireEvent.click(await screen.findByTestId("composer-options-trigger"))
    fireEvent.click(await screen.findByTestId("composer-model-option-b"))
    fireEvent.click(screen.getByTestId("composer-model-option-c"))
    expect(next).toBe(2)
    for (const i of latestFirst ? [1, 0] : [0, 1])
      await act(async () => requests[i].reject(new Error("denied")))
    expect(
      screen
        .getByTestId("composer-model-option-a")
        .getAttribute("aria-pressed"),
    ).toBe("true")
  },
)

it("restores a failed slash command with its original whitespace", async () => {
  const { input, type, send } = setup(async (method) =>
    method === "commands.list"
      ? [{ name: "lookup" }]
      : method === "commands.execute"
        ? { ok: false, error: "lookup failed" }
        : [],
  )
  type("/lookup two  words")
  send()
  expect((await screen.findByTestId("composer-error")).textContent).toContain(
    "lookup failed",
  )
  expect(input.textContent).toBe("/lookup two  words")
})

it("keeps new typing until the user restores a rejected message", async () => {
  const post = Promise.withResolvers()
  const { input, type, send } = setup(async (method) =>
    method === "channels.postHumanMessage" ? post.promise : [],
  )
  type("first")
  send()
  type("second")
  await act(async () => post.reject(new Error("offline")))
  expect(input.textContent).toBe("second")
  fireEvent.click(screen.getByRole("button", { name: "Restore draft" }))
  expect(input.textContent).toBe("first")
})

it("drops old file matches while searching and ignores late results", async () => {
  const requests = [
    Promise.withResolvers(),
    Promise.withResolvers(),
    Promise.withResolvers(),
  ]
  let next = 0
  const { type } = setup(async (method) =>
    method === "workspace.listFiles" ? requests[next++].promise : [],
  )
  type("@a")
  await waitFor(() => expect(next).toBe(1))
  await act(async () => requests[0].resolve([{ path: "a", name: "a" }]))
  expect(screen.getByTestId("mention-menu")).toBeTruthy()
  type("@ab")
  expect(screen.queryByTestId("mention-menu")).toBeNull()
  await waitFor(() => expect(next).toBe(2))
  type("@abc")
  await waitFor(() => expect(next).toBe(3))
  await act(async () => requests[2].resolve([{ path: "abc", name: "abc" }]))
  await act(async () => requests[1].resolve([{ path: "ab", name: "ab" }]))
  expect(screen.getByTestId("mention-menu").textContent).toContain("abc")
})

it("does not restore a failed post into another thread", async () => {
  const post = Promise.withResolvers()
  const { input, type, send, switchThread } = setup(async (method) =>
    method === "channels.postHumanMessage" ? post.promise : [],
  )
  type("private")
  send()
  switchThread()
  await act(async () => post.reject(new Error("offline")))
  expect(input.textContent).toBe("")
  expect(screen.queryByTestId("composer-error")).toBeNull()
})

it("moves the current draft into the main editor before the drawer's close transition ends", () => {
  const stores = createWorkbenchStores()
  const client = { call: async () => [] } as unknown as DaemonRpcClient
  const view = (panes: string[]) => (
    <AppProvider stores={stores} client={client}>
      {panes.map((pane) => (
        <ChatComposer
          key={pane}
          workspaceId="ws"
          threadId="child"
          memberAgentIds={[]}
          isSubagent={pane === "drawer"}
        />
      ))}
    </AppProvider>
  )
  const { rerender } = render(view(["drawer"]))
  const value = () =>
    screen.getAllByTestId<HTMLInputElement>("composer-input")[0].value
  fireEvent.change(screen.getByTestId("composer-input"), {
    target: { value: "Before detach" },
  })
  rerender(view(["main", "drawer"]))
  expect(value()).toBe("Before detach")
  fireEvent.change(screen.getAllByTestId("composer-input")[0], {
    target: { value: "Updated draft" },
  })
  rerender(view(["main"]))
  expect(value()).toBe("Updated draft")
  rerender(view([]))
  rerender(view(["main"]))
  expect(value()).toBe("Updated draft")
})
