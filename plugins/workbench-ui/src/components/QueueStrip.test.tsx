/** @vitest-environment jsdom */
import type { MessageDelivery } from "@heph/protocol"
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
import { en } from "../i18n/en.js"
import { dispatchInsertComposerQuote } from "../lib/ui-events.js"
import { createToastController } from "../primitives/Toaster.js"
import type { DaemonRpcClient } from "../rpc-client.js"
import { createWorkbenchStores } from "../stores.js"
import { ChatComposer } from "./ChatComposer.js"

afterEach(cleanup)

const item: MessageDelivery = {
  id: "q1",
  threadId: "thread",
  channelId: "channel",
  body: "first",
  kind: "queue",
  status: "queued",
  position: 0,
  revision: 2,
  requestId: "req",
  agentProfileId: "agent",
  createdAt: "2026-01-01T00:00:00Z",
  updatedAt: "2026-01-01T00:00:00Z",
}

function setup(...rows: MessageDelivery[]) {
  const stores = createWorkbenchStores()
  stores.messageDeliveries.set(() => rows)
  stores.agent.set(() => [
    {
      id: "agent",
      name: "Pilot",
      workspaceId: "ws",
      providerId: "codex",
      permissionPolicy: "ask",
      createdAt: item.createdAt,
    },
  ])
  const call = vi.fn(
    async (_method: string, _params: unknown): Promise<unknown> => ({}),
  )
  const toast = createToastController()
  const view = (threadId: string) => (
    <AppProvider
      stores={stores}
      toast={toast}
      client={{ call } as unknown as DaemonRpcClient}
    >
      <ChatComposer
        threadId={threadId}
        memberAgentIds={["agent"]}
        workspaceId="ws"
      />
    </AppProvider>
  )
  const { rerender } = render(view("thread"))
  return {
    stores,
    call,
    toast,
    switchThread: (id: string) => rerender(view(id)),
  }
}
function button(name: string) {
  return screen.getByRole("button", { name })
}
function editBody(value: string) {
  fireEvent.click(button(en.queueEdit))
  fireEvent.change(screen.getByRole("textbox", { name: en.queueEdit }), {
    target: { value },
  })
}

it("uses the bare engine's display name for a queued follow-up", () => {
  const agentProfileId = "engine-ws-Y29kZXg.ask"
  const { stores } = setup({ ...item, agentProfileId })
  act(() =>
    stores.message.set(() => [
      {
        id: "notice",
        threadId: "parent",
        sequence: 1,
        authorType: "system",
        authorLabel: "system",
        body: "Delegated",
        createdAt: item.createdAt,
        hopCount: 0,
        notice: {
          kind: "delegation_started",
          taskId: "task",
          childThreadId: item.threadId,
          title: "Review",
          targetAgentProfileId: agentProfileId,
          targetAgentName: "codex",
          isolation: "shared",
        },
      },
    ]),
  )
  const queue = screen.getByRole("region", { name: "Queue" })
  expect(queue.textContent).toContain("Codex")
  expect(queue.textContent).not.toContain(agentProfileId)
})

it("expires a vanished edit and unlocks the next row without touching the composer", () => {
  const { stores, toast } = setup(item)
  const composer = screen.getByTestId("composer-input") as HTMLInputElement
  fireEvent.change(composer, { target: { value: "unsent" } })
  editBody("unfinished")
  act(() => stores.messageDeliveries.set(() => []))
  act(() =>
    stores.messageDeliveries.set(() => [{ ...item, id: "q2", body: "second" }]),
  )
  fireEvent.click(button(en.queueEdit))
  expect(screen.getByDisplayValue("second")).toBeTruthy()
  expect(toast.store.getSnapshot()).toHaveLength(0)
  expect(composer.value).toBe("unsent")
})

it("keeps dirty edits by delivery across remounts and clears them on cancel or save", async () => {
  const other = { ...item, threadId: "other", id: "other", body: "other" }
  const { stores, switchThread, call } = setup(item, other)
  editBody("first draft")
  switchThread("other")
  editBody("other draft")
  act(() =>
    stores.messageDeliveries.set(() => [
      other,
      { ...item, body: "remote edit", revision: 3, position: 2 },
    ]),
  )
  switchThread("thread")
  expect(screen.getByDisplayValue("first draft")).toBeTruthy()
  await act(async () => fireEvent.click(button(en.save)))
  expect(call).toHaveBeenCalledWith("delivery.edit", {
    threadId: "thread",
    id: "q1",
    revision: 2,
    body: "first draft",
  })
  switchThread("other")
  expect(screen.getByDisplayValue("other draft")).toBeTruthy()
  fireEvent.click(button(en.cancel))
  switchThread("thread")
  expect(screen.queryByRole("textbox", { name: en.queueEdit })).toBeNull()
  switchThread("other")
  expect(screen.queryByRole("textbox", { name: en.queueEdit })).toBeNull()
})

