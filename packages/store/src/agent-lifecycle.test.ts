import { expect, it, onTestFinished } from "vitest"
import { openStore } from "./index.js"

function fixture() {
  const store = openStore(":memory:")
  onTestFinished(() => store.db.close())
  const { id: workspaceId } = store.workspaces.create({
    name: "work",
    rootPath: "/work",
  })
  const lead = store.agents.create({ name: "Lead", providerId: "codex" })
  const channel = store.channels.create({
    workspaceId,
    kind: "dm",
    leadAgentId: lead.id,
    memberAgentIds: [lead.id],
    name: "Lead",
  })
  const thread = store.threads.create({ workspaceId, channelId: channel.id })
  return { store, workspaceId, lead, channel, thread }
}

it("publishes canonical engine defaults exactly when they change", () => {
  const { store, workspaceId, thread } = fixture()
  const role = store.agents.create({
    name: "Claude Code",
    providerId: "claude-code",
  })
  const events: unknown[] = []
  store.events.subscribe((event) => events.push(event))
  const input = {
    providerId: "claude-code",
    defaultModel: "sonnet",
    defaultConfigOptions: { reasoning: "high" },
    hostToolsPolicy: "agent" as const,
  }
  const agent = store.agents.ensureEngine(input)
  expect(agent).toMatchObject({
    ...input,
    id: "engine:claude-code",
    kind: "engine",
    name: role.name,
    workspaceId: null,
    permissionPolicy: "ask",
  })
  expect(agent.avatar).toBeUndefined()
  expect(
    store.agents.ensureEngine({ ...input, workspaceId, canonical: true }),
  ).toEqual(agent)
  const updated = store.agents.ensureEngine({
    providerId: input.providerId,
    permissionPolicy: "readonly",
    hostToolsPolicy: "host",
  })
  expect(updated.defaultModel).toBeUndefined()
  expect(updated.defaultConfigOptions).toBeUndefined()
  expect(updated.permissionPolicy).toBe("readonly")
  expect(updated.hostToolsPolicy).toBe("host")
  expect(events).toMatchObject([
    { type: "agent_profile.added", payload: { agentProfile: agent } },
    { type: "agent_profile.updated", payload: { agentProfile: updated } },
  ])
  expect(store.agents.listByWorkspace(workspaceId)).toContainEqual(updated)
  expect(
    store.threads.setActiveAgent(thread.id, agent.id).activeAgentProfileId,
  ).toBe(agent.id)
  expect(() => store.agents.update(agent.id, { name: "renamed" })).toThrow(
    /engine/i,
  )
  expect(() => store.agents.archive(agent.id)).toThrow(/engine/i)
  expect(() => store.agents.remove(agent.id)).toThrow(/engine/i)
  expect(store.agents.get(role.id)).toEqual(role)
})

it("includes clamped custom engines in snapshots and rolls back events with writes", () => {
  const { store, workspaceId } = fixture()
  const input = { workspaceId, providerId: "custom", displayName: "Custom CLI" }
  const events: unknown[] = []
  store.events.subscribe((event) => events.push(event))
  const before = store.agents.listAll()
  expect(() =>
    store.orchestrator.transaction(() => {
      store.agents.ensureEngine(input)
      throw new Error("abort")
    }),
  ).toThrow("abort")
  expect(events).toEqual([])
  expect(store.agents.listAll()).toEqual(before)
  const agent = store.agents.ensureEngine(input)
  expect(agent).toMatchObject({
    name: input.displayName,
    workspaceId,
    kind: "engine",
  })
  expect(store.agents.listAll()).toContainEqual(agent)
  expect(events).toMatchObject([
    { type: "agent_profile.added", payload: { agentProfile: agent } },
  ])
})

it.each([true, false])(
  "separates CLI names from visible names (engine first %s)",
  (first) => {
    const { store, workspaceId, thread } = fixture()
    const ensure = () =>
      store.agents.ensureEngine({
        workspaceId,
        providerId: "codex",
        permissionPolicy: "accept_edits",
      })
    const engine = first ? ensure() : undefined
    const visible = store.agents.create({
      workspaceId,
      name: "Codex",
      providerId: "codex",
    })
    const after = ensure()
    expect(after).toMatchObject({
      name: "Codex",
      permissionPolicy: "accept_edits",
    })
    if (engine) expect(after.id).toBe(engine.id)
    const reader = store.agents.ensureEngine({
      workspaceId,
      providerId: "codex",
      permissionPolicy: "readonly",
    })
    expect(reader.id).not.toBe(after.id)
    expect(store.agents.get(after.id)?.permissionPolicy).toBe("accept_edits")
    expect(
      store.agents
        .listByWorkspace(workspaceId)
        .filter((agent) => agent.name === "Codex" && agent.kind === "role"),
    ).toEqual([visible])
    expect(() => store.threads.setActiveAgent(thread.id, after.id)).toThrow(
      /engine/i,
    )
  },
)

