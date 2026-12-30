import { expect, it, onTestFinished, vi } from "vitest"
import { openStore } from "./index.js"

function fixture() {
  const store = openStore(":memory:")
  onTestFinished(() => {
    store.close()
    vi.useRealTimers()
  })
  const { id: workspaceId } = store.workspaces.create({
    name: "Project",
    rootPath: "/project",
  })
  const { id: agentProfileId } = store.agents.create({
    name: "Bot",
    providerId: "pi",
    botConfig: {
      codeWork: "self",
      memoryEnabled: true,
      projectAccess: "selected",
      allowedWorkspaceIds: [workspaceId],
    },
  })
  const memory = {
    scope: "bot",
    agentProfileId,
    title: "Formatting style",
    body: "Prefer short bullet lists for weekly reports",
    createdBy: "agent",
  } as const
  const suggestion = {
    agentProfileId,
    targetWorkspaceId: workspaceId,
    title: "Weekly review",
    why: "A task stalled",
    ask: "Review the task",
  }
  return { store, agentProfileId, workspaceId, memory, suggestion }
}

const day = 86_400_000

it("v20 enforces owner checks, cascades and nullable links", () => {
  const { store, agentProfileId, workspaceId, memory, suggestion } = fixture()
  expect(store.sql("PRAGMA user_version").get()?.user_version).toBe(20)
  const { thread } = store.agents.openHome(agentProfileId, "/bot")
  const sourceThreadId = thread.id
  const personal = store.memories.save({ ...memory, sourceThreadId })
  const project = store.memories.save({
    ...memory,
    scope: "project",
    agentProfileId: undefined,
    workspaceId,
  })
  const card = store.botSuggestions.create({ ...suggestion, sourceThreadId })
  store.botCheckIns.record(agentProfileId, { lastStatus: "idle" })
  expect(() =>
    store.orchestrator.transaction(() =>
      store
        .sql("UPDATE memory_entries SET workspace_id=? WHERE id=?")
        .run(workspaceId, personal.id),
    ),
  ).toThrow(/CHECK/i)
  store.threads.delete(thread.id)
  expect(store.memories.get(personal.id)?.sourceThreadId).toBeUndefined()
  expect(store.botSuggestions.get(card.id)?.sourceThreadId).toBeUndefined()
  store.workspaces.delete(workspaceId)
  expect(store.memories.get(project.id)).toBeUndefined()
  expect(store.botSuggestions.get(card.id)?.targetWorkspaceId).toBeUndefined()
  expect(store.memories.listAll()).toHaveLength(1)
  store.agents.remove(agentProfileId)
  expect(store.memories.listAll()).toEqual([])
  expect(store.botSuggestions.list({ includeResolved: true })).toEqual([])
  expect(store.botCheckIns.list()).toEqual([])
  expect(store.sql("PRAGMA foreign_key_check").all()).toEqual([])
})

it("publishes memory, suggestion and check-in changes only after commit", () => {
  const { store, memory, suggestion, agentProfileId } = fixture()
  const events: string[] = []
  store.events.subscribe((event) => events.push(event.type))
  const write = () => {
    const entry = store.memories.save(memory)
    store.botSuggestions.create(suggestion)
    store.botCheckIns.record(agentProfileId, { lastStatus: "running" })
    expect(events).toEqual([])
    return entry
  }
  expect(() =>
    store.orchestrator.transaction(() => {
      write()
      throw new Error("rollback")
    }),
  ).toThrow("rollback")
  expect(store.memories.listAll()).toEqual([])
  expect(store.botSuggestions.list()).toEqual([])
  expect(store.botCheckIns.list()).toEqual([])
  expect(events).toEqual([])
  const entry = store.orchestrator.transaction(write)
  expect(store.botCheckIns.get(agentProfileId)?.lastStatus).toBe("running")
  expect(store.memories.forget(entry.id).forgottenAt).toBeTruthy()
  expect(store.memories.list(memory)).toEqual([])
  expect(
    store.memories.list({ ...memory, includeForgotten: true }),
  ).toHaveLength(1)
  const restored = store.memories.restore(entry.id)
  expect(restored.status).toBe("active")
  expect(restored.forgottenAt).toBeUndefined()
  store.memories.delete(entry.id)
  expect(store.memories.get(entry.id)).toBeUndefined()
  expect(events).toEqual([
    "memory_entry.upserted",
    "bot_suggestion.upserted",
    "bot_check_in.updated",
    "memory_entry.upserted",
    "memory_entry.upserted",
    "memory_entry.deleted",
  ])
})

