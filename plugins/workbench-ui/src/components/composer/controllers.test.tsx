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
import { afterEach, expect, it, vi } from "vitest"
import { AppProvider } from "../../app-context.js"
import { createClientKernel } from "../../client-kernel.js"
import { en } from "../../i18n/en.js"
import type { DaemonRpcClient } from "../../rpc-client.js"
import { createWorkbenchStores } from "../../stores.js"
import { ChatComposer } from "../ChatComposer.js"

afterEach(() => {
  cleanup()
  localStorage.clear()
})

function setup(
  call: (method: string, params?: unknown) => Promise<unknown>,
  uploadAttachment?: (file: File) => Promise<{ id: string }>,
) {
  const stores = createWorkbenchStores()
  const { ui } = createClientKernel(stores)
  stores.agent.set(() => [
    {
      id: "agent",
      name: "Helper",
      providerId: "codex",
      permissionPolicy: "ask",
    } as AgentProfile,
  ])
  const client = { call, uploadAttachment, endpointGeneration: 0 }
  const composer = (threadId: string) => (
    <AppProvider
      stores={stores}
      ui={ui}
      client={client as unknown as DaemonRpcClient}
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
    stores,
    ui,
    switchCredentials: () =>
      act(() => {
        client.endpointGeneration++
        stores.daemon.set((previous) => ({ ...previous }))
      }),
    switchThread: (id = "other") => rerender(composer(id)),
    type: (value: string) => fireEvent.change(input, { target: { value } }),
    send: () => fireEvent.click(screen.getByTestId("composer-send")),
  }
}

const runningTurn = {
  id: "first",
  threadId: "thread",
  memberSessionId: "session",
  agentProfileId: "agent",
  triggerMessageId: "message",
  triggerSequence: 1,
  status: "running" as const,
  handedOff: false,
  createdAt: "2026-01-01T00:00:00Z",
}

function posts(...requests: Promise<unknown>[]) {
  const sent: Array<{
    requestId: string
    body: string
    threadId: string
    deliveryMode: string
    expectedTurnId?: string
  }> = []
  const view = setup(async (method, params) => {
    if (method !== "channels.postHumanMessage") return []
    sent.push(params as (typeof sent)[number])
    return requests.shift() ?? { outcome: "queued" }
  })
  return { ...view, sent }
}

it("scopes project targets to Bot Home drafts and skips removed projects", async () => {
  const { stores, sent, type, send, switchThread } = posts()
  const home = {
    id: "ws",
    kind: "bot_home" as const,
    botAgentId: "agent",
    name: "Helper",
    rootPath: "/bots/agent",
    createdAt: runningTurn.createdAt,
  }
  const project = {
    id: "project",
    kind: "project" as const,
    name: "Demo",
    rootPath: "/repo",
    createdAt: runningTurn.createdAt,
  }
  act(() => stores.workspace.set(() => [{ ...project, id: "ws" }]))
  expect(screen.queryByLabelText(en.targetProject)).toBeNull()
  act(() => stores.workspace.set(() => [home, project]))
  const target = () => screen.getByRole("combobox", { name: en.targetProject })
  expect(target().textContent).toBe(en.allProjects)
  fireEvent.click(target())
  expect(screen.getAllByRole("option")).toHaveLength(2)
  fireEvent.click(screen.getByRole("option", { name: /Demo/ }))
  type("Check the build")
  switchThread()
  expect(target().textContent).toBe(en.allProjects)
  switchThread("thread")
  expect(target().textContent).toBe(project.name)
  await act(async () => send())
  expect(sent[0]).toMatchObject({
    body: "Check the build",
    targetWorkspaceId: project.id,
  })
  act(() => stores.workspace.set(() => [home]))
  expect(target().textContent).toBe(en.allProjects)
  type("Hello")
  await act(async () => send())
  expect(sent[1].body).toBe("Hello")
  expect(sent[1]).not.toHaveProperty("targetWorkspaceId")
})