it("follows refreshed queue contents until the editor becomes dirty", () => {
  const { stores } = setup(item)
  fireEvent.click(button(en.queueEdit))
  act(() =>
    stores.messageDeliveries.set(() => [
      { ...item, revision: 3, body: "remote edit" },
    ]),
  )
  expect(screen.getByDisplayValue("remote edit")).toBeTruthy()
  act(() => stores.messageDeliveries.set(() => []))
  expect((screen.getByTestId("composer-input") as HTMLInputElement).value).toBe(
    "",
  )
})

it("keeps a saving edit locked across a thread switch until its request resolves", async () => {
  const { switchThread, call } = setup(item)
  editBody("saving")
  const save = Promise.withResolvers<void>()
  call.mockReturnValueOnce(save.promise)
  fireEvent.click(button(en.save))
  switchThread("other")
  switchThread("thread")
  expect(
    (screen.getByDisplayValue("saving") as HTMLTextAreaElement).disabled,
  ).toBe(true)
  await act(async () => save.resolve())
  expect(screen.queryByRole("textbox", { name: en.queueEdit })).toBeNull()
})

it("expires detached drafts when the delivery disappears before a remount", () => {
  const { switchThread, stores } = setup(item)
  editBody("expired")
  switchThread("other")
  act(() => stores.messageDeliveries.set(() => []))
  act(() => stores.messageDeliveries.set(() => [{ ...item }]))
  switchThread("thread")
  expect(screen.queryByRole("textbox", { name: en.queueEdit })).toBeNull()
  fireEvent.click(button(en.queueEdit))
  expect(screen.getByDisplayValue("first")).toBeTruthy()
})

it("keeps a dirty edit on transport failure and closes it on confirmed removal", async () => {
  const { call, stores } = setup(item)
  editBody("unfinished")
  call
    .mockRejectedValueOnce(new Error("offline"))
    .mockRejectedValueOnce(new Error("offline"))
  await act(async () => fireEvent.click(button(en.save)))
  expect(screen.getByDisplayValue("unfinished")).toBeTruthy()
  call.mockRejectedValueOnce(new Error("gone")).mockResolvedValueOnce([])
  await act(async () => fireEvent.click(button(en.save)))
  expect(screen.queryByRole("textbox", { name: en.queueEdit })).toBeNull()
  expect(stores.messageDeliveries.getSnapshot()).toEqual([])
})

it("edits with the original revision and guards CJK confirmation Enter", async () => {
  const { call, stores } = setup(item)
  fireEvent.click(button(en.queueEdit))
  const editor = screen.getByRole("textbox", { name: en.queueEdit })
  fireEvent.change(editor, { target: { value: "下一步" } })
  act(() => stores.messageDeliveries.set(() => [{ ...item, revision: 3 }]))
  fireEvent.keyDown(editor, { key: "Enter", keyCode: 229 })
  expect(call).not.toHaveBeenCalledWith("delivery.edit", expect.anything())
  await act(async () => {
    fireEvent.keyDown(editor, { key: "Enter" })
  })
  expect(call).toHaveBeenCalledWith("delivery.edit", {
    threadId: "thread",
    id: "q1",
    revision: 2,
    body: "下一步",
  })
})

it("preserves both the unsent draft and a racing edit when a worker claims it", () => {
  const { stores, toast, call } = setup(item)
  const composer = screen.getByTestId("composer-input") as HTMLInputElement
  fireEvent.change(composer, { target: { value: "other draft" } })
  fireEvent.click(button(en.queueEdit))
  fireEvent.change(screen.getByRole("textbox", { name: en.queueEdit }), {
    target: { value: "edited" },
  })
  act(() =>
    stores.messageDeliveries.set(() => [
      { ...item, status: "claimed", revision: 3 },
    ]),
  )
  expect(toast.store.getSnapshot().at(-1)?.title).toBe(en.queueStarted)
  expect(composer.value).toBe("other draft\nedited")
  expect(call).not.toHaveBeenCalledWith(
    "channels.postHumanMessage",
    expect.anything(),
  )
})