it("protects forgotten memories for 30 days within one scope only", () => {
  const { store, memory, workspaceId } = fixture()
  const now = Date.now()
  vi.setSystemTime(now)
  const first = store.memories.save(memory)
  const updated = store.memories.save({
    ...memory,
    title: "Formatting   STYLE",
    body: "Prefer short bullet lists for weekly reports please",
  })
  expect(updated.id).toBe(first.id)
  expect(store.memories.get(first.id)).toEqual(updated)
  store.memories.forget(first.id)
  vi.setSystemTime(now + 29 * day)
  expect(() => store.memories.save({ ...memory, body: "New" })).toThrow(
    /forgot/i,
  )
  expect(() => store.memories.save({ ...memory, title: "New" })).toThrow(
    /forgot/i,
  )
  const project = store.memories.save({
    ...memory,
    scope: "project",
    agentProfileId: undefined,
    workspaceId,
  })
  expect(() => store.memories.save({ ...memory, id: project.id })).toThrow()
  const manual = store.memories.save({ ...memory, createdBy: "human" })
  store.memories.delete(manual.id)
  vi.setSystemTime(now + 31 * day)
  expect(store.memories.save(memory).id).not.toBe(first.id)
})

it("allows a normalized update at the 100-entry agent cap", () => {
  const { store, memory } = fixture()
  store.orchestrator.transaction(() => {
    for (let index = 0; index < 100; index++)
      store.memories.save({ ...memory, title: `Entry ${index}` })
  })
  expect(() => store.memories.save(memory)).toThrow(/100/)
  store.memories.save({ ...memory, title: "ENTRY  99", body: "updated" })
  expect(store.memories.list(memory)).toHaveLength(100)
})

it("rejects secrets, unavailable owners and inaccessible projects", () => {
  const { store, memory, suggestion, agentProfileId } = fixture()
  const secret = "Bearer 1234567890abcdefghij"
  expect(() => store.memories.save({ ...memory, title: secret })).toThrow(
    /secret/i,
  )
  expect(() =>
    store.botSuggestions.create({ ...suggestion, ask: secret }),
  ).toThrow(/secret/i)
  const other = store.workspaces.create({ name: "Other", rootPath: "/other" })
  expect(() =>
    store.botSuggestions.create({ ...suggestion, targetWorkspaceId: other.id }),
  ).toThrow(/access/i)
  const engine = store.agents.ensureEngine({ providerId: "codex" })
  expect(() =>
    store.memories.save({ ...memory, agentProfileId: engine.id }),
  ).toThrow()
  const { workspace } = store.agents.openHome(agentProfileId, "/bot")
  expect(() =>
    store.memories.save({
      ...memory,
      scope: "project",
      agentProfileId: undefined,
      workspaceId: workspace.id,
    }),
  ).toThrow()
  store.agents.archive(agentProfileId)
  expect(() => store.memories.save(memory)).toThrow()
  expect(() => store.botSuggestions.create(suggestion)).toThrow()
  expect(() =>
    store.botCheckIns.record(agentProfileId, { lastStatus: "running" }),
  ).toThrow()
})

it("limits each run to three suggestions, including resolved cards", () => {
  const { store, suggestion } = fixture()
  const create = (title: string, checkInRunId = "run") =>
    store.botSuggestions.create({ ...suggestion, title, checkInRunId })
  const first = create("Weekly review")
  expect(() => create("Weekly  REVIEW")).toThrow()
  store.botSuggestions.resolve(first.id, "dismissed")
  create("Second")
  create("Third")
  expect(() => create("Fourth")).toThrow()
  create("Fourth", "another")
  expect(store.botSuggestions.list()).toHaveLength(3)
})

it.each([
  ["dismissed", 30],
  ["started", 14],
] as const)("recalls %s suggestions for %i days", (status, days) => {
  const { store, suggestion } = fixture()
  const now = Date.now()
  vi.setSystemTime(now)
  const card = store.botSuggestions.create(suggestion)
  store.botSuggestions.resolve(card.id, status)
  vi.setSystemTime(now + (days - 1) * day)
  expect(() =>
    store.botSuggestions.create({ ...suggestion, title: "WEEKLY  review" }),
  ).toThrow()
  vi.setSystemTime(now + (days + 1) * day)
  expect(store.botSuggestions.create(suggestion).id).not.toBe(card.id)
})

it("hides expired suggestions in snapshots and sweeps with one event", () => {
  const { store, suggestion } = fixture()
  const card = store.botSuggestions.create(suggestion)
  vi.setSystemTime(Date.now() + 3 * day + 1000)
  const events: string[] = []
  store.events.subscribe((event) => events.push(event.type))
  expect(store.readSnapshot(() => store.botSuggestions.list())).toEqual([])
  expect(events).toEqual([])
  expect(store.botSuggestions.expire()).toMatchObject([
    { id: card.id, status: "expired" },
  ])
  expect(store.botSuggestions.expire()).toEqual([])
  expect(events).toEqual(["bot_suggestion.upserted"])
  expect(store.botSuggestions.create(suggestion).id).not.toBe(card.id)
})

it("never reopens the check-in thread as the primary chat", () => {
  const { store, agentProfileId } = fixture()
  const home = () => store.agents.openHome(agentProfileId, "/bot")
  const { workspace, channel, thread } = home()
  const checkIn = store.threads.create({
    workspaceId: workspace.id,
    channelId: channel.id,
    origin: { kind: "automation", sourceId: `bot-checkin:${agentProfileId}` },
    title: "Check-in",
  })
  store.threads.delete(thread.id)
  expect(home().thread.id).not.toBe(checkIn.id)
  expect(home().threads).toHaveLength(1)
})
