// @vitest-environment jsdom
import type { StoreDomainEvent } from "@heph/protocol"
import { act, cleanup, renderHook } from "@testing-library/react"
import { afterEach, expect, it, vi } from "vitest"
import { AppProvider, useApp } from "../app-context.js"
import type { DaemonRpcClient } from "../rpc-client.js"
import { createWorkbenchStores } from "../stores.js"
import type { NotificationRoute } from "./desktop.js"
import { useNotifications } from "./notifications.js"

afterEach(() => {
  cleanup()
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
  localStorage.clear()
})

const base = {
  workspaceId: "ws",
  createdAt: "2026-01-01",
  threadId: "thread",
  status: "pending",
} as const
const gate = {
  ...base,
  id: "gate",
  kind: "permission",
  title: "Review",
  payload: {},
} as const
const delegatedQuestion = {
  ...base,
  id: "q",
  taskId: "task",
  parentThreadId: "thread",
  childThreadId: "child",
  question: "Continue?",
}
const turn = {
  ...base,
  id: "turn",
  agentProfileId: "agent",
  memberSessionId: "session",
  triggerSequence: 1,
  handedOff: false,
  status: "completed",
} as const
const envelope = { workspaceId: "ws", createdAt: base.createdAt, seq: 1 }
const created = {
  ...envelope,
  id: "event",
  type: "gate.raised",
  payload: { gate },
} as const
const completed = {
  ...envelope,
  id: "done",
  type: "turn.completed",
  payload: { turn },
} as const

function setup(desktop = true) {
  const stores = createWorkbenchStores()
  stores.thread.set(() => [
    { ...base, id: "thread", title: "Testing", channelId: "channel" },
  ])
  const notify = vi.fn()
  const bounceDock = vi.fn()
  const setBadgeCount = vi.fn()
  const off = vi.fn()
  let click!: (payload: { route: NotificationRoute }) => void
  if (desktop)
    vi.stubGlobal("__HEPH_DESKTOP__", {
      notify,
      bounceDock,
      setBadgeCount,
      onNotificationClick(listener: typeof click) {
        click = listener
        return off
      },
    })
  let emit!: (event: StoreDomainEvent) => void
  const client = {
    subscribeEvents(listener: typeof emit) {
      emit = listener
      return () => {}
    },
  } as unknown as DaemonRpcClient
  const hook = renderHook(
    () => {
      useNotifications()
      return useApp()
    },
    {
      wrapper: ({ children }) => (
        <AppProvider initialLocale="en" client={client} stores={stores}>
          {children}
        </AppProvider>
      ),
    },
  )
  return {
    ...hook,
    stores,
    emit: (event: StoreDomainEvent) => emit(event),
    notify,
    bounceDock,
    setBadgeCount,
    click,
    off,
  }
}

it("suppresses focused events, replay and disabled alerts, including provider snapshots", () => {
  const focus = vi.spyOn(document, "hasFocus").mockReturnValue(true)
  const { emit, notify, bounceDock, result, stores } = setup()
  const browser = Object.assign(vi.fn(), { permission: "granted" })
  vi.stubGlobal("Notification", browser)
  emit(created)
  focus.mockReturnValue(false)
  emit(created)
  expect(notify).not.toHaveBeenCalled()
  act(() => stores.gate.set(() => [gate]))
  expect(browser).not.toHaveBeenCalled()
  emit({ ...created, id: "second" })
  emit({ ...created, id: "second" })
  expect(notify).toHaveBeenCalledExactlyOnceWith({
    title: "Needs you",
    body: "Review",
    route: { kind: "needs-you" },
    silent: true,
  })
  expect(bounceDock).toHaveBeenCalledOnce()
  act(() => result.current.updatePreferences({ notificationsEnabled: false }))
  emit(completed)
  expect(notify).toHaveBeenCalledOnce()
})

it("badges only open gates and questions, independently of alerts", () => {
  const { stores, setBadgeCount, result } = setup()
  expect(setBadgeCount).toHaveBeenLastCalledWith(0)
  act(() => {
    stores.gate.set(() => [gate, { ...gate, id: "done", status: "resolved" }])
    stores.delegatedQuestion.set(() => [
      delegatedQuestion,
      { ...delegatedQuestion, id: "old", status: "answered" },
    ])
  })
  expect(setBadgeCount).toHaveBeenLastCalledWith(2)
  act(() => result.current.updatePreferences({ dockBadgeEnabled: false }))
  expect(setBadgeCount).toHaveBeenLastCalledWith(0)
  act(() => result.current.updatePreferences({ dockBadgeEnabled: true }))
  expect(setBadgeCount).toHaveBeenLastCalledWith(2)
  act(() => stores.gate.set(() => []))
  expect(setBadgeCount).toHaveBeenLastCalledWith(1)
})

it("routes hidden window turn clicks and delegated questions and removes the listener", () => {
  vi.spyOn(document, "hasFocus").mockReturnValue(true)
  vi.spyOn(document, "hidden", "get").mockReturnValue(true)
  const { emit, notify, bounceDock, click, result, unmount, off } = setup()
  emit(completed)
  expect(notify).toHaveBeenCalledWith(
    expect.objectContaining({ title: "Turn completed", body: "Testing" }),
  )
  act(() => click(notify.mock.calls[0][0]))
  expect(result.current.route).toEqual({
    kind: "channel",
    threadId: "thread",
    channelId: "channel",
  })
  emit({
    ...completed,
    id: "failed",
    payload: { turn: { ...turn, status: "failed" } },
  })
  expect(notify).toHaveBeenLastCalledWith(
    expect.objectContaining({ title: "Agent turn failed" }),
  )
  expect(bounceDock).not.toHaveBeenCalled()
  emit({
    ...envelope,
    id: "question",
    type: "delegated_question.raised",
    payload: { delegatedQuestion },
  })
  expect(bounceDock).toHaveBeenCalledOnce()
  act(() => click(notify.mock.calls[2][0]))
  expect(result.current.route).toEqual({ kind: "needs-you" })
  unmount()
  expect(off).toHaveBeenCalledOnce()
})

it("opens browser alerts only with permission and routes clicks", () => {
  const focus = vi.spyOn(window, "focus").mockImplementation(() => {})
  const shown = vi.fn()
  class BrowserNotice {
    static permission = "denied"
    onclick?: () => void
    close = vi.fn()
    constructor() {
      shown(this)
    }
  }
  vi.stubGlobal("Notification", BrowserNotice)
  const { emit, result } = setup(false)
  emit(created)
  expect(shown).not.toHaveBeenCalled()
  BrowserNotice.permission = "granted"
  emit(completed)
  expect(shown).toHaveBeenCalledOnce()
  act(() => shown.mock.calls[0][0].onclick())
  expect(focus).toHaveBeenCalledOnce()
  expect(result.current.route).toEqual({
    kind: "channel",
    threadId: "thread",
    channelId: "channel",
  })
})