it("orders the entire queue, collapses overflow and withdraws a specific row", async () => {
  const { call } = setup(
    { ...item, id: "q3", body: "third", position: 3 },
    { ...item, id: "q2", body: "second", position: 1 },
    { ...item, attachments: ["image"] },
    { ...item, id: "other", threadId: "other", body: "hidden" },
  )
  expect(screen.queryByText("third")).toBeNull()
  expect(screen.getByLabelText(en.queueAttachments)).toBeTruthy()
  expect(screen.getAllByText("Pilot").length).toBeGreaterThanOrEqual(2)
  await act(async () => {
    fireEvent.click(button(en.queuePromote))
  })
  expect(call).toHaveBeenCalledWith("delivery.reorder", {
    threadId: "thread",
    ids: ["q2", "q1", "q3"],
  })
  fireEvent.click(button(`${en.showMore} (+1)`))
  expect(screen.getByText("third")).toBeTruthy()
  expect(screen.queryByText("hidden")).toBeNull()
  await act(async () => {
    fireEvent.click(
      screen.getAllByRole("button", { name: en.queueWithdraw })[2],
    )
  })
  expect(call).toHaveBeenCalledWith("delivery.cancel", {
    threadId: "thread",
    id: "q3",
  })
})

it.each([
  [en.queueResume, "resume"],
  [en.queueDiscard, "discard"],
])("offers %s only when paused", async (label, op) => {
  const { call, stores } = setup(item)
  expect(screen.queryByText(en.queuePaused)).toBeNull()
  act(() => stores.messageDeliveries.set(() => [{ ...item, status: "paused" }]))
  expect(screen.getByText(en.queuePaused)).toBeTruthy()
  await act(async () => {
    fireEvent.click(button(label))
  })
  expect(call).toHaveBeenCalledWith(`delivery.${op}`, { threadId: "thread" })
})

it("separates unread, fetched and expired note receipts and only requeues expired notes", async () => {
  const note = { ...item, kind: "note" as const }
  const { stores, call } = setup(note)
  expect(screen.getByText(en.notePending)).toBeTruthy()
  act(() =>
    stores.messageDeliveries.set(() => [{ ...note, status: "fetched" }]),
  )
  expect(screen.getByText(en.noteFetched)).toBeTruthy()
  expect(screen.queryByText(en.queueRequeue)).toBeNull()
  act(() =>
    stores.messageDeliveries.set(() => [{ ...note, status: "expired" }]),
  )
  expect(screen.getByText(en.noteExpired)).toBeTruthy()
  await act(async () => {
    fireEvent.click(button(en.queueRequeue))
  })
  expect(call).toHaveBeenCalledWith("delivery.promote", {
    threadId: "thread",
    id: "q1",
  })
})

it("queues by default during a turn and reports Stop separately without losing a draft", async () => {
  const { stores, call, toast } = setup(item)
  act(() =>
    stores.turn.set(() => [
      {
        id: "turn",
        threadId: "thread",
        memberSessionId: "session",
        agentProfileId: "agent",
        triggerMessageId: "m",
        triggerSequence: 1,
        status: "running",
        handedOff: false,
        createdAt: item.createdAt,
      },
    ]),
  )
  const editor = screen.getByTestId("composer-input") as HTMLInputElement
  fireEvent.change(editor, { target: { value: "next" } })
  call.mockResolvedValueOnce({ outcome: "queued" })
  fireEvent.click(button(en.queueMessage))
  expect(call).toHaveBeenCalledWith("channels.postHumanMessage", {
    threadId: "thread",
    body: "next",
    deliveryMode: "queue",
    requestId: expect.any(String),
  })
  await waitFor(() =>
    expect(toast.store.getSnapshot().at(-1)?.title).toBe(en.queued),
  )
  fireEvent.change(editor, { target: { value: "working draft" } })
  call.mockResolvedValueOnce({
    stoppedTurns: 1,
    cancelledTasks: 2,
    pausedDeliveries: 1,
  })
  fireEvent.click(screen.getByTestId("composer-stop"))
  await waitFor(() =>
    expect(toast.store.getSnapshot().at(-1)?.title).toBe(
      en.stopReceipt(1, 2, 1),
    ),
  )
  expect(editor.value).toBe("working draft")
})