it("drops a selected draft target when project access is revoked", async () => {
  const { stores, sent, type, send } = posts()
  const project = {
    id: "project",
    kind: "project" as const,
    name: "Demo",
    rootPath: "/repo",
    createdAt: runningTurn.createdAt,
  }
  act(() =>
    stores.workspace.set(() => [
      { ...project, id: "ws", kind: "bot_home", botAgentId: "agent" },
      project,
      { ...project, id: "private", name: "Private" },
    ]),
  )
  const access = (projectAccess: "selected" | "none") =>
    act(() =>
      stores.agent.set(([agent]) => [
        {
          ...agent,
          kind: "role",
          botConfig: {
            codeWork: "self",
            projectAccess,
            memoryEnabled: false,
            allowedWorkspaceIds: [project.id],
          },
        },
      ]),
    )
  access("selected")
  fireEvent.click(screen.getByTestId("composer-project-target"))
  expect(screen.queryByRole("option", { name: /Private/ })).toBeNull()
  fireEvent.click(screen.getByRole("option", { name: /Demo/ }))
  type("Check the build")
  access("none")
  expect(screen.queryByTestId("composer-project-target")).toBeNull()
  await act(async () => send())
  expect(sent[0]).not.toHaveProperty("targetWorkspaceId")
})

it("follows a valid Bot default until overridden or cleared in a draft", async () => {
  const { stores, sent, type, send, switchThread } = posts()
  const home = {
    id: "ws",
    kind: "bot_home" as const,
    botAgentId: "agent",
    name: "Helper",
    rootPath: "/bots/agent",
    createdAt: runningTurn.createdAt,
  }
  const project = {
    id: "project",
    kind: "project" as const,
    name: "Demo",
    rootPath: "/repo",
    createdAt: runningTurn.createdAt,
  }
  const other = { ...project, id: "other", name: "Second", rootPath: "/second" }
  act(() => stores.workspace.set(() => [home, project, other]))
  const setDefault = (defaultWorkspaceId: string) =>
    act(() =>
      stores.agent.set(([agent]) => [
        {
          ...agent,
          botConfig: {
            codeWork: "self",
            projectAccess: "all",
            memoryEnabled: false,
            defaultWorkspaceId,
          },
        },
      ]),
    )
  const target = () => screen.getByRole("combobox", { name: en.targetProject })
  setDefault(home.id)
  expect(target().textContent).toBe(en.allProjects)
  setDefault("missing")
  expect(target().textContent).toBe(en.allProjects)
  setDefault(project.id)
  expect(target().textContent).toBe(project.name)
  type("Check the default")
  await act(async () => send())
  expect(sent[0]).toMatchObject({ targetWorkspaceId: project.id })
  fireEvent.click(target())
  fireEvent.click(screen.getByRole("option", { name: /Second/ }))
  expect(target().textContent).toBe(other.name)
  type("Use my override")
  await act(async () => send())
  expect(sent[1]).toMatchObject({ targetWorkspaceId: other.id })
  fireEvent.click(target())
  fireEvent.click(screen.getByRole("option", { name: en.noProject }))
  setDefault(other.id)
  expect(target().textContent).toBe(en.noProject)
  switchThread()
  expect(target().textContent).toBe(other.name)
  switchThread("thread")
  expect(target().textContent).toBe(en.noProject)
  type("No target")
  await act(async () => send())
  expect(sent[2]).not.toHaveProperty("targetWorkspaceId")
})

it("holds the send lock on the submitting thread until the RPC settles", async () => {
  const pending = Promise.withResolvers()
  const { input, type, send, switchThread, sent } = posts(pending.promise)
  type("one")
  send()
  switchThread()
  type("two")
  await act(async () => send())
  switchThread("thread")
  type("three")
  fireEvent.keyDown(input, { key: "Enter" })
  expect(sent.map(({ body }) => body)).toEqual(["one", "two"])
  expect(input.textContent).toBe("three")
  await act(async () => pending.resolve({ outcome: "queued" }))
  await act(async () => send())
  expect(sent.map(({ body }) => body)).toEqual(["one", "two", "three"])
})

it("queues a distinct follow-up once the original post has a running turn", async () => {
  const first = Promise.withResolvers()
  const queued = Promise.withResolvers()
  const { input, type, send, sent, stores } = posts(
    first.promise,
    queued.promise,
  )
  type("first")
  send()
  act(() => stores.turn.set(() => [runningTurn]))
  type(" first ")
  fireEvent.keyDown(input, { key: "Enter" })
  expect(sent).toHaveLength(1)
  type("second")
  fireEvent.keyDown(input, { key: "Enter" })
  expect(sent[1]).toMatchObject({ deliveryMode: "queue", body: "second" })
  expect(sent[1].requestId).not.toBe(sent[0].requestId)
  type("third")
  fireEvent.keyDown(input, { key: "Enter" })
  expect(sent).toHaveLength(2)
  await act(async () => queued.resolve({ outcome: "queued" }))
  await act(async () => send())
  expect(sent[2]).toMatchObject({ deliveryMode: "queue", body: "third" })
  await act(async () => first.resolve({ outcome: "dispatched" }))
})

