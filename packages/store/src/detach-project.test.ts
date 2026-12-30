import type { StoreDomainEvent } from "@heph/protocol"
import { expect, it, onTestFinished } from "vitest"
import { openStore } from "./index.js"

function fixture(globalBot = false) {
  const store = openStore(":memory:")
  onTestFinished(() => store.db.close())
  const bot = store.agents.create({ name: "Lead", providerId: "pi" })
  const home = store.agents.openHome(bot.id, "/home")
  const workspaceId = home.workspace.id
  const project = store.workspaces.create({ name: "App", rootPath: "/app" })
  const worker = globalBot
    ? store.agents.create({ name: "Specialist", providerId: "codex" })
    : store.agents.ensureEngine({ workspaceId, providerId: "codex" })
  const request = {
    workspaceId,
    parentThreadId: home.thread.id,
    targetWorkspaceId: project.id,
    targetAgentProfileId: worker.id,
    title: "Fix CI",
    prompt: "Check builds",
    isolation: "worktree",
    mode: "async",
    status: "running",
    completionWake: "always",
    permissionPolicy: "readonly",
    repoPath: project.rootPath,
  } as const
  const { task } = store.delegatedTasks.reserve(request)
  return {
    store,
    home,
    project,
    worker,
    request,
    task,
    workspaceId,
    threadId: task.childThreadId,
  }
}

it("moves the detached subtree and its records in one observable commit", () => {
  const { store, home, project, worker, request, task, workspaceId, threadId } =
    fixture()
  const { task: nested } = store.delegatedTasks.reserve({
    ...request,
    parentThreadId: threadId,
    targetAgentProfileId: home.channel.leadAgentId,
  })
  const question = store.delegatedQuestions.raise({
    workspaceId,
    taskId: nested.id,
    parentThreadId: threadId,
    childThreadId: nested.childThreadId,
    question: "Which version?",
  })
  const gate = store.gates.raise({
    workspaceId,
    threadId: nested.childThreadId,
    kind: "question",
    title: "Choose",
    payload: {},
  })
  const wt = store.worktrees.create({
    workspaceId,
    repoPath: project.rootPath,
    path: "/branch",
    branch: "ci",
  })
  store.threads.bindWorktree(threadId, wt.id)
  const session = store.memberSessions.upsert({
    threadId,
    agentProfileId: worker.id,
    acpSessionId: "acp",
  })
  const artifact = store.artifacts.attach({
    workspaceId,
    threadId,
    kind: "log",
    label: "CI",
    uri: "file:///branch/log",
  })
  store.contextHandoffs.record({
    workspaceId,
    threadId,
    targetAgentProfileId: worker.id,
    strategy: "delegation_bundle",
    coveredFromSeq: 0,
    coveredToSeq: 0,
    renderedText: "task",
  })
  const events: StoreDomainEvent[] = []
  store.events.subscribe((event) => events.push(event))
  const detached = store.threads.detachSubagent(threadId)
  const lead = "engine:codex"
  expect(detached).toMatchObject({
    id: threadId,
    workspaceId: project.id,
    rootThreadId: threadId,
    activeAgentProfileId: lead,
    permissionPolicyCeiling: "readonly",
  })
  expect(detached.parentThreadId).toBeUndefined()
  expect(detached.relationshipToParent).toBeUndefined()
  expect(store.channels.get(detached.channelId)).toMatchObject({
    kind: "dm",
    name: task.title,
    workspaceId: project.id,
    leadAgentId: lead,
    memberAgentIds: [lead],
  })
  expect(store.threads.get(nested.childThreadId)).toMatchObject({
    channelId: detached.channelId,
    rootThreadId: threadId,
    parentThreadId: threadId,
    workspaceId: project.id,
  })
  expect(store.threads.get(home.thread.id)).toEqual(home.thread)
  expect(store.delegatedTasks.get(task.id)).toMatchObject({
    workspaceId,
    status: "cancelled",
    detachedAt: expect.any(String),
  })
  expect(store.memberSessions.get(session.id)).toMatchObject({
    needsSessionReset: true,
    acpSessionId: "acp",
  })
  for (const record of [
    store.worktrees.get(wt.id),
    store.gates.get(gate.id),
    store.artifacts.get(artifact.id),
    store.contextHandoffs.listByThread(threadId)[0],
    store.delegatedTasks.get(nested.id),
    store.delegatedQuestions.get(question.id),
  ])
    expect(record?.workspaceId).toBe(project.id)
  expect(
    events
      .filter((event) => event.workspaceId === project.id)
      .map((event) => event.type),
  ).toEqual(
    expect.arrayContaining([
      "channel.created",
      "thread.updated",
      "worktree.updated",
      "decision_gate.updated",
      "artifact.updated",
      "context_handoff.updated",
      "delegated_task.updated",
      "delegated_question.updated",
      "member_session.upserted",
    ]),
  )
  expect(
    events.filter((event) => event.type === "thread.updated"),
  ).toHaveLength(2)
  expect(events.at(-1)).toMatchObject({
    type: "delegated_task.updated",
    workspaceId,
    payload: { delegatedTask: { id: task.id } },
  })
  expect(store.db.prepare("PRAGMA foreign_key_check").all()).toEqual([])
})

it("preserves an available global Bot as the new DM Lead", () => {
  const { store, threadId, worker } = fixture(true)
  const detached = store.threads.detachSubagent(threadId)
  expect(store.channels.get(detached.channelId)?.leadAgentId).toBe(worker.id)
  expect(store.agents.get("engine:codex")).toBeUndefined()
})

it("keeps existing canonical engine defaults intact", () => {
  const { store, threadId } = fixture()
  const canonical = store.agents.ensureEngine({
    providerId: "codex",
    defaultModel: "custom",
    hostToolsPolicy: "agent",
  })
  expect(store.threads.detachSubagent(threadId).activeAgentProfileId).toBe(
    canonical.id,
  )
  expect(store.agents.get(canonical.id)).toEqual(canonical)
})

it("falls back to in-place detach after project deletion", () => {
  const { store, threadId, task, home, project } = fixture()
  store.workspaces.delete(project.id)
  expect(store.delegatedTasks.get(task.id)?.targetWorkspaceId).toBeUndefined()
  expect(store.threads.detachSubagent(threadId)).toMatchObject({
    workspaceId: home.workspace.id,
    channelId: home.channel.id,
    rootThreadId: threadId,
  })
})

it("rolls back the DM, engine promotion and task retirement if a move fails", () => {
  const { store, threadId, project, task, home } = fixture()
  store.gates.raise({
    workspaceId: home.workspace.id,
    threadId,
    kind: "question",
    title: "Check",
    payload: {},
  })
  store.db.exec(`CREATE TEMP TRIGGER reject_move BEFORE UPDATE ON decision_gates
    BEGIN SELECT RAISE(ABORT, 'blocked move'); END`)
  const events: StoreDomainEvent[] = []
  store.events.subscribe((event) => events.push(event))
  expect(() => store.threads.detachSubagent(threadId)).toThrow("blocked move")
  expect(store.agents.get("engine:codex")).toBeUndefined()
  expect(store.channels.listByWorkspace(project.id)).toEqual([])
  expect(store.threads.get(threadId)?.parentThreadId).toBe(home.thread.id)
  expect(store.delegatedTasks.getByChildThread(threadId)).toEqual(task)
  expect(events).toEqual([])
})