it("reconciles a rejected edit before the dispatch event arrives", async () => {
  const { call, toast } = setup(item)
  fireEvent.click(button(en.queueEdit))
  fireEvent.change(screen.getByRole("textbox", { name: en.queueEdit }), {
    target: { value: "late edit" },
  })
  call
    .mockRejectedValueOnce(new Error("conflict"))
    .mockResolvedValueOnce([{ ...item, status: "dispatched", revision: 3 }])
  await act(async () => {
    fireEvent.click(button(en.save))
  })
  expect(call).toHaveBeenCalledWith("delivery.list", { threadId: "thread" })
  expect(toast.store.getSnapshot().at(-1)?.title).toBe(en.queueStarted)
  expect((screen.getByTestId("composer-input") as HTMLInputElement).value).toBe(
    "late edit",
  )
})

it.each([2, 4])(
  "reconciles by id after row replacement at revision %i without overwriting newer events",
  async (revision) => {
    const { stores, call } = setup(item)
    editBody("local draft")
    const listing = Promise.withResolvers<MessageDelivery[]>()
    call
      .mockRejectedValueOnce(new Error("conflict"))
      .mockReturnValueOnce(listing.promise)
    await act(async () => fireEvent.click(button(en.save)))
    expect(call).toHaveBeenCalledWith("delivery.list", { threadId: "thread" })
    const current = { ...item, revision }
    act(() => stores.messageDeliveries.set(() => [current]))
    const dispatched = { ...item, revision: 3, status: "dispatched" as const }
    await act(async () => listing.resolve([dispatched]))
    expect(stores.messageDeliveries.getSnapshot()).toEqual([
      revision === 2 ? dispatched : current,
    ])
    expect(
      (screen.getByTestId("composer-input") as HTMLInputElement).value,
    ).toBe("local draft")
  },
)

function startNote(stores: ReturnType<typeof createWorkbenchStores>) {
  const turn = {
    id: "turn",
    threadId: "thread",
    memberSessionId: "session",
    agentProfileId: "agent",
    triggerMessageId: "m",
    triggerSequence: 1,
    status: "running" as const,
    handedOff: false,
    createdAt: item.createdAt,
  }
  act(() => stores.turn.set(() => [turn]))
  const editor = screen.getByTestId("composer-input") as HTMLInputElement
  fireEvent.change(editor, { target: { value: "note for first turn" } })
  fireEvent.click(screen.getByRole("combobox", { name: en.delivery }))
  fireEvent.click(screen.getByRole("option", { name: /Send note/ }))
  return { turn, editor }
}

it("keeps an expired note blocked when a message is inserted into its thread", async () => {
  const { stores, call } = setup()
  const { turn, editor } = startNote(stores)
  act(() => stores.turn.set(() => [{ ...turn, id: "next" }]))
  act(() => dispatchInsertComposerQuote("quoted text", "thread"))
  expect(editor.value).toBe("note for first turn\nquoted text")
  await act(async () => fireEvent.keyDown(editor, { key: "Enter" }))
  expect(call).not.toHaveBeenCalledWith(
    "channels.postHumanMessage",
    expect.anything(),
  )
  fireEvent.click(button(en.queueRequeue))
  await act(async () => fireEvent.click(button(en.queueMessage)))
  expect(call).toHaveBeenCalledWith("channels.postHumanMessage", {
    threadId: "thread",
    body: "note for first turn\nquoted text",
    deliveryMode: "queue",
    requestId: expect.any(String),
  })
})

it.each(["active", "expired", "expired in another thread"])(
  "keeps a racing queue edit separate from a note (%s)",
  async (state) => {
    const { stores, call, switchThread } = setup(item)
    const expired = state !== "active"
    const away = state === "expired in another thread"
    fireEvent.click(button(en.queueEdit))
    fireEvent.change(screen.getByRole("textbox", { name: en.queueEdit }), {
      target: { value: "recovered edit" },
    })
    const save = Promise.withResolvers<unknown>()
    call.mockReturnValueOnce(save.promise)
    fireEvent.click(button(en.save))
    const { turn, editor } = startNote(stores)
    if (expired) act(() => stores.turn.set(() => [{ ...turn, id: "next" }]))
    if (away) switchThread("other")
    act(() => stores.messageDeliveries.set(() => [{ ...item, revision: 3 }]))
    await act(async () => save.reject(new Error("stale edit")))
    if (away) {
      expect(editor.value).toBe("")
      expect(screen.queryByText("recovered edit")).toBeNull()
      switchThread("thread")
    }
    expect(editor.value).toBe("note for first turn")
    expect(screen.getByText("recovered edit")).toBeTruthy()
    expect((button("Restore queue edit") as HTMLButtonElement).disabled).toBe(
      true,
    )
    if (expired) {
      await act(async () => fireEvent.keyDown(editor, { key: "Enter" }))
      expect(call).not.toHaveBeenCalledWith(
        "channels.postHumanMessage",
        expect.anything(),
      )
      fireEvent.click(button(en.queueRequeue))
      expect((button("Restore queue edit") as HTMLButtonElement).disabled).toBe(
        true,
      )
    }
    await act(async () => fireEvent.click(screen.getByTestId("composer-send")))
    expect(call).toHaveBeenCalledWith("channels.postHumanMessage", {
      threadId: "thread",
      body: "note for first turn",
      requestId: expect.any(String),
      ...(expired
        ? { deliveryMode: "queue" }
        : { deliveryMode: "note", expectedTurnId: "turn" }),
    })
    fireEvent.click(button("Restore queue edit"))
    expect(editor.value).toBe("recovered edit")
  },
)