it("keeps submitted context and files out of a follow-up and restores them on failure", async () => {
  const first = Promise.withResolvers()
  const sent: unknown[] = []
  const { input, stores, ui, type, send } = setup(
    async (method, params) => {
      if (method !== "channels.postHumanMessage") return []
      sent.push(params)
      return sent.length === 1 ? first.promise : { outcome: "queued" }
    },
    async (file) => ({ id: file.name }),
  )
  type("review")
  await act(async () => {
    await ui.actions.invoke("composer.attachContext", {
      title: "Issue",
      text: "Details",
      files: [new File(["log"], "logs.txt")],
    })
  })
  send()
  act(() => stores.turn.set(() => [runningTurn]))
  expect(input.textContent).toBe("")
  expect(screen.queryByText("Issue")).toBeNull()
  type("next")
  await act(async () => send())
  expect(sent[0]).toMatchObject({
    body: expect.stringContaining("Details"),
    attachmentArtifactIds: ["logs.txt"],
  })
  expect(sent[1]).toMatchObject({ body: "next", deliveryMode: "queue" })
  expect(sent[1]).not.toHaveProperty("attachmentArtifactIds")
  await act(async () => first.reject(new Error("timeout")))
  expect(screen.getByText("Issue")).toBeTruthy()
  await act(async () => send())
  expect(sent[2]).toEqual({ ...(sent[0] as object), deliveryMode: "queue" })
})

it.each([true, false])(
  "keeps the latest selection when an earlier queue send fails (back to queue %s)",
  async (backToQueue) => {
    const pending = Promise.withResolvers()
    const { input, type, send, stores, switchThread } = posts(pending.promise)
    act(() => stores.turn.set(() => [runningTurn]))
    type("original")
    send()
    fireEvent.click(screen.getByRole("combobox", { name: en.delivery }))
    fireEvent.click(screen.getByRole("option", { name: /Send note/ }))
    if (backToQueue) {
      fireEvent.click(screen.getByRole("combobox", { name: en.delivery }))
      fireEvent.click(screen.getByRole("option", { name: en.queueMessage }))
    }
    await act(async () => pending.reject(new Error("timeout")))
    switchThread()
    switchThread("thread")
    expect(input.textContent).toBe("")
    expect(
      screen.getByRole("combobox", { name: en.delivery }).textContent,
    ).toContain(backToQueue ? en.queueMessage : en.pullNote)
    fireEvent.click(screen.getByRole("button", { name: en.restoreDraft }))
    expect(input.textContent).toBe("original")
    expect(
      screen.getByRole("combobox", { name: en.delivery }).textContent,
    ).toContain(en.queueMessage)
  },
)

it("isolates failed drafts and submissions after switching credentials at the same URL", async () => {
  const pending = Promise.withResolvers()
  const { input, type, send, switchCredentials, sent } = posts(pending.promise)
  type("private request")
  send()
  type("private draft")
  switchCredentials()
  expect(input.textContent).toBe("")
  type("different account")
  await act(async () => send())
  await act(async () => pending.reject(new Error("old account")))
  expect(input.textContent).toBe("")
  expect(screen.queryByTestId("composer-error")).toBeNull()
  expect(sent.map((post) => post.body)).toEqual([
    "private request",
    "different account",
  ])
})

it("discards a local command result after a same-URL credential change", async () => {
  const result = Promise.withResolvers()
  const { input, type, send, stores, switchCredentials } = setup(
    async (method) => {
      if (method === "commands.list") return [{ name: "search" }]
      if (method === "commands.execute") return result.promise
      return []
    },
  )
  type("/search source")
  send()
  await waitFor(() => expect(input.textContent).toBe(""))
  switchCredentials()
  await act(async () => result.resolve({ ok: true, text: "private result" }))
  expect(stores.commandResult.getSnapshot()).toEqual([])
})

it("reloads models and slash commands under the new credentials", async () => {
  let account = "first"
  const { type, switchCredentials } = setup(async (method) => {
    if (method === "commands.list") return [{ name: account }]
    if (method === "acp.getSessionMeta")
      return { models: { availableModels: [{ modelId: account }] } }
    return []
  })
  const trigger = screen.getByTestId("composer-options-trigger")
  await waitFor(() => expect(trigger.textContent).toContain("first"))
  account = "second"
  await act(async () => switchCredentials())
  type("/")
  expect(trigger.textContent).toContain("second")
  expect(screen.getByTestId("slash-menu").textContent).toContain("/second")
  expect(screen.getByTestId("slash-menu").textContent).not.toContain("/first")
})

