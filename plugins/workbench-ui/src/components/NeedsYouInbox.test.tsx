/** @vitest-environment jsdom */
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react"
import { afterEach, expect, it, vi } from "vitest"
import { AppProvider } from "../app-context.js"
import type { DaemonRpcClient } from "../rpc-client.js"
import { createWorkbenchStores } from "../stores.js"
import { NeedsYouInbox } from "./NeedsYouInbox.js"

afterEach(cleanup)

function setup(options: unknown[]) {
  const stores = createWorkbenchStores()
  stores.gate.set(() => [
    {
      id: "perm",
      workspaceId: "ws",
      threadId: "thread",
      status: "pending",
      kind: "permission",
      title: "Run tests",
      payload: { request: { options } },
      createdAt: "2026-12-25T01:00:00.000Z",
    },
  ])
  const call = vi.fn().mockResolvedValue({})
  render(
    <AppProvider
      stores={stores}
      client={{ call } as unknown as DaemonRpcClient}
      initialLocale="zh-CN"
    >
      <NeedsYouInbox onClose={() => {}} />
    </AppProvider>,
  )
  return { call, stores }
}

const persistent = { kind: "reject_always", optionId: "never", name: "批准" }
const once = { kind: "allow_once", optionId: "ok", name: "批准" }

it("shows argv, the working directory and every distinct ACP resource in the inbox", () => {
  const { stores } = setup([once])
  const payload = {
    request: {
      options: [once],
      title: "Check changes",
      raw: {
        toolCall: {
          locations: [null, { path: "a.ts" }, { path: "b.ts" }],
          rawInput: { cmd: ["cat", "file name"], cwd: "/repo", path: "a.ts" },
        },
      },
    },
    reasonCode: 42,
  }
  act(() => stores.gate.set(([gate]) => [{ ...gate, payload }]))
  expect(screen.getByText('["cat","file name"]')).toBeTruthy()
  expect(screen.getByText("工作目录")).toBeTruthy()
  expect(screen.getByText("/repo")).toBeTruthy()
  expect(screen.getByText("a.ts")).toBeTruthy()
  expect(screen.getByText("b.ts")).toBeTruthy()
  expect(screen.getByText("Check changes")).toBeTruthy()
  expect(screen.getByText("42")).toBeTruthy()
  fireEvent.change(screen.getByTestId("needs-you-search"), {
    target: { value: "b.ts" },
  })
  expect(screen.getByTestId("needs-you-item-perm")).toBeTruthy()
})

it("shows plugin identity without exposing internal plugin fields", () => {
  const { stores } = setup([])
  const payload = {
    source: "plugin_tool",
    pluginId: "notes",
    toolName: "add_note",
    detail: "Save note",
    internal: "private metadata",
  }
  act(() => stores.gate.set(([gate]) => [{ ...gate, payload }]))
  expect(screen.getByText("notes · add_note")).toBeTruthy()
  expect(screen.getByText("Save note")).toBeTruthy()
  expect(screen.queryByText("private metadata")).toBeNull()
  expect(screen.queryByTestId("needs-you-approve-session")).toBeNull()
})

it("requires an explicit choice for persistent ACP decisions in the inbox", async () => {
  const { call, stores } = setup([
    persistent,
    { ...once, kind: "allow_always" },
  ])
  await act(async () => fireEvent.keyDown(document.body, { key: "Enter" }))
  expect(call).not.toHaveBeenCalled()
  expect(screen.queryByTestId("needs-you-note-input")).toBeNull()
  expect(screen.getByRole("button", { name: "始终允许" })).toBeTruthy()
  call.mockResolvedValueOnce({
    ...stores.gate.getSnapshot()[0],
    status: "resolved",
    resolution: { outcome: "reject_always", optionId: "never" },
  })
  await act(async () =>
    fireEvent.click(screen.getByRole("button", { name: "始终拒绝" })),
  )
  expect(call.mock.calls).toEqual([
    [
      "gate.resolve",
      {
        gateId: "perm",
        resolution: { outcome: "reject_always", optionId: "never" },
      },
    ],
  ])
  fireEvent.click(screen.getByRole("tab", { name: "已处理" }))
  expect(screen.getByTestId("needs-you-resolution").textContent).toContain(
    "始终拒绝",
  )
})

it("binds the inbox Enter shortcut only to an unambiguous one-time allowance", async () => {
  const { call } = setup([persistent, once])
  await act(async () => fireEvent.keyDown(document.body, { key: "Enter" }))
  expect(call.mock.calls).toEqual([
    [
      "gate.resolve",
      {
        gateId: "perm",
        resolution: { outcome: "allow_once", optionId: "ok" },
      },
    ],
  ])
})

it("requires a choice among multiple one-time ACP offers and supports cancellation", async () => {
  const { call, stores } = setup([once, { ...once, optionId: "other" }])
  await act(async () => fireEvent.keyDown(document.body, { key: "Enter" }))
  expect(call).not.toHaveBeenCalled()
  expect(screen.getByRole("button", { name: /允许一次.*other/ })).toBeTruthy()
  call.mockResolvedValueOnce(true)
  await act(async () => fireEvent.click(screen.getByTestId("needs-you-cancel")))
  expect(call.mock.calls).toEqual([["gate.cancel", { gateId: "perm" }]])
  expect(stores.gate.getSnapshot()[0].status).toBe("cancelled")
})

it("does not restore an old ACP gate after switching daemons during cancellation", async () => {
  const { call, stores } = setup([persistent])
  const cancelled = Promise.withResolvers<boolean>()
  call.mockReturnValueOnce(cancelled.promise)
  fireEvent.click(screen.getByTestId("needs-you-cancel"))
  act(() => stores.resetEphemeral())
  await act(async () => cancelled.resolve(true))
  expect(stores.gate.getSnapshot()).toEqual([])
})

it("approves only one of three pending gates when Enter is held", async () => {
  const { call, stores } = setup([once])
  const [first] = stores.gate.getSnapshot()
  act(() =>
    stores.gate.set(() => [
      first,
      { ...first, id: "second" },
      { ...first, id: "third" },
    ]),
  )
  call.mockImplementation(async (_, { gateId }) => ({
    ...first,
    id: gateId,
    status: "resolved",
  }))
  for (const repeat of [false, true, true]) {
    await act(async () =>
      fireEvent.keyDown(document.body, { key: "Enter", repeat }),
    )
  }
  expect(call).toHaveBeenCalledTimes(1)
  expect(
    stores.gate.getSnapshot().filter((g) => g.status === "pending"),
  ).toHaveLength(2)
  await act(async () => fireEvent.keyDown(document.body, { key: "Enter" }))
  expect(call).toHaveBeenCalledTimes(2)
  expect(call.mock.calls[1][1].gateId).not.toBe(call.mock.calls[0][1].gateId)
})

it("leaves consumed keys and overlay shortcuts to their keyboard owner", async () => {
  const { call } = setup([once])
  const event = new KeyboardEvent("keydown", {
    key: "Enter",
    cancelable: true,
    bubbles: true,
  })
  event.preventDefault()
  fireEvent(document.body, event)
  const dialog = render(<div role="dialog" tabIndex={-1} />)
  const overlay = screen.getByRole("dialog")
  overlay.focus()
  await act(async () => fireEvent.keyDown(overlay, { key: "Enter" }))
  overlay.blur()
  await act(async () => fireEvent.keyDown(document.body, { key: "Enter" }))
  dialog.unmount()
  expect(call).not.toHaveBeenCalled()
})