it("rejects unarchiving internal identities and visible name conflicts without events", () => {
  const { store, workspaceId, lead } = fixture()
  const engine = store.agents.ensureEngine({ workspaceId, providerId: "codex" })
  expect(engine.permissionPolicy).toBe("readonly")
  store.agents.archive(lead.id)
  store.agents.create({ name: "Lead", providerId: "codex" })
  const events: string[] = []
  store.events.subscribe(({ type }) => events.push(type))
  expect(() => store.agents.unarchive(engine.id)).toThrow(/engine/i)
  expect(() => store.agents.unarchive(lead.id)).toThrow(/name.*in use/i)
  expect(store.agents.get(lead.id)?.archivedAt).toBeTruthy()
  expect(events).toEqual([])
})

it("clears empty execution defaults while preserving omitted options", () => {
  const { store } = fixture()
  const agent = store.agents.create({
    name: "Agent",
    providerId: "codex",
    defaultConfigOptions: {},
  })
  expect(agent.defaultConfigOptions).toBeUndefined()
  expect(store.agents.get(agent.id)?.defaultConfigOptions).toBeUndefined()
  store.agents.update(agent.id, { defaultConfigOptions: { effort: "high" } })
  expect(
    store.agents.update(agent.id, { name: "Renamed" }).defaultConfigOptions,
  ).toEqual({ effort: "high" })
  expect(
    store.agents.update(agent.id, { defaultConfigOptions: {} })
      .defaultConfigOptions,
  ).toBeUndefined()
  expect(store.agents.get(agent.id)?.defaultConfigOptions).toBeUndefined()
})

it("blocks archive races before membership, reservation or turn start", () => {
  const { store, workspaceId, lead, channel, thread } = fixture()
  const other = store.agents.create({
    workspaceId,
    name: "Other",
    providerId: "pi",
  })
  const session = store.memberSessions.upsert({
    threadId: thread.id,
    agentProfileId: lead.id,
  })
  store.agents.archive(lead.id)
  expect(() => store.channels.addMember(channel.id, other.id)).toThrow(
    /archived/i,
  )
  expect(() => store.channels.reassignLead(channel.id, lead.id)).toThrow(
    /archived/i,
  )
  expect(() =>
    store.turns.start({ threadId: thread.id, memberSessionId: session.id }),
  ).toThrow(/archived/i)
  expect(() =>
    store.delegatedTasks.reserve({
      workspaceId,
      parentThreadId: thread.id,
      targetAgentProfileId: lead.id,
      title: "Review",
      prompt: "Review",
      isolation: "shared",
      mode: "wait",
      completionWake: "none",
      permissionPolicy: "ask",
      repoPath: "/work",
    }),
  ).toThrow(/archived/i)
  expect(store.channels.get(channel.id)?.kind).toBe("dm")
  expect(store.turns.listByThread(thread.id)).toEqual([])
})

it("explains every required reference instead of exposing a foreign key failure", () => {
  const { store, workspaceId, lead, thread } = fixture()
  store.threads.setActiveAgent(thread.id, lead.id)
  store.delegatedTasks.reserve({
    workspaceId,
    parentThreadId: thread.id,
    targetAgentProfileId: lead.id,
    title: "Review",
    prompt: "Review",
    isolation: "shared",
    mode: "wait",
    completionWake: "none",
    permissionPolicy: "ask",
    repoPath: "/work",
  })
  store.contextHandoffs.record({
    workspaceId,
    threadId: thread.id,
    targetAgentProfileId: lead.id,
    strategy: "delegation_bundle",
    coveredFromSeq: 0,
    coveredToSeq: 0,
    renderedText: "Review",
  })
  for (const table of [
    "channels",
    "channel_members",
    "threads",
    "delegated_tasks",
    "context_handoffs",
  ]) {
    expect(() => store.agents.remove(lead.id)).toThrow(new RegExp(table))
  }
  expect(store.agents.get(lead.id)).toEqual(lead)
})
