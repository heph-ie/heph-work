import { mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { createStore } from "@core/workbench-ui"
import { createHostContext } from "@heph/kernel"
import { openStore } from "@heph/store"
import { expect, it, onTestFinished, vi } from "vitest"
import { DshCompatPlugin } from "../../host-plugin.js"
import {
  type PromptBlock,
  SessionRegistry,
} from "../../suites/sessions/index.js"

const hello = [{ type: "text", text: "hello" }] as const
const accepted = { ok: true, value: { accepted: true } }
const failure = (code: string) => ({ ok: false, error: { code } })
async function setup() {
  const rows = [{ id: "a", title: "A", header: { cwd: "/a" } }, { id: "b" }]
  const call = vi.fn(
    async (method: string): Promise<unknown> =>
      method === "dsh.sessions.list"
        ? rows
        : method === "dsh.sessions.prompt"
          ? accepted
          : { id: "b" },
  )
  const route = createStore({ kind: "channel", threadId: "a" })
  const turnEvent = createStore<{ turnId: string }[]>([])
  const registry = new SessionRegistry({
    client: { call },
    nav: { route },
    stores: {
      thread: createStore([]),
      turn: createStore([{ id: "t", threadId: "a" }]),
      turnEvent,
    },
  })
  onTestFinished(() => registry.dispose())
  await registry.ready
  return { registry, route, call, turnEvent }
}

it("L1 returns session ids and refuses unknown targets", async () => {
  const { registry } = await setup()
  expect(() => registry.retain("missing")).toThrow()
  expect(await registry.create()).toBe("b")
  expect(await registry.fork({ sessionId: "a", atSeq: 1 })).toBe("b")
})

it("L2 shares one generation and releases each source exactly once", async () => {
  const { registry: r, call, route } = await setup()
  expect(r.binding("a")).toBeUndefined()
  const first = r.retain("a", { source: "panel" })
  const second = r.retain("a", { source: "panel" })
  const other = r.retain("a", { source: "preview" })
  const binding = await first.ready
  expect(binding).toBe(first.binding)
  expect(binding).toBe(second.binding)
  expect(r.binding("a")).toBe(binding)
  expect(r.binding("a")).toBe(binding)
  const counts = () => r.list.getSnapshot().byId.a.retainedBy
  expect(counts()).toEqual({ panel: 2, preview: 1, mainView: 1 })
  first.release()
  first.release()
  route.set((prev) => ({ ...prev, threadId: "b" }))
  expect(counts()).toEqual({ panel: 1, preview: 1 })
  expect(r.list.getSnapshot().byId.b.retainedBy).toEqual({ mainView: 1 })
  expect(await first.binding.session.prompt(hello)).toMatchObject(
    failure("SESSION_RELEASED"),
  )
  other[Symbol.dispose]()
  expect(r.binding("a")).toBe(binding)
  expect(call).toHaveBeenCalledTimes(1)
  expect(await second.binding.session.prompt(hello, "queue")).toEqual(accepted)
  expect(call).toHaveBeenLastCalledWith("dsh.sessions.prompt", {
    sessionId: "a",
    blocks: hello,
    mode: "queue",
  })
  second.release()
  expect(r.binding("a")).toBeUndefined()
  expect(counts()).toEqual({})
  expect(r.retain("a").binding).not.toBe(binding)
  expect(await binding.session.prompt(hello)).toMatchObject(
    failure("SESSION_RELEASED"),
  )
})

it("L2 rejects invalid prompts locally and normalizes transport errors", async () => {
  const { registry, call } = await setup()
  const { session } = registry.retain("a").binding
  expect(await session.prompt(hello, "steer")).toMatchObject(
    failure("UNSUPPORTED_MODE"),
  )
  for (const blocks of [
    [],
    [{ type: "text", text: " " }],
    [{ type: "image", text: "x" }],
  ]) {
    expect(await session.prompt(blocks as PromptBlock[])).toMatchObject({
      ok: false,
    })
  }
  expect(call).toHaveBeenCalledTimes(1)
  call.mockRejectedValueOnce(new Error("offline"))
  expect(await session.prompt(hello)).toMatchObject({
    ok: false,
    error: { message: "offline" },
  })
  registry.dispose()
  expect(await session.prompt(hello)).toMatchObject(failure("SESSION_RELEASED"))
})

it("L2 ignores stale responses and detaches session and store observers", async () => {
  const { registry: r, call, turnEvent, route } = await setup()
  const { session, eventSource } = r.retain("a").binding
  const pending = Promise.withResolvers<unknown>()
  call.mockReturnValueOnce(pending.promise)
  const old = r.refresh()
  call.mockResolvedValueOnce([{ id: "a", running: true }])
  await r.refresh()
  pending.resolve([{ id: "b" }])
  await old
  expect(session.getSnapshot().running).toBe(true)
  expect(r.list.getSnapshot().ids).toEqual(["a"])
  const changed = vi.fn()
  eventSource.subscribe(changed)
  turnEvent.set(() => [{ turnId: "t" }, { turnId: "other" }])
  await session.loadThrough(0)
  expect(eventSource.getEvents()).toEqual([{ turnId: "t" }])
  expect(changed).toHaveBeenCalled()
  r.list.subscribe(changed)
  r.dispose()
  changed.mockClear()
  turnEvent.set(() => [])
  route.set((prev) => ({ ...prev, threadId: "b" }))
  expect(changed).not.toHaveBeenCalled()
  expect(r.binding("a")).toBeUndefined()
})

it("L2 loads the requested zero-based event and merges live updates by id", async () => {
  const { registry, call, turnEvent } = await setup()
  const { eventSource } = registry.retain("a").binding
  const event = { id: "e", turnId: "t" }
  call
    .mockResolvedValueOnce([{ id: "t", threadId: "a" }])
    .mockResolvedValueOnce([event])
  await eventSource.loadThrough(0)
  const updated = { ...event, sequence: 0 }
  turnEvent.set(() => [updated])
  expect(eventSource.getEvents()).toEqual([updated])
  expect(call).toHaveBeenLastCalledWith("turnEvent.listByTurn", { turnId: "t" })
})

it("L3 validates host prompts and dispatches only safe queued human messages", async () => {
  const dir = mkdtempSync(join(tmpdir(), "sessions-"))
  const store = openStore(":memory:")
  writeFileSync(join(dir, "test.cordis.patch.yml"), "plugins: {}")
  const ctx = createHostContext({
    homeDir: dir,
    profilesDir: dir,
    profile: "test",
    store,
    baselinePlugins: {},
  })
  onTestFinished(async () => {
    await ctx.dispose()
    store.db.close()
    rmSync(dir, { recursive: true, force: true })
  })
  await ctx.plugin(DshCompatPlugin, {})
  const post = vi.fn()
  ctx.rpc.register({ method: "channels.postHumanMessage", handler: post })
  const workspaceId = store.workspaces.create({
    name: "demo",
    rootPath: dir,
  }).id
  const memberAgentIds = ["one", "two", "reader"].map(
    (name) =>
      store.agents.create({
        workspaceId,
        name,
        providerId: "claude-code",
        permissionPolicy: name === "reader" ? "readonly" : "ask",
      }).id,
  )
  const channelId = store.channels.create({
    workspaceId,
    kind: "channel",
    name: "demo",
    leadAgentId: memberAgentIds[0],
    memberAgentIds,
  }).id
  const sessionId = store.threads.create({
    channelId,
    workspaceId,
    title: "demo",
  }).id
  const prompt = (params: object) =>
    ctx.rpc.dispatch("dsh.sessions.prompt", {
      sessionId,
      blocks: hello,
      ...params,
    })
  expect(await prompt({ sessionId: "unknown" })).toMatchObject({ ok: false })
  expect(await prompt({ mode: "steer" })).toMatchObject(
    failure("UNSUPPORTED_MODE"),
  )
  for (const blocks of [
    [],
    [{ type: "text", text: " " }],
    [{ type: "image", text: "x" }],
  ])
    expect(await prompt({ blocks })).toMatchObject({ ok: false })
  expect(
    await prompt({ blocks: [{ type: "text", text: "@one @two" }] }),
  ).toMatchObject(failure("UNSAFE_MULTI_WRITER"))
  expect(post).not.toHaveBeenCalled()
  const body = "@one @reader `@two`"
  expect(
    await prompt({
      blocks: [{ type: "text", text: body }],
      authorName: "agent",
    }),
  ).toEqual(accepted)
  expect(post.mock.calls[0][0]).toEqual({
    threadId: sessionId,
    body,
    mode: "queue",
  })
})
