import { BotConfigSchema } from "@heph/protocol"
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

it("persists Bot preferences independently from pinning", () => {
  const { store } = fixture()
  const bot = store.agents.create({
    name: "Planner",
    providerId: "pi",
    botConfig: BotConfigSchema.parse({}),
  })
  expect(store.agents.get(bot.id)?.botConfig).toEqual(BotConfigSchema.parse({}))
  const botConfig = {
    ...BotConfigSchema.parse({ codeWork: "workers" }),
    worker: {
      providerId: "codex",
      model: "gpt",
      configOptions: { effort: "high" },
      permissionPolicy: "ask",
    },
  } as const
  store.agents.update(bot.id, { botConfig })
  const events: unknown[] = []
  store.events.subscribe((event) => events.push(event))
  const pinned = store.agents.setPinned(bot.id, true)
  expect(pinned.pinnedAt).toEqual(expect.any(String))
  expect(store.agents.get(bot.id)).toMatchObject({
    pinnedAt: pinned.pinnedAt,
    botConfig,
  })
  store.agents.setPinned(bot.id, false)
  expect(store.agents.get(bot.id)?.pinnedAt).toBeUndefined()
  expect(events).toMatchObject([
    { type: "agent_profile.updated", payload: { agentProfile: pinned } },
    { type: "agent_profile.updated", payload: { agentProfile: { botConfig } } },
  ])
})

it("opens one managed DM, creates independent roots and removes the entire ledger", () => {
  const { store, workspaceId } = fixture()
  const bot = store.agents.create({
    workspaceId,
    name: "Planner",
    providerId: "pi",
  })
  const rootPath = "/home-test"
  const events: string[] = []
  store.events.subscribe((event) => events.push(event.type))
  const first = store.agents.openHome(bot.id, rootPath, { title: "Side" })
  const { workspace, channel, thread } = store.agents.openHome(bot.id, rootPath)
  expect(first.threads).toEqual([thread, first.thread])
  expect(first.thread.title).toBe("Side")
  expect(first.thread.rootThreadId).toBe(first.thread.id)
  expect(thread.title).toBe(bot.name)
  expect(workspace).toMatchObject({
    kind: "bot_home",
    botAgentId: bot.id,
    rootPath,
  })
  expect(channel).toMatchObject({
    kind: "dm",
    leadAgentId: bot.id,
    memberAgentIds: [bot.id],
  })
  expect(store.agents.listByWorkspace(workspace.id)).toContainEqual(bot)
  expect(events).toEqual([
    "workspace.created",
    "channel.created",
    "thread.created",
    "thread.created",
  ])
  store.agents.update(bot.id, { name: "Architect" })
  expect(store.agents.openHome(bot.id, rootPath)).toMatchObject({
    workspace: { id: workspace.id, name: "Architect" },
    channel: { id: channel.id, name: "Architect" },
    thread: { id: thread.id },
  })
  const session = store.memberSessions.upsert({
    threadId: thread.id,
    agentProfileId: bot.id,
  })
  const message = store.messages.append({
    threadId: thread.id,
    authorType: "human",
    authorLabel: "Me",
    body: "hello",
  })
  const turn = store.turns.start({
    threadId: thread.id,
    memberSessionId: session.id,
    triggerMessageId: message.id,
  })
  store.turns.complete({ turnId: turn.id, lastSeenSequence: message.sequence })
  const worker = store.agents.ensureEngine({
    workspaceId: workspace.id,
    providerId: "codex",
  })
  store.delegatedTasks.reserve({
    workspaceId: workspace.id,
    parentThreadId: thread.id,
    targetAgentProfileId: worker.id,
    title: "Test",
    prompt: "Test",
    isolation: "worktree",
    mode: "wait",
    completionWake: "none",
    permissionPolicy: "readonly",
    repoPath: "/work",
  })
  store.agents.remove(bot.id)
  expect(events.slice(-2)).toEqual([
    "workspace.deleted",
    "agent_profile.removed",
  ])
  expect(store.agents.get(worker.id)).toBeUndefined()
  expect(store.agents.get(bot.id)).toBeUndefined()
  expect(store.workspaces.get(workspace.id)).toBeUndefined()
  expect(store.channels.get(channel.id)).toBeUndefined()
  for (const root of first.threads)
    expect(store.threads.get(root.id)).toBeUndefined()
  expect(store.turns.get(turn.id)).toBeUndefined()
  expect(store.sql("PRAGMA foreign_key_check").all()).toEqual([])
})

it("rolls back Home deletion when existing project references require archival", () => {
  const { store, lead } = fixture()
  const home = store.agents.openHome(lead.id, "/home-test")
  const events: unknown[] = []
  store.events.subscribe((event) => events.push(event))
  expect(() => store.agents.remove(lead.id)).toThrow(/archive/)
  expect(store.agents.openHome(lead.id, "/home-test")).toEqual(home)
  expect(events).toEqual([])
  store.agents.archive(lead.id)
  expect(() => store.agents.openHome(lead.id, "/home-test")).toThrow(
    /active Bot/,
  )
  const engine = store.agents.ensureEngine({ providerId: "pi" })
  expect(() => store.agents.openHome(engine.id, "/home-test")).toThrow(
    /active Bot/,
  )
  expect(() => store.agents.setPinned(engine.id, true)).toThrow(/engine/i)
})