it("prevents a delayed permission rollback from replacing a new account's agent", async () => {
  const update = Promise.withResolvers()
  const { stores, switchCredentials } = setup(async (method) =>
    method === "agent.update" ? update.promise : [],
  )
  fireEvent.click(screen.getByTestId("composer-options-trigger"))
  fireEvent.click(screen.getByTestId("composer-access-option-accept_edits"))
  switchCredentials()
  act(() =>
    stores.agent.set((agents) =>
      agents.map((agent) => ({ ...agent, name: "Current" })),
    ),
  )
  await act(async () => update.reject(new Error("stale failure")))
  expect(stores.agent.getSnapshot()[0].name).toBe("Current")
})

it.each([true, false])(
  "recovers a rejected send in its original thread (return before rejection %s)",
  async (returnFirst) => {
    const pending = Promise.withResolvers()
    const { input, type, send, switchThread, sent } = posts(pending.promise)
    type("first draft")
    send()
    switchThread()
    type("another thread")
    if (returnFirst) switchThread("thread")
    await act(async () => pending.reject(new Error("offline")))
    if (!returnFirst) {
      expect(input.textContent).toBe("another thread")
      expect(screen.queryByTestId("composer-error")).toBeNull()
      switchThread("thread")
    }
    expect(input.textContent).toBe("first draft")
    expect(screen.getByTestId("composer-error").textContent).toContain(
      "offline",
    )
    await act(async () => send())
    expect(sent[0].requestId).toEqual(expect.any(String))
    expect(sent[1]).toEqual(sent[0])
    switchThread()
    expect(input.textContent).toBe("another thread")
  },
)

it("reuses the request ID only for an unedited retry, even across a turn start", async () => {
  const first = Promise.withResolvers()
  const second = Promise.withResolvers()
  const { type, send, sent, stores } = posts(first.promise, second.promise)
  type("hello")
  send()
  act(() => stores.turn.set(() => [runningTurn]))
  await act(async () => first.reject(new Error("timeout")))
  send()
  await act(async () => second.reject(new Error("timeout")))
  type("changed")
  type("hello")
  await act(async () => send())
  type("hello")
  await act(async () => send())
  const ids = sent.map((post) => post.requestId)
  expect(ids[0]).toEqual(expect.any(String))
  expect(ids[1]).toBe(ids[0])
  expect(new Set(ids).size).toBe(3)
})

it.each([true, false])(
  "abandons a queued slash send when delivery changes on the same turn (back to queue %s)",
  async (backToQueue) => {
    const commands = Promise.withResolvers()
    const sent: unknown[] = []
    const { type, send, input, stores } = setup(async (method, params) => {
      if (method === "commands.list") return commands.promise
      if (method === "channels.postHumanMessage") sent.push(params)
      return []
    })
    act(() => stores.turn.set(() => [runningTurn]))
    type("/check this")
    send()
    fireEvent.click(screen.getByRole("combobox", { name: en.delivery }))
    fireEvent.click(screen.getByRole("option", { name: /Send note/ }))
    if (backToQueue) {
      fireEvent.click(screen.getByRole("combobox", { name: en.delivery }))
      fireEvent.click(screen.getByRole("option", { name: en.queueMessage }))
    }
    await act(async () => commands.resolve([]))
    expect(sent).toHaveLength(0)
    expect(input.textContent).toBe("/check this")
    await act(async () => send())
    expect(sent).toEqual([
      {
        threadId: "thread",
        ...(backToQueue
          ? { deliveryMode: "queue" }
          : { deliveryMode: "note", expectedTurnId: "first" }),
        requestId: expect.any(String),
        body: "/check this",
      },
    ])
  },
)

it.each([true, false])(
  "ignores stale slash discovery after leaving and returning to its thread (success %s)",
  async (success) => {
    const commands = Promise.withResolvers()
    const sent: unknown[] = []
    const { type, send, input, switchThread } = setup(
      async (method, params) => {
        if (method === "commands.list") return commands.promise
        if (method === "channels.postHumanMessage") sent.push(params)
        return []
      },
    )
    type("/inspect work")
    send()
    switchThread()
    switchThread("thread")
    await act(async () =>
      success ? commands.resolve([]) : commands.reject(new Error("stale")),
    )
    expect(sent).toHaveLength(0)
    expect(input.textContent).toBe("/inspect work")
    expect(screen.queryByTestId("composer-error")).toBeNull()
  },
)