it.each([true, false])(
  "restores a rejected note with its original turn until explicitly promoted (retyped %s)",
  async (retyped) => {
    const { stores, call } = setup()
    const { turn, editor } = startNote(stores)
    const request = Promise.withResolvers<unknown>()
    call.mockReturnValueOnce(request.promise)
    fireEvent.click(screen.getByTestId("composer-send"))
    act(() => stores.turn.set(() => [{ ...turn, id: "next" }]))
    if (retyped)
      fireEvent.change(editor, { target: { value: "note for first turn" } })
    await act(async () => request.reject(new Error("No matching active turn")))
    expect(editor.value).toBe("note for first turn")
    fireEvent.keyDown(editor, { key: "Enter" })
    expect(
      call.mock.calls.filter(
        ([method]) => method === "channels.postHumanMessage",
      ),
    ).toEqual([
      [
        "channels.postHumanMessage",
        {
          threadId: "thread",
          body: "note for first turn",
          deliveryMode: "note",
          expectedTurnId: "turn",
          requestId: expect.any(String),
        },
      ],
    ])
    fireEvent.click(button(en.queueRequeue))
    await act(async () => fireEvent.click(button(en.queueMessage)))
    expect(call).toHaveBeenCalledWith("channels.postHumanMessage", {
      threadId: "thread",
      body: "note for first turn",
      deliveryMode: "queue",
      requestId: expect.any(String),
    })
  },
)

it("does not duplicate a successful edit dispatched while saving", async () => {
  const { call, toast, stores } = setup(item)
  fireEvent.click(button(en.queueEdit))
  fireEvent.change(screen.getByRole("textbox", { name: en.queueEdit }), {
    target: { value: "edited" },
  })
  const save = Promise.withResolvers<void>()
  call.mockReturnValueOnce(save.promise)
  fireEvent.click(button(en.save))
  act(() =>
    stores.messageDeliveries.set(() => [
      { ...item, status: "dispatched", body: "edited", revision: 4 },
    ]),
  )
  await act(async () => save.resolve())
  expect(toast.store.getSnapshot()).toHaveLength(0)
  expect((screen.getByTestId("composer-input") as HTMLInputElement).value).toBe(
    "",
  )
})

it("exposes the queue impact, blocks duplicate Stops and retries a failure", async () => {
  const { call, toast } = setup(item)
  const pending = Promise.withResolvers<void>()
  call.mockReturnValueOnce(pending.promise)
  const stop = screen.getByTestId("composer-stop") as HTMLButtonElement
  expect(stop.title).toBe(en.stopScope(0, 1))
  fireEvent.click(stop)
  expect(stop.disabled).toBe(true)
  expect(stop.title).toBe(en.stopping)
  fireEvent.click(stop)
  await act(async () => pending.reject(new Error("daemon unavailable")))
  const failure = toast.store.getSnapshot().at(-1)
  expect(failure?.title).toBe("daemon unavailable")
  expect(stop.disabled).toBe(false)
  call.mockResolvedValueOnce({
    stoppedTurns: 0,
    cancelledTasks: 0,
    pausedDeliveries: 1,
  })
  await act(async () => failure?.action?.onClick())
  expect(
    call.mock.calls.filter(([method]) => method === "channels.stopThread"),
  ).toHaveLength(2)
  expect(toast.store.getSnapshot().at(-1)?.title).toBe(en.stopReceipt(0, 0, 1))
})