it("accepts only project defaults and delegation targets, clearing deleted targets", () => {
  const { store, workspaceId, lead } = fixture()
  const { workspace, channel, thread } = store.agents.openHome(
    lead.id,
    "/home-test",
  )
  const input = {
    workspaceId: workspace.id,
    parentThreadId: thread.id,
    targetAgentProfileId: lead.id,
    title: "Test",
    prompt: "Test",
    isolation: "worktree",
    mode: "wait",
    completionWake: "none",
    permissionPolicy: "readonly",
    repoPath: "/work",
  } as const
  for (const id of [workspace.id, "missing"]) {
    const botConfig = {
      ...BotConfigSchema.parse({}),
      defaultWorkspaceId: id,
    } as const
    expect(() =>
      store.agents.create({ name: "Bot", providerId: "pi", botConfig }),
    ).toThrow(/workspace/)
    expect(() => store.agents.update(lead.id, { botConfig })).toThrow(
      /workspace/,
    )
    expect(() =>
      store.delegatedTasks.reserve({ ...input, targetWorkspaceId: id }),
    ).toThrow(/workspace/)
    expect(() =>
      store.delegatedTasks.create({
        ...input,
        childThreadId: thread.id,
        targetWorkspaceId: id,
      }),
    ).toThrow(/workspace/)
  }
  const botConfig = {
    ...BotConfigSchema.parse({}),
    defaultWorkspaceId: workspaceId,
    skillNames: [" a ", "a"],
  }
  store.agents.update(lead.id, { botConfig })
  expect(store.agents.get(lead.id)?.botConfig).toEqual({
    ...botConfig,
    skillNames: ["a"],
  })
  const child = store.threads.create({
    workspaceId: workspace.id,
    channelId: channel.id,
    parentThreadId: thread.id,
    relationshipToParent: "subagent",
  })
  const tasks = [
    store.delegatedTasks.reserve({ ...input, targetWorkspaceId: workspaceId })
      .task,
    store.delegatedTasks.create({
      ...input,
      childThreadId: child.id,
      targetWorkspaceId: workspaceId,
    }),
  ]
  for (const task of tasks) {
    expect(task.targetWorkspaceId).toBe(workspaceId)
    expect(store.delegatedTasks.get(task.id)?.targetWorkspaceId).toBe(
      workspaceId,
    )
  }
  store.workspaces.delete(workspaceId)
  for (const task of tasks) {
    expect(store.delegatedTasks.get(task.id)).toMatchObject({
      id: task.id,
      targetWorkspaceId: undefined,
    })
  }
})

it("resets sessions for a changed project or skill set, preserving reordered skills", () => {
  const { store, lead, thread, workspaceId } = fixture()
  const session = store.memberSessions.upsert({
    threadId: thread.id,
    agentProfileId: lead.id,
  })
  const reset = () => store.memberSessions.get(session.id)?.needsSessionReset
  const update = (skillNames: string[], defaultWorkspaceId?: string) =>
    store.agents.update(lead.id, {
      botConfig: {
        ...BotConfigSchema.parse({}),
        skillNames,
        defaultWorkspaceId,
      },
    })
  update(["a", "b"])
  expect(reset()).toBe(true)
  store.memberSessions.markPersonaApplied(thread.id, lead.id, "applied")
  update(["b", "a"])
  expect(reset()).toBe(false)
  update(["a", "b"], workspaceId)
  expect(reset()).toBe(true)
})

it("validates allowed and default Bot projects before committing profiles", () => {
  const { store, workspaceId, lead } = fixture()
  const { workspace: home } = store.agents.openHome(lead.id, "/home")
  const selected = BotConfigSchema.parse({
    projectAccess: "selected",
    allowedWorkspaceIds: [workspaceId],
    defaultWorkspaceId: workspaceId,
  })
  const events: string[] = []
  store.events.subscribe(({ type }) => events.push(type))
  for (const botConfig of [
    { ...selected, projectAccess: "none" as const },
    { ...selected, allowedWorkspaceIds: [] },
    { ...selected, allowedWorkspaceIds: [workspaceId, "missing"] },
    { ...selected, allowedWorkspaceIds: [workspaceId, home.id] },
  ]) {
    expect(() =>
      store.agents.create({ name: "Bot", providerId: "pi", botConfig }),
    ).toThrow(/workspace|access/)
    expect(() => store.agents.update(lead.id, { botConfig })).toThrow(
      /workspace|access/,
    )
  }
  expect(events).toEqual([])
  expect(store.agents.get(lead.id)?.botConfig).toBeUndefined()
  expect(
    store.agents.update(lead.id, { botConfig: selected }).botConfig,
  ).toEqual(selected)
})