it("preserves attachment order and request ID when retrying a mixed context upload", async () => {
  const sent: unknown[] = []
  const { input, ui, type, send } = setup(
    async (method, params) => {
      if (method !== "channels.postHumanMessage") return []
      sent.push(params)
      if (sent.length === 1) throw new Error("timeout")
      return { outcome: "queued" }
    },
    async (file) => ({ id: file.name }),
  )
  const image = new File(["png"], "photo.png", { type: "image/png" })
  type("review")
  fireEvent.paste(input, { clipboardData: { files: [image] } })
  await screen.findByTestId("remove-image-photo.png")
  await act(async () => {
    await ui.actions.invoke("composer.attachContext", {
      title: "Issue",
      text: "Details",
      files: [new File(["log"], "logs.txt")],
      submit: true,
    })
  })
  expect(sent[0]).toMatchObject({
    attachmentArtifactIds: ["photo.png", "logs.txt"],
    requestId: expect.any(String),
  })
  await act(async () => send())
  expect(sent[1]).toEqual(sent[0])
})

it("leaves a direct upload staged when the turn starts before completion", async () => {
  const upload = Promise.withResolvers<{ id: string }>()
  const sent: unknown[] = []
  const { stores, ui, send } = setup(
    async (method, params) => {
      if (method === "channels.postHumanMessage") sent.push(params)
      return []
    },
    () => upload.promise,
  )
  let result: Promise<unknown> | undefined
  await act(async () => {
    result = ui.actions.invoke("composer.attachContext", {
      title: "Note",
      text: "Details",
      submit: true,
      files: [new File(["log"], "logs.txt")],
    })
  })
  act(() => stores.turn.set(() => [runningTurn]))
  await act(async () => {
    upload.resolve({ id: "artifact" })
    expect(await result).toEqual({ attached: true, submitted: false })
  })
  expect(sent).toHaveLength(0)
  await act(async () => send())
  expect(sent[0]).toMatchObject({
    deliveryMode: "queue",
    attachmentArtifactIds: ["artifact"],
  })
})

it("keeps focus in the editor and scrolls the selected agent or file into view", async () => {
  const { type, input } = setup(async (method) =>
    method === "workspace.listFiles"
      ? [{ path: "src/app.ts", name: "app.ts" }]
      : [],
  )
  type("@")
  const agent = screen.getByRole("option", { name: /Helper/ })
  const file = await screen.findByRole("option", { name: /app.ts/ })
  for (const item of [file, agent]) {
    item.scrollIntoView = vi.fn()
    expect(fireEvent.mouseDown(item)).toBe(false)
    fireEvent.keyDown(input, { key: "ArrowDown", isComposing: true })
    expect(item.getAttribute("aria-selected")).toBe("false")
    fireEvent.keyDown(input, { key: "ArrowDown" })
    expect(item.getAttribute("aria-selected")).toBe("true")
    expect(item.scrollIntoView).toHaveBeenCalledWith({ block: "nearest" })
  }
})

it("normalizes grouped and flat ACP configuration labels", async () => {
  setup(async (method) =>
    method === "acp.getSessionMeta"
      ? {
          configOptions: [
            {
              id: "model",
              currentValue: "alpha",
              options: [
                { value: "alpha", name: "  " },
                {
                  group: "group",
                  options: [{ value: "beta", name: "  Beta  " }],
                },
              ],
            },
          ],
        }
      : [],
  )
  fireEvent.click(screen.getByTestId("composer-options-trigger"))
  expect(
    (await screen.findByTestId("composer-model-option-alpha")).textContent,
  ).toBe("alpha")
  expect(screen.getByTestId("composer-model-option-beta").textContent).toBe(
    "Beta",
  )
})

