import { describe, expect, it, vi } from "vitest"
import {
  type ChatSnapshot,
  createUiConversation,
} from "../../suites/conversation/index.js"
import { SessionRegistry } from "../../suites/sessions/index.js"
import { createWorkspaceSuite } from "../../suites/workspace/index.js"

function store<T>(value: T) {
  const listeners = new Set<() => void>()
  return {
    listeners,
    getSnapshot: () => value,
    subscribe(listener: () => void) {
      listeners.add(listener)
      return () => {
        listeners.delete(listener)
      }
    },
    set(next: T) {
      value = next
      for (const listener of [...listeners]) listener()
    },
  }
}
const message = {
  id: "m",
  threadId: "a",
  sequence: 3,
  authorType: "human",
  body: "hello",
  createdAt: "01",
}
const turn = {
  id: "t",
  threadId: "a",
  triggerSequence: 3,
  status: "running",
  createdAt: "02",
}
const delta = {
  id: "d",
  turnId: "t",
  sequence: 2,
  kind: "text_delta",
  payload: { text: "world" },
  createdAt: "04",
}
function fixture() {
  const nav = {
    route: store(null),
    openThread: vi.fn(),
    closeMainView: vi.fn(),
  }
  const stores = {
    workspace: store(
      ["1", "2"].map((id) => ({ id, name: id, rootPath: `/${id}` })),
    ),
    channel: store([
      { id: "x", workspaceId: "1" },
      { id: "y", workspaceId: "2" },
    ]),
    thread: store([
      { id: "b", channelId: "y" },
      { id: "a", channelId: "x" },
    ]),
    message: store([message, { ...message, id: "other", threadId: "b" }]),
    turn: store([turn, { ...turn, id: "u", threadId: "b" }]),
    turnEvent: store([delta, { ...delta, id: "outside", turnId: "u" }]),
  }
  const counts = () => Object.values(stores).map((s) => s.listeners.size)
  return { stores, nav, counts }
}
async function setup(profile: "dsh-0.1.7" | "dsh-0.4" = "dsh-0.1.7") {
  const data = fixture()
  const call = vi.fn(async (method: string) => {
    if (method === "turn.listByThread") return [turn]
    if (method === "turnEvent.listByTurn")
      return [{ ...delta, id: "tool", sequence: 0, kind: "tool_call" }, delta]
    return [{ id: "a" }]
  })
  const registry = new SessionRegistry({ ...data, client: { call } })
  await registry.ready
  const ref = registry.retain("a")
  const ui = createUiConversation({ registry, stores: data.stores, profile })
  const target = () => ui.binding("a").target("chat")
  const dispose = () => {
    ui.dispose()
    registry.dispose()
  }
  return { ...data, registry, ref, ui, target, dispose }
}
describe("conversation", () => {
  it("L1 scopes targets to retained generations without navigation", async () => {
    const { nav, registry, ref, target, dispose, stores } = await setup()
    const chat = target()
    const second = registry.retain("a")
    ref.release()
    expect(target()).toBe(chat)
    chat.subscribe(vi.fn())
    second.release()
    expect(stores.message.listeners.size).toBe(0)
    expect(chat.getSnapshot()).toBeUndefined()
    registry.retain("a")
    expect(target()).not.toBe(chat)
    expect(nav.openThread).not.toHaveBeenCalled()
    expect(nav.closeMainView).not.toHaveBeenCalled()
    dispose()
  })
  it("L2 folds ordered session deltas and preserves unchanged snapshots", async () => {
    const { stores, target, dispose } = await setup()
    const chat = target()
    expect(chat.getSnapshot()).toBeUndefined()
    const listener = vi.fn()
    chat.subscribe(listener)
    const first = chat.getSnapshot() as ChatSnapshot
    expect(first.order).toHaveLength(1)
    const key = first.order[0]
    if (!key) throw new Error("Missing message key")
    expect(first.nodes.get(key)).toMatchObject({
      key,
      anchorSeq: 3,
      kind: "user",
      text: "hello",
    })
    expect(first.partial?.blocks[0]?.text).toBe("world")
    listener.mockClear()
    stores.message.set([{ ...message }])
    expect(chat.getSnapshot()).toBe(first)
    expect(listener).not.toHaveBeenCalled()
    stores.turnEvent.set([
      delta,
      { ...delta, id: "start", sequence: 1, payload: { text: "hello " } },
    ])
    expect(listener).toHaveBeenCalledTimes(1)
    expect(chat.getSnapshot()?.legacy.partial?.blocks).toEqual([
      { kind: "text", text: "hello world" },
    ])
    stores.turn.set([{ ...turn, status: "completed" }])
    expect(chat.getSnapshot()?.partial).toBeUndefined()
    stores.message.set([
      {
        ...message,
        id: "reply",
        authorType: "agent",
        sequence: 4,
        body: "hello world",
        createdAt: "05",
      },
      message,
    ])
    expect(chat.getSnapshot()?.nodes.get(key)).toEqual(first.nodes.get(key))
    expect(
      [...(chat.getSnapshot()?.nodes.values() ?? [])].map((n) => n.kind),
    ).toEqual(["user", "assistant"])
    dispose()
  })
  it("L2 merges loaded history once and isolates the modern profile", async () => {
    const { target, dispose } = await setup("dsh-0.4")
    const chat = target()
    chat.subscribe(vi.fn())
    await chat.loadThrough?.(9)
    const snapshot = chat.getSnapshot()
    expect(snapshot?.partial?.blocks[0]?.text).toBe("world")
    expect(snapshot?.legacy).toEqual({})
    expect([...(snapshot?.nodes.values() ?? [])].map((n) => n.kind)).toEqual([
      "user",
      "tool_call",
    ])
    dispose()
  })
  it("L3 releases all subscriptions on inactivity and disposal", async () => {
    const { target, counts, dispose, ref, ui } = await setup()
    const baseline = counts()
    const source = ref.binding.eventSource
    const subscribe = source.subscribe
    const stopped = vi.fn()
    const stop = vi
      .spyOn(source, "subscribe")
      .mockImplementation((listener) => {
        const unsubscribe = subscribe(listener)
        return () => {
          unsubscribe()
          stopped()
        }
      })
    const chat = target()
    const a = chat.subscribe(vi.fn())
    const b = chat.subscribe(vi.fn())
    expect(stop).toHaveBeenCalledTimes(1)
    a()
    expect(chat.getSnapshot()).toBeDefined()
    expect(stopped).not.toHaveBeenCalled()
    b()
    expect(stopped).toHaveBeenCalledOnce()
    expect(counts()).toEqual(baseline)
    expect(chat.getSnapshot()).toBeUndefined()
    chat.subscribe(vi.fn())
    ui.dispose()
    expect(stopped).toHaveBeenCalledTimes(2)
    expect(counts()).toEqual(baseline)
    dispose()
    expect(counts().every((n) => n === 0)).toBe(true)
  })
})
it("L3 updates workspace membership and navigates only on explicit open", () => {
  const data = fixture()
  const { nav, stores, counts } = data
  const onOpenSession = vi.fn()
  const suite = createWorkspaceSuite({ ...data, onOpenSession })
  expect(suite.workspaces).not.toHaveProperty("archiveSession")
  const list = suite.workspaces.list
  expect(list.getSnapshot()).toEqual({
    items: [
      { workspaceId: "1", title: "1", path: "/1", sessionIds: ["a"] },
      { workspaceId: "2", title: "2", path: "/2", sessionIds: ["b"] },
    ],
    archivedSessionIds: [],
  })
  const listener = vi.fn()
  list.subscribe(listener)
  stores.thread.set([{ id: "a", channelId: "y" }])
  expect(listener).toHaveBeenCalledOnce()
  expect(list.getSnapshot().items.map((i) => i.sessionIds)).toEqual([[], ["a"]])
  expect(() => suite.uiWorkspace.openSession("b")).toThrow(/Unknown session/)
  suite.uiWorkspace.openSession("a")
  expect(nav.openThread).toHaveBeenCalledExactlyOnceWith({
    channelId: "y",
    threadId: "a",
  })
  expect(onOpenSession).toHaveBeenCalledExactlyOnceWith("a")
  suite.dispose()
  expect(counts().every((n) => n === 0)).toBe(true)
})