it("caps existing draft roles and locks permissions when retrying after thread creation", () => {
  const stores = createWorkbenchStores()
  stores.agent.set(() => [
    {
      id: "existing",
      kind: "role",
      name: "Helper",
      providerId: "codex",
      permissionPolicy: "ask",
      createdAt: runningTurn.createdAt,
    },
  ])
  const client = { call: async () => [] } as unknown as DaemonRpcClient
  const draft = (
    leadAgentId?: string,
    locked?: AgentProfile["permissionPolicy"],
  ) => (
    <AppProvider stores={stores} client={client}>
      <ChatComposer
        draftMode
        draftEngine={{
          id: "codex",
          available: true,
          permissionPolicy: "full_access",
        }}
        draftFooterSlot={<span />}
        draftAccessLocked={locked}
        leadAgentId={leadAgentId}
        memberAgentIds={[]}
        threadId=""
        workspaceId="ws"
      />
    </AppProvider>
  )
  const { rerender } = render(draft())
  const chip = screen.getByTestId<HTMLButtonElement>(
    "composer-permissions-chip",
  )
  fireEvent.click(chip)
  fireEvent.click(screen.getByTestId("composer-access-option-full_access"))
  expect(chip.dataset.accessValue).toBe("full_access")
  rerender(draft("existing"))
  fireEvent.click(chip)
  expect(screen.queryByTestId("composer-access-option-accept_edits")).toBeNull()
  fireEvent.click(screen.getByTestId("composer-access-option-readonly"))
  rerender(draft("existing", "ask"))
  expect(chip.dataset.accessValue).toBe("ask")
  act(() =>
    stores.agent.set((agents) =>
      agents.map((agent) => ({
        ...agent,
        permissionPolicy: "readonly" as const,
      })),
    ),
  )
  expect(chip.dataset.accessValue).toBe("readonly")
  expect(chip.disabled).toBe(true)
  fireEvent.click(screen.getByTestId("composer-options-trigger"))
  expect(
    screen.getByTestId<HTMLButtonElement>("composer-access-option-readonly")
      .disabled,
  ).toBe(true)
})

it("applies a thread's lower access ceiling to the display and ACP mode", async () => {
  const requests: unknown[] = []
  const { stores } = setup(async (method, params) => {
    if (method === "acp.getSessionMeta")
      return {
        modes: {
          currentModeId: "default",
          availableModes: [
            "default",
            "read-only",
            "on-request",
            "plan",
            "code",
          ].map((id) => ({ id })),
        },
      }
    if (method === "acp.setSessionConfig") requests.push(params)
    return []
  })
  act(() =>
    stores.thread.set(() => [
      {
        id: "thread",
        channelId: "channel",
        workspaceId: "ws",
        permissionPolicyCeiling: "readonly",
        createdAt: runningTurn.createdAt,
      },
    ]),
  )
  await waitFor(() => expect(requests).toHaveLength(1))
  expect(requests[0]).toEqual({
    threadId: "thread",
    agentProfileId: "agent",
    modeId: "read-only",
  })
  const options = screen.getByTestId("composer-options-trigger")
  expect(options.dataset.accessValue).toBe("readonly")
  fireEvent.click(options)
  expect(screen.queryByTestId("composer-mode-option-code")).toBeNull()
  expect(stores.agent.getSnapshot()[0].permissionPolicy).toBe("ask")
})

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

it("groups installed engines, optional roles and files after CJK text", async () => {
  const { type, stores, input } = setup(async (method) => {
    if (method === "acp.probePresets")
      return [
        { id: "claude-code", available: true },
        { id: "antigravity", available: true },
        { id: "local", label: "Custom Engine", available: true },
        { id: "missing", available: false },
        { id: "disabled", enabled: false, available: true },
      ]
    if (method === "workspace.listFiles")
      return [{ path: "src/app.ts", name: "app.ts" }]
    return []
  })
  act(() =>
    stores.agent.set(([member]) => [
      {
        ...member,
        id: "reviewer",
        name: "Reviewer",
        description: "Claude expert",
      },
      {
        ...member,
        kind: "engine",
        id: "engine:claude-code",
        providerId: "claude-code",
        name: "Claude Code",
      },
      { ...member, kind: "engine", id: "engine-ws-codex.ask", name: "Codex" },
      { ...member, id: "unrelated", name: "Private", workspaceId: "other" },
      { ...member, id: "archived", name: "Old", archivedAt: "2026-01-01" },
      member,
    ]),
  )
  type("a@b")
  expect(screen.queryByTestId("mention-menu")).toBeNull()
  type("让@")
  const menu = screen.getByTestId("mention-menu")
  await waitFor(() => expect(menu.textContent).toContain("app.ts"))
  expect(menu.textContent).toMatch(
    /CLI Engines.*Claude Code.*Custom Engine.*Bots.*Reviewer.*Helper.*Files.*app.ts/,
  )
  expect(menu.textContent).not.toMatch(/missing|disabled|Private|Old/)
  expect(menu.querySelectorAll('[data-testid^="mention-agent-"]')).toHaveLength(
    2,
  )
  expect(
    menu.querySelectorAll('[data-testid^="mention-engine-"]'),
  ).toHaveLength(3)
  type("让@claude")
  expect(menu.textContent).toContain("Reviewer")
  expect(menu.textContent).toContain("Claude Code")
  expect(menu.textContent).not.toContain("Helper")
  expect(
    screen
      .getByTestId("mention-engine-claude-code")
      .getAttribute("aria-selected"),
  ).toBe("true")
  fireEvent.keyDown(input, { key: "ArrowDown" })
  expect(
    screen.getByTestId("mention-agent-reviewer").getAttribute("aria-selected"),
  ).toBe("true")
  for (const query of ["，@cc", "（@Claude Co", "@claude-co"]) {
    type(query)
    expect(menu.textContent).toContain("Claude Code")
  }
  type("让@agy")
  expect(menu.textContent).toContain("Antigravity")
  expect(menu.textContent).not.toContain(en.mentionRoles)
  act(() =>
    stores.agent.set((agents) => agents.filter((a) => a.kind === "engine")),
  )
  type("@")
  expect(menu.textContent).not.toContain(en.mentionRoles)
  fireEvent.keyDown(input, { key: "Escape" })
  expect(screen.queryByTestId("mention-menu")).toBeNull()
})

it("keeps retyped prose free of delegation when an earlier send fails", async () => {
  const pending = Promise.withResolvers()
  const sent: unknown[] = []
  const { type, input, send } = setup(async (method, params) => {
    if (method === "acp.probePresets")
      return [{ id: "claude-code", label: "Claude Code", available: true }]
    if (method === "channels.postHumanMessage") {
      sent.push(params)
      if (sent.length === 1) return pending.promise
    }
    return []
  })
  type("@cc")
  fireEvent.click(await screen.findByRole("option", { name: /Claude Code/ }))
  send()
  expect(sent[0]).toHaveProperty("delegationTargets")
  type("@Claude Code ")
  await act(async () => pending.reject(new Error("timeout")))
  expect(screen.getByRole("button", { name: en.restoreDraft })).toBeTruthy()
  expect(input.querySelector('[data-chip-kind="engine"]')).toBeNull()
  await act(async () => send())
  expect(sent[1]).not.toHaveProperty("delegationTargets")
})

it("retains staged uploads after a host slash command", async () => {
  const call = vi.fn(async (method: string, _params?: unknown) => {
    if (method === "commands.list")
      return [{ name: "lookup", description: "Lookup" }]
    if (method === "commands.execute") return { ok: true, text: "Done" }
    return []
  })
  const { type, send, stores } = setup(call, async () => ({ id: "image" }))
  fireEvent.change(
    document.querySelector('input[type="file"]') as HTMLInputElement,
    {
      target: {
        files: [new File(["image"], "example.png", { type: "image/png" })],
      },
    },
  )
  type("/lookup")
  await waitFor(() =>
    expect(screen.getByTestId("composer-send").hasAttribute("disabled")).toBe(
      false,
    ),
  )
  send()
  await waitFor(() =>
    expect(stores.commandResult.getSnapshot()).toHaveLength(1),
  )
  type("review")
  await act(async () => send())
  expect(call).toHaveBeenCalledWith(
    "channels.postHumanMessage",
    expect.objectContaining({ attachmentArtifactIds: ["image"] }),
  )
})

it("keeps the active mention across async reorder and falls back after removal", async () => {
  const { type, stores, input } = setup(async () => [])
  act(() =>
    stores.agent.set(([agent]) => [
      agent,
      { ...agent, id: "second", name: "Second" },
    ]),
  )
  type("@")
  const menu = screen.getByTestId("mention-menu")
  const second = screen.getByTestId("mention-agent-second")
  fireEvent.mouseEnter(second)
  await act(async () => {
    await Promise.resolve()
    stores.agent.set(([first, other]) => [other, first])
  })
  expect(input.getAttribute("aria-controls")).toBe(menu.id)
  expect(input.getAttribute("aria-expanded")).toBe("true")
  expect(input.getAttribute("aria-activedescendant")).toBe(second.id)
  expect(second.getAttribute("aria-selected")).toBe("true")
  act(() => stores.agent.set((agents) => agents.slice(1)))
  expect(input.getAttribute("aria-activedescendant")).toBe(
    screen.getByTestId("mention-agent-agent").id,
  )
  fireEvent.keyDown(input, { key: "Escape" })
  expect(input.getAttribute("aria-expanded")).toBe("false")
  expect(input.hasAttribute("aria-controls")).toBe(false)
  expect(input.hasAttribute("aria-activedescendant")).toBe(false)
})

it("queues a distinct image-only draft while the first post is pending", async () => {
  const pending = Promise.withResolvers()
  const sent: unknown[] = []
  const { stores, input, send } = setup(
    async (method, params) => {
      if (method !== "channels.postHumanMessage") return []
      sent.push(params)
      return sent.length === 1 ? pending.promise : { outcome: "queued" }
    },
    async (file) => ({ id: file.name }),
  )
  for (const name of ["first.png", "second.png"]) {
    await act(async () => {
      fireEvent.paste(input, {
        clipboardData: {
          files: [new File(["image"], name, { type: "image/png" })],
        },
      })
    })
    await act(async () => send())
    if (sent.length === 1) act(() => stores.turn.set(() => [runningTurn]))
  }
  expect(sent).toMatchObject([
    { attachmentArtifactIds: ["first.png"] },
    { attachmentArtifactIds: ["second.png"], deliveryMode: "queue" },
  ])
  await act(async () => pending.resolve({ outcome: "dispatched" }))
})

it("retains recovery through typing and another send until explicit dismissal", async () => {
  const first = Promise.withResolvers()
  const second = Promise.withResolvers()
  const { input, type, send, stores } = posts(first.promise, second.promise)
  type("original")
  send()
  act(() => stores.turn.set(() => [runningTurn]))
  type("follow-up")
  send()
  type("new draft")
  await act(async () => first.reject(new Error("first failed")))
  type("still editing")
  expect(screen.queryByTestId("composer-error")).toBeNull()
  expect(screen.getByTitle("first failed").textContent).toBe(en.restoreDraft)
  await act(async () => second.reject(new Error("second failed")))
  fireEvent.click(screen.getByRole("button", { name: en.close }))
  expect(input.textContent).toBe("still editing")
  expect(screen.getByText("second failed")).toBeTruthy()
  fireEvent.click(screen.getByRole("button", { name: en.restoreDraft }))
  expect(input.textContent).toBe("follow-up")
  expect(screen.queryByTestId("composer-error")).toBeNull()
})

it("leaves a new thread's edited draft alone on late acknowledgement", async () => {
  const pending = Promise.withResolvers()
  const { input, type, send, switchThread } = posts(pending.promise)
  type("first thread")
  send()
  switchThread()
  type("new thread")
  await act(async () => pending.resolve({ outcome: "dispatched" }))
  expect(input.textContent).toBe("new thread")
  switchThread("thread")
  expect(input.textContent).toBe("")
})

it("accepts the original active slash option after delayed plugin discovery", async () => {
  const discovery = Promise.withResolvers()
  const { input, type } = setup(async (method) =>
    method === "commands.list" ? discovery.promise : [],
  )
  type("/")
  const clear = screen.getByRole("option", { name: /\/clear/ })
  await act(async () => discovery.resolve([{ name: "discovered" }]))
  expect(screen.getAllByRole("option")[0].textContent).toContain("/discovered")
  expect(input.getAttribute("aria-activedescendant")).toBe(clear.id)
  fireEvent.keyDown(input, { key: "Tab" })
  expect(input.textContent).toBe("")
})

it("can restore an auto-filled failure after typing without duplicating images", async () => {
  const sent: unknown[] = []
  const { input, type, send } = setup(
    async (method, params) => {
      if (method !== "channels.postHumanMessage") return []
      sent.push(params)
      if (sent.length === 1) throw new Error("offline")
      return { outcome: "dispatched" }
    },
    async () => ({ id: "image" }),
  )
  type("original")
  await act(async () => {
    fireEvent.paste(input, {
      clipboardData: {
        files: [new File(["img"], "photo.png", { type: "image/png" })],
      },
    })
  })
  await act(async () => send())
  expect(input.textContent).toBe("original")
  type("changed")
  fireEvent.click(screen.getByRole("button", { name: en.restoreDraft }))
  expect(input.textContent).toBe("original")
  await act(async () => send())
  expect(sent[1]).toEqual(sent[0])
  expect(screen.queryByTestId("composer-error")).toBeNull()
})
