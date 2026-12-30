import { mkdtempSync, rmSync } from "node:fs"
import os from "node:os"
import path from "node:path"
import { createHostContext, type HostContext } from "@heph/kernel"
import type {
  AgentProfile,
  Channel,
  PermissionPolicy,
  Thread,
  Turn,
} from "@heph/protocol"
import { BotConfigSchema } from "@heph/protocol"
import { type HephStore, openStore } from "@heph/store"
import { afterEach, describe, expect, it, type Mock, vi } from "vitest"
import {
  callCollabTool,
  createCollabBridgeServer,
  MCP_RESULT_MAX_BYTES,
  toolsForRole,
} from "./collab-bridge.js"
import {
  COLLAB_MCP_SERVER_ID,
  COLLAB_TOOLS,
  type CollabEnginePort,
  type CollabMcpDeps,
  CollabMcpRuntime,
  collabMcpServerSpec,
  LEAD_COLLAB_TOOLS,
  RUNNING_TASK_NEXT,
  SUBAGENT_COLLAB_TOOLS,
} from "./collab-mcp.js"
import { GateService } from "./gate-service.js"
import { registerInspectAgent } from "./inspect-agent.js"
import { registerMemoryTools } from "./memory-tools.js"
import {
  clampPermissionPolicy,
  PermissionEscalationError,
  permissionRank,
  resolveChildPermissionPolicy,
} from "./permission-ceiling.js"
import { registerThreadDelete } from "./thread-delete.js"

const tmpDirs: string[] = []
const disposers: Array<() => Promise<void> | void> = []

function tmpDir(prefix: string): string {
  const dir = mkdtempSync(path.join(os.tmpdir(), prefix))
  tmpDirs.push(dir)
  return dir
}

afterEach(async () => {
  for (const dispose of disposers.splice(0).reverse()) await dispose()
  for (const dir of tmpDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true })
  }
})

interface Rig {
  store: HephStore
  ctx: HostContext
  workspaceId: string
  channel: Channel
  leadThread: Thread
  subagentThread: Thread
  unrelatedThread: Thread
  otherWorkspaceThread: Thread
  lead: AgentProfile
  worker: AgentProfile
  readonlyAgent: AgentProfile
  archivedAgent: AgentProfile
  otherWorkspaceAgent: AgentProfile
  gates: GateService
  engine: CollabEnginePort & {
    delegateTask: Mock<CollabEnginePort["delegateTask"]>
    getDelegatedTaskView: Mock<CollabEnginePort["getDelegatedTaskView"]>
    sendToDelegatedTask: Mock<CollabEnginePort["sendToDelegatedTask"]>
    cancelDelegatedTask: Mock<CollabEnginePort["cancelDelegatedTask"]>
    askParentQuestion: Mock<CollabEnginePort["askParentQuestion"]>
    answerDelegatedQuestion: Mock<CollabEnginePort["answerDelegatedQuestion"]>
    takeSteeringSnapshot: Mock<CollabEnginePort["takeSteeringSnapshot"]>
  }
  runtime: CollabMcpRuntime
}

function makeRig(): Rig {
  const store = openStore(":memory:")
  const ws = store.workspaces.create({
    name: "ws-main",
    rootPath: tmpDir("heph-collab-v2-main-"),
  })
  const otherWs = store.workspaces.create({
    name: "ws-other",
    rootPath: tmpDir("heph-collab-v2-other-"),
  })
  const lead = store.agents.create({
    workspaceId: ws.id,
    name: "lead",
    providerId: "claude",
    description: "Team lead",
    permissionPolicy: "full_access",
  })
  const worker = store.agents.create({
    workspaceId: ws.id,
    name: "worker",
    providerId: "codex",
    description: "Implementation worker",
    permissionPolicy: "accept_edits",
  })
  const readonlyAgent = store.agents.create({
    workspaceId: ws.id,
    name: "reviewer",
    providerId: "claude",
    permissionPolicy: "readonly",
  })
  const archivedTemp = store.agents.create({
    workspaceId: ws.id,
    name: "retired",
    providerId: "codex",
    permissionPolicy: "ask",
  })
  const archivedAgent = store.agents.archive(archivedTemp.id)
  const otherWorkspaceAgent = store.agents.create({
    workspaceId: otherWs.id,
    name: "outsider",
    providerId: "codex",
    permissionPolicy: "full_access",
  })

  const channel = store.channels.create({
    workspaceId: ws.id,
    kind: "channel",
    name: "eng",
    leadAgentId: lead.id,
    memberAgentIds: [lead.id, worker.id, readonlyAgent.id],
  })
  const otherChannel = store.channels.create({
    workspaceId: otherWs.id,
    kind: "channel",
    name: "other",
    leadAgentId: otherWorkspaceAgent.id,
    memberAgentIds: [otherWorkspaceAgent.id],
  })
  const leadThread = store.threads.create({
    channelId: channel.id,
    workspaceId: ws.id,
    title: "Lead thread",
  })
  const subagentThread = store.threads.create({
    channelId: channel.id,
    workspaceId: ws.id,
    title: "Child subagent thread",
    parentThreadId: leadThread.id,
    relationshipToParent: "subagent",
  })
  const unrelatedThread = store.threads.create({
    channelId: channel.id,
    workspaceId: ws.id,
    title: "Unrelated thread",
  })
  const otherWorkspaceThread = store.threads.create({
    channelId: otherChannel.id,
    workspaceId: otherWs.id,
    title: "Other workspace thread",
  })

  const ctx = createHostContext({
    store,
    profile: "headless",
    homeDir: tmpDir("heph-collab-v2-home-"),
  }) as HostContext
  const gates = new GateService({
    store,
    registerHook: (hook) => ctx.gates.registerHook(hook),
  })
  disposers.push(() => {
    gates.dispose()
    return ctx.dispose()
  })

  const engine: Rig["engine"] = {
    appendLedgerMessage: (input) =>
      Promise.resolve(store.messages.append(input)),
    takeSteeringSnapshot: vi.fn<CollabEnginePort["takeSteeringSnapshot"]>(
      () => ({
        header: "Live Steering",
        notes: [],
        queuedMessages: 0,
      }),
    ),
    delegateTask: vi.fn<CollabEnginePort["delegateTask"]>(async () => ({
      taskId: "task_mock",
      childThreadId: subagentThread.id,
      status: "running",
      isolation: "worktree",
      permissionPolicy: "accept_edits",
      next: RUNNING_TASK_NEXT,
    })),
    getDelegatedTaskView: vi.fn<CollabEnginePort["getDelegatedTaskView"]>(
      (_parentThreadId, taskId) => ({
        taskId,
        childThreadId: subagentThread.id,
        status: "running",
        isolation: "worktree",
        permissionPolicy: "accept_edits",
        next: RUNNING_TASK_NEXT,
      }),
    ),
    sendToDelegatedTask: vi.fn<CollabEnginePort["sendToDelegatedTask"]>(
      async (input) => ({
        status: "dispatched",
        childThreadId: input.childThreadId,
      }),
    ),
    cancelDelegatedTask: vi.fn<CollabEnginePort["cancelDelegatedTask"]>(
      async (input) => ({
        taskId: input.taskId,
        childThreadId: subagentThread.id,
        status: "cancelled",
      }),
    ),
    askParentQuestion: vi.fn<CollabEnginePort["askParentQuestion"]>(
      async () => ({
        status: "answered",
        questionId: "q_mock",
        answer: "yes",
        answeredBy: "lead_agent",
      }),
    ),
    answerDelegatedQuestion: vi.fn<CollabEnginePort["answerDelegatedQuestion"]>(
      (input) =>
        store.delegatedQuestions.answer(
          input.questionId,
          input.answer,
          input.answeredBy,
        ),
    ),
  }

  const deps: CollabMcpDeps = {
    agentTools: ctx.agentTools,
    store,
    engine,
    gates,
    getWorktree: () => undefined,
  }
  const runtime = new CollabMcpRuntime(deps)

  return {
    store,
    ctx,
    workspaceId: ws.id,
    channel,
    leadThread,
    subagentThread,
    unrelatedThread,
    otherWorkspaceThread,
    lead,
    worker,
    readonlyAgent,
    archivedAgent,
    otherWorkspaceAgent,
    gates,
    engine,
    runtime,
  }
}

function startTurn(
  store: HephStore,
  thread: Thread,
  agent: AgentProfile,
  opts?: { withTrigger?: boolean },
): Turn {
  const session = store.memberSessions.upsert({
    threadId: thread.id,
    agentProfileId: agent.id,
  })
  if (opts?.withTrigger === false) {
    return store.turns.start({
      threadId: thread.id,
      memberSessionId: session.id,
      agentProfileId: agent.id,
    })
  }
  const trigger = store.messages.append({
    threadId: thread.id,
    authorType: "human",
    authorLabel: "human",
    body: "start",
  })
  return store.turns.start({
    threadId: thread.id,
    memberSessionId: session.id,
    agentProfileId: agent.id,
    triggerMessageId: trigger.id,
    triggerSequence: trigger.sequence,
  })
}

function linkDelegatedTask(
  rig: Rig,
  childThread = rig.subagentThread,
  permissionPolicy: PermissionPolicy = "accept_edits",
) {
  return rig.store.delegatedTasks.create({
    workspaceId: rig.workspaceId,
    parentThreadId: rig.leadThread.id,
    childThreadId: childThread.id,
    targetAgentProfileId: rig.worker.id,
    title: "Delegated task",
    prompt: "Do the work",
    isolation: "shared",
    mode: "async",
    status: "running",
    completionWake: "always",
    permissionPolicy,
  })
}

// ---------------------------------------------------------------------------
// permission-ceiling.ts
// ---------------------------------------------------------------------------

describe("permission-ceiling", () => {
  const policies: PermissionPolicy[] = [
    "readonly",
    "ask",
    "accept_edits",
    "full_access",
  ]

  it("ranks policies strictly from narrowest to broadest", () => {
    expect(permissionRank("readonly")).toBeLessThan(permissionRank("ask"))
    expect(permissionRank("ask")).toBe(0)
    expect(permissionRank("accept_edits")).toBe(1)
    expect(permissionRank("full_access")).toBe(2)
  })

  it("clamps every policy pair to the narrower policy", () => {
    for (const a of policies) {
      for (const b of policies) {
        const expected = permissionRank(a) <= permissionRank(b) ? a : b
        expect(clampPermissionPolicy(a, b)).toBe(expected)
      }
    }
  })

  it("inherits clamped policy for writers and preserves readonly", () => {
    expect(
      resolveChildPermissionPolicy("accept_edits", undefined, {
        permissionPolicy: "full_access",
      }),
    ).toBe("accept_edits")
    expect(
      resolveChildPermissionPolicy("full_access", "inherit", {
        permissionPolicy: "ask",
      }),
    ).toBe("ask")
    expect(
      resolveChildPermissionPolicy("full_access", "inherit", {
        permissionPolicy: "readonly",
      }),
    ).toBe("readonly")
    expect(
      resolveChildPermissionPolicy("full_access", "accept_edits", {
        permissionPolicy: "readonly",
      }),
    ).toBe("readonly")
  })

  it("allows explicit narrower or equal writer policy, clamps to target agent policy, and throws on escalation", () => {
    expect(
      resolveChildPermissionPolicy("full_access", "accept_edits", {
        permissionPolicy: "full_access",
      }),
    ).toBe("accept_edits")
    expect(
      resolveChildPermissionPolicy("accept_edits", "accept_edits", {
        permissionPolicy: "full_access",
      }),
    ).toBe("accept_edits")
    expect(
      resolveChildPermissionPolicy("full_access", "accept_edits", {
        permissionPolicy: "ask",
      }),
    ).toBe("ask")
    expect(
      resolveChildPermissionPolicy("full_access", "full_access", {
        permissionPolicy: "accept_edits",
      }),
    ).toBe("accept_edits")

    for (const [parent, requested, permissionPolicy] of [
      ["ask", "accept_edits", "full_access"],
      ["ask", "full_access", "full_access"],
      ["accept_edits", "full_access", "full_access"],
      ["ask", "accept_edits", "readonly"],
      ["accept_edits", "full_access", "readonly"],
    ] as const) {
      let caught: unknown
      try {
        resolveChildPermissionPolicy(parent, requested, {
          permissionPolicy,
        })
      } catch (error) {
        caught = error
      }
      expect(caught).toBeInstanceOf(PermissionEscalationError)
      expect((caught as PermissionEscalationError).code).toBe(
        "permission_escalation_denied",
      )
    }
  })
})

// ---------------------------------------------------------------------------
// collab-bridge.ts
// ---------------------------------------------------------------------------

describe("collab-bridge", () => {
  it("exposes role-scoped tools in ListTools for leads and subagents", async () => {
    const invoke = vi.fn(async () => ({ ok: true }))
    const leadServer = await createCollabBridgeServer(invoke, {
      isSubagent: false,
    })
    const subagentServer = await createCollabBridgeServer(invoke, {
      isSubagent: true,
    })

    const leadNames = (await leadServer.listTools()).map((t) => t.name)
    const subagentNames = (await subagentServer.listTools()).map((t) => t.name)

    expect(leadNames).toEqual([...LEAD_COLLAB_TOOLS])
    expect(leadNames).toEqual([...toolsForRole(false)])
    expect(leadNames).not.toContain("ask_parent")

    expect(subagentNames).toEqual([...SUBAGENT_COLLAB_TOOLS])
    expect(subagentNames).toEqual([...toolsForRole(true)])
    for (const hidden of [
      "list_team_agents",
      "delegate_task",
      "task_status",
      "task_send",
      "task_cancel",
      "pending_request",
    ]) {
      expect(subagentNames).not.toContain(hidden)
    }
  })

  it("enforces role whitelist and unknown tool rejection in callCollabTool", async () => {
    const invoke = vi.fn(async () => ({ ok: true }))
    const leadServer = await createCollabBridgeServer(invoke, {
      isSubagent: false,
    })
    const subagentServer = await createCollabBridgeServer(invoke, {
      isSubagent: true,
    })

    await expect(
      subagentServer.callTool("delegate_task", {
        targetAgent: "worker",
        task: "hi",
      }),
    ).rejects.toThrow(/subagent/i)
    await expect(
      leadServer.callTool("ask_parent", { question: "hi?" }),
    ).rejects.toThrow(/lead/i)
    await expect(
      callCollabTool("gate.resolve", {}, invoke, { isSubagent: false }),
    ).rejects.toThrow(/unknown collab tool/i)
    await expect(callCollabTool("gate.cancel", {}, invoke)).rejects.toThrow(
      /unknown collab tool/i,
    )
    expect(invoke).not.toHaveBeenCalled()

    // Without opts, callCollabTool still accepts any tool in COLLAB_TOOLS.
    for (const name of COLLAB_TOOLS) {
      await callCollabTool(name, {}, invoke)
    }
    expect(invoke).toHaveBeenCalledTimes(COLLAB_TOOLS.length)
  })

  it("truncates huge CJK and emoji payloads cleanly at MCP_RESULT_MAX_BYTES", async () => {
    const cjkPayload = { body: "中文测试内容".repeat(4_000) }
    const rawBytes = Buffer.byteLength(JSON.stringify(cjkPayload), "utf8")
    expect(rawBytes).toBeGreaterThan(MCP_RESULT_MAX_BYTES)

    const result = await callCollabTool(
      "thread_read",
      {},
      async () => cjkPayload,
      { isSubagent: false },
    )
    const text = result.content[0]?.text ?? ""
    expect(Buffer.byteLength(text, "utf8")).toBeLessThanOrEqual(
      MCP_RESULT_MAX_BYTES,
    )
    expect(text).not.toContain("\uFFFD")

    const parsed = JSON.parse(text) as {
      truncated: boolean
      originalBytes: number
      preview: string
    }
    expect(parsed.truncated).toBe(true)
    expect(parsed.originalBytes).toBe(rawBytes)
    expect(parsed.preview).not.toContain("\uFFFD")
    expect(JSON.stringify(cjkPayload).startsWith(parsed.preview)).toBe(true)

    // 4-byte emoji payload should also cut on a full code point boundary.
    const emojiPayload = { body: "🚀".repeat(10_000) }
    const emojiText = (
      await callCollabTool("thread_read", {}, async () => emojiPayload)
    ).content[0]?.text as string
    expect(Buffer.byteLength(emojiText, "utf8")).toBeLessThanOrEqual(
      MCP_RESULT_MAX_BYTES,
    )
    const emojiParsed = JSON.parse(emojiText) as {
      truncated: boolean
      preview: string
    }
    expect(emojiParsed.truncated).toBe(true)
    expect(emojiParsed.preview).not.toContain("\uFFFD")
    expect(/[\uD800-\uDBFF]$/.test(emojiParsed.preview)).toBe(false)

    // Small payload passes through untouched.
    const small = { hello: "世界" }
    const smallText = (
      await callCollabTool("thread_read", {}, async () => small)
    ).content[0]?.text
    expect(smallText).toBe(JSON.stringify(small))
  })
})

// ---------------------------------------------------------------------------
// collab-mcp.ts
// ---------------------------------------------------------------------------

describe("collab-mcp", () => {
  it("builds a turn-independent MCP spec without HEPH_TURN_ID", () => {
    const bridge = {
      daemonUrl: "http://127.0.0.1:4321",
      daemonToken: "secret-token",
    }
    const specTurn1 = collabMcpServerSpec(
      {
        threadId: "thr_1",
        agentProfileId: "ag_1",
        isSubagent: false,
      },
      bridge,
    )
    const specTurn2 = collabMcpServerSpec(
      {
        threadId: "thr_1",
        agentProfileId: "ag_1",
        isSubagent: false,
      },
      bridge,
    )
    const subagentSpec = collabMcpServerSpec(
      {
        threadId: "thr_2",
        agentProfileId: "ag_2",
        isSubagent: true,
      },
      bridge,
    )

    expect(specTurn1.id).toBe(COLLAB_MCP_SERVER_ID)
    expect(specTurn1.env).toEqual({
      HEPH_THREAD_ID: "thr_1",
      HEPH_AGENT_PROFILE_ID: "ag_1",
      HEPH_IS_SUBAGENT: "0",
      HEPH_DAEMON_URL: bridge.daemonUrl,
      HEPH_TOKEN: bridge.daemonToken,
    })
    expect("HEPH_TURN_ID" in specTurn1.env).toBe(false)
    expect(specTurn1).toEqual(specTurn2)
    expect(subagentSpec.env.HEPH_IS_SUBAGENT).toBe("1")
    expect("HEPH_TURN_ID" in subagentSpec.env).toBe(false)
  })

  it("derives isSubagent server-side and ignores spoofed identity flags", async () => {
    const rig = makeRig()
    linkDelegatedTask(rig)
    startTurn(rig.store, rig.leadThread, rig.lead)
    startTurn(rig.store, rig.subagentThread, rig.worker)

    // Subagent spoofing isSubagent: false cannot call delegate_task.
    await expect(
      rig.runtime.invokeTool(
        "delegate_task",
        {
          threadId: rig.subagentThread.id,
          agentProfileId: rig.worker.id,
          isSubagent: false,
        },
        { targetAgent: "reviewer", task: "escape" },
      ),
    ).rejects.toThrow(/subagent/i)
    expect(rig.engine.delegateTask).not.toHaveBeenCalled()

    // Subagent spoofing isSubagent: false can still call ask_parent.
    await expect(
      rig.runtime.invokeTool(
        "ask_parent",
        {
          threadId: rig.subagentThread.id,
          agentProfileId: rig.worker.id,
          isSubagent: false,
        },
        { question: "Need guidance?" },
      ),
    ).resolves.toMatchObject({ status: "answered" })

    // Lead spoofing isSubagent: true cannot call ask_parent.
    await expect(
      rig.runtime.invokeTool(
        "ask_parent",
        {
          threadId: rig.leadThread.id,
          agentProfileId: rig.lead.id,
          isSubagent: true,
        },
        { question: "Should fail" },
      ),
    ).rejects.toThrow(/lead/i)

    // Cross-workspace agent profile is rejected.
    await expect(
      rig.runtime.invokeTool(
        "list_team_agents",
        {
          threadId: rig.leadThread.id,
          agentProfileId: rig.otherWorkspaceAgent.id,
        },
        {},
      ),
    ).rejects.toThrow(/workspace/i)
  })

  it("lists non-archived workspace team agents excluding self", async () => {
    const rig = makeRig()
    const result = (await rig.runtime.invokeTool(
      "list_team_agents",
      { threadId: rig.leadThread.id, agentProfileId: rig.lead.id },
      {},
    )) as { agents: Array<{ id: string; name: string }> }

    const names = result.agents.map((a) => a.name).sort()
    expect(names).toEqual(["reviewer", "worker"])
    expect(result.agents.map((a) => a.id)).not.toContain(rig.lead.id)
    expect(result.agents.map((a) => a.id)).not.toContain(rig.archivedAgent.id)
    expect(result.agents.map((a) => a.id)).not.toContain(
      rig.otherWorkspaceAgent.id,
    )
  })

  it("shows other active global Bots with specialist routing metadata in Bot Home", async () => {
    const { store, runtime } = makeRig()
    const project = store.workspaces.create({
      name: "Docs",
      rootPath: tmpDir("heph-collab-docs-"),
    })
    const create = (name: string, botConfig?: AgentProfile["botConfig"]) =>
      store.agents.create({ name, providerId: "codex", botConfig })
    const lead = create(
      "Coordinator",
      BotConfigSchema.parse({ codeWork: "workers" }),
    )
    const home = store.agents.openHome(lead.id, tmpDir("heph-collab-home-"))
    const generalist = create("Generalist")
    const specialist = create("Writer", {
      ...BotConfigSchema.parse({ codeWork: "workers" }),
      defaultWorkspaceId: project.id,
      skillNames: ["proofread", "translate"],
    })
    store.agents.archive(create("Retired Bot").id)
    store.agents.ensureEngine({ providerId: "codex" })

    const list = () =>
      runtime.invokeTool(
        "list_team_agents",
        { threadId: home.thread.id, agentProfileId: lead.id },
        {},
      )
    const basic = (agent: AgentProfile) => ({
      id: agent.id,
      name: agent.name,
      providerId: agent.providerId,
      permissionPolicy: agent.permissionPolicy,
      codeWork: "self",
    })
    const writer = {
      ...basic(specialist),
      codeWork: "workers",
      skills: ["proofread", "translate"],
    }
    await expect(list()).resolves.toEqual({
      engines: expect.any(Array),
      projects: expect.any(Array),
      agents: [
        basic(generalist),
        {
          ...writer,
          defaultWorkspaceId: project.id,
          defaultWorkspaceName: project.name,
        },
      ],
    })
    store.workspaces.delete(project.id)
    await expect(list()).resolves.toEqual({
      engines: expect.any(Array),
      projects: expect.any(Array),
      agents: [basic(generalist), writer],
    })
  })

  it("delegates tasks with clamped timeoutMs and active parentTurnId", async () => {
    const rig = makeRig()
    const leadTurn = startTurn(rig.store, rig.leadThread, rig.lead)

    await rig.runtime.invokeTool(
      "delegate_task",
      { threadId: rig.leadThread.id, agentProfileId: rig.lead.id },
      {
        targetAgent: "worker",
        task: "Implement feature",
        isolation: "worktree",
        mode: "wait",
        timeoutMs: 999_999,
        permissionPolicy: "accept_edits",
        relayNote: "keep it concise",
        includeReferenceContext: true,
        clientRequestId: "req-1",
      },
    )

    expect(rig.engine.delegateTask).toHaveBeenCalledWith({
      parentThreadId: rig.leadThread.id,
      parentTurnId: leadTurn.id,
      parentAgentProfileId: rig.lead.id,
      targetAgent: "worker",
      task: "Implement feature",
      isolation: "worktree",
      mode: "wait",
      timeoutMs: 45_000,
      permissionPolicy: "accept_edits",
      relayNote: "keep it concise",
      includeReferenceContext: true,
      clientRequestId: "req-1",
    })

    // task_status & task_cancel pass through.
    await expect(
      rig.runtime.invokeTool(
        "task_status",
        { threadId: rig.leadThread.id, agentProfileId: rig.lead.id },
        { taskId: "task_mock" },
      ),
    ).resolves.toMatchObject({ taskId: "task_mock", status: "running" })
    await expect(
      rig.runtime.invokeTool(
        "task_cancel",
        { threadId: rig.leadThread.id, agentProfileId: rig.lead.id },
        { taskId: "task_mock", reason: "no longer needed" },
      ),
    ).resolves.toMatchObject({ taskId: "task_mock", status: "cancelled" })
    expect(rig.engine.cancelDelegatedTask).toHaveBeenCalledWith({
      parentThreadId: rig.leadThread.id,
      taskId: "task_mock",
      reason: "no longer needed",
    })
  })

  it("rejects caller impersonation on lead and subagent threads", async () => {
    const rig = makeRig()
    linkDelegatedTask(rig)

    // Non-lead member cannot impersonate Lead on a non-subagent thread.
    await expect(
      rig.runtime.invokeTool(
        "list_team_agents",
        { threadId: rig.leadThread.id, agentProfileId: rig.worker.id },
        {},
      ),
    ).rejects.toThrow("collab caller is not the active Lead of this thread")

    // When activeAgentProfileId points to a non-archived agent, that agent is active Lead.
    rig.store.threads.setActiveAgent(rig.leadThread.id, rig.worker.id)
    await expect(
      rig.runtime.invokeTool(
        "list_team_agents",
        { threadId: rig.leadThread.id, agentProfileId: rig.worker.id },
        {},
      ),
    ).resolves.toHaveProperty("agents")
    await expect(
      rig.runtime.invokeTool(
        "list_team_agents",
        { threadId: rig.leadThread.id, agentProfileId: rig.lead.id },
        {},
      ),
    ).rejects.toThrow("collab caller is not the active Lead of this thread")

    // Archived activeAgentProfileId falls back to channel.leadAgentId.
    const tempLead = rig.store.agents.create({
      workspaceId: rig.leadThread.workspaceId,
      name: "temp-lead",
      providerId: "claude-code",
      permissionPolicy: "full_access",
    })
    rig.store.threads.setActiveAgent(rig.leadThread.id, tempLead.id)
    rig.store.agents.archive(tempLead.id)
    await expect(
      rig.runtime.invokeTool(
        "list_team_agents",
        { threadId: rig.leadThread.id, agentProfileId: rig.lead.id },
        {},
      ),
    ).resolves.toHaveProperty("agents")
    await expect(
      rig.runtime.invokeTool(
        "list_team_agents",
        { threadId: rig.leadThread.id, agentProfileId: tempLead.id },
        {},
      ),
    ).rejects.toThrow("collab caller is not the active Lead of this thread")

    // Another agent cannot impersonate the assigned subagent.
    await expect(
      rig.runtime.invokeTool(
        "thread_read",
        {
          threadId: rig.subagentThread.id,
          agentProfileId: rig.readonlyAgent.id,
        },
        {},
      ),
    ).rejects.toThrow(/not the assigned subagent/i)

    // Subagent thread without a delegated_tasks row rejects cleanly.
    const orphanSubagent = rig.store.threads.create({
      channelId: rig.channel.id,
      workspaceId: rig.workspaceId,
      title: "Orphan subagent",
      parentThreadId: rig.leadThread.id,
      relationshipToParent: "subagent",
    })
    await expect(
      rig.runtime.invokeTool(
        "thread_read",
        { threadId: orphanSubagent.id, agentProfileId: rig.worker.id },
        {},
      ),
    ).rejects.toThrow(/not the assigned subagent/i)
  })

  it("refuses task_send when child has a pending delegated question", async () => {
    const rig = makeRig()
    const leadTurn = startTurn(rig.store, rig.leadThread, rig.lead)
    const task = linkDelegatedTask(rig)
    const question = rig.store.delegatedQuestions.raise({
      workspaceId: rig.workspaceId,
      taskId: task.id,
      parentThreadId: rig.leadThread.id,
      childThreadId: rig.subagentThread.id,
      question: "Which API shape?",
    })

    await expect(
      rig.runtime.invokeTool(
        "task_send",
        { threadId: rig.leadThread.id, agentProfileId: rig.lead.id },
        { childThreadId: rig.subagentThread.id, message: "keep going" },
      ),
    ).rejects.toThrow(new RegExp(`pending_request.*${question.id}`, "s"))
    expect(rig.engine.sendToDelegatedTask).not.toHaveBeenCalled()

    // Unowned child thread is refused.
    await expect(
      rig.runtime.invokeTool(
        "task_send",
        { threadId: rig.leadThread.id, agentProfileId: rig.lead.id },
        { childThreadId: rig.unrelatedThread.id, message: "hi" },
      ),
    ).rejects.toThrow(/not a delegated task owned/i)

    // Once answered via pending_request, task_send succeeds.
    await rig.runtime.invokeTool(
      "pending_request",
      { threadId: rig.leadThread.id, agentProfileId: rig.lead.id },
      {
        action: "respond",
        childThreadId: rig.subagentThread.id,
        questionId: question.id,
        answer: "Use REST",
      },
    )
    await expect(
      rig.runtime.invokeTool(
        "task_send",
        { threadId: rig.leadThread.id, agentProfileId: rig.lead.id },
        {
          childThreadId: rig.subagentThread.id,
          message: "proceed",
          mode: "auto",
        },
      ),
    ).resolves.toEqual({
      status: "dispatched",
      childThreadId: rig.subagentThread.id,
    })
    expect(rig.engine.sendToDelegatedTask).toHaveBeenCalledWith(
      expect.objectContaining({ parentTurnId: leadTurn.id }),
    )
  })

  it("pending_request reads/answers delegated_questions only and never touches decision_gates", async () => {
    const rig = makeRig()
    const task = linkDelegatedTask(rig)
    const question = rig.store.delegatedQuestions.raise({
      workspaceId: rig.workspaceId,
      taskId: task.id,
      parentThreadId: rig.leadThread.id,
      childThreadId: rig.subagentThread.id,
      question: "Pick option A or B?",
      options: ["A", { label: "Option B", value: "B" }],
    })
    const humanGate = rig.store.gates.raise({
      workspaceId: rig.workspaceId,
      threadId: rig.subagentThread.id,
      kind: "permission",
      title: "Approve write",
      payload: { path: "foo.ts" },
    })

    const readRes = (await rig.runtime.invokeTool(
      "pending_request",
      { threadId: rig.leadThread.id, agentProfileId: rig.lead.id },
      {
        action: "read",
        childThreadId: rig.subagentThread.id,
        questionId: question.id,
      },
    )) as { status: string; question: string; questionId: string }
    expect(readRes).toMatchObject({
      questionId: question.id,
      status: "pending",
      question: "Pick option A or B?",
    })

    // Cannot target a human DecisionGate via pending_request.
    startTurn(rig.store, rig.leadThread, rig.lead)
    await expect(
      rig.runtime.invokeTool(
        "pending_request",
        { threadId: rig.leadThread.id, agentProfileId: rig.lead.id },
        {
          action: "respond",
          childThreadId: rig.subagentThread.id,
          questionId: humanGate.id,
          answer: "approved",
        },
      ),
    ).rejects.toThrow(/delegated question/i)
    expect(rig.store.gates.get(humanGate.id)?.status).toBe("pending")

    const answerRes = (await rig.runtime.invokeTool(
      "pending_request",
      { threadId: rig.leadThread.id, agentProfileId: rig.lead.id },
      {
        action: "respond",
        childThreadId: rig.subagentThread.id,
        questionId: question.id,
        answer: "B",
      },
    )) as { status: string; answer: string; answeredBy: string }
    expect(answerRes).toMatchObject({
      status: "answered",
      answer: "B",
      answeredBy: "lead_agent",
    })
    expect(rig.engine.answerDelegatedQuestion).toHaveBeenCalledWith({
      questionId: question.id,
      answer: "B",
      answeredBy: "lead_agent",
      expectedParentThreadId: rig.leadThread.id,
    })
    expect(rig.store.gates.get(humanGate.id)?.status).toBe("pending")
  })

  it("scopes workspace discovery, untrusted history and cross-channel reads to the Lead's workspace", async () => {
    const rig = makeRig()
    linkDelegatedTask(rig)
    const lead = { threadId: rig.leadThread.id, agentProfileId: rig.lead.id }
    const subagent = {
      threadId: rig.subagentThread.id,
      agentProfileId: rig.worker.id,
    }
    const channel = rig.store.channels.create({
      workspaceId: rig.workspaceId,
      kind: "channel",
      name: "release",
      leadAgentId: rig.worker.id,
      memberAgentIds: [rig.worker.id],
    })
    rig.store.threads.create({
      workspaceId: rig.workspaceId,
      channelId: channel.id,
      title: "Main",
    })
    const thread = rig.store.threads.create({
      workspaceId: rig.workspaceId,
      channelId: channel.id,
    })
    const body = `${"🚀".repeat(200)}分段读取${"你好".repeat(200)}`
    const append = (threadId: string, text: string) =>
      rig.store.messages.append({
        threadId,
        authorType: "human",
        authorLabel: "Me",
        body: text,
      })
    append(thread.id, "earlier message")
    const last = append(thread.id, body)
    append(rig.otherWorkspaceThread.id, "分段读取 secret")
    const args = {
      workspaceId: rig.otherWorkspaceThread.workspaceId,
      query: "分段读取",
    }

    const listed = (await rig.runtime.invokeTool(
      "workspace_list_threads",
      lead,
      args,
    )) as { threads: { threadId: string }[] }
    expect(listed).toMatchObject({ _untrustedData: true })
    expect(listed.threads[0]).toMatchObject({
      threadId: thread.id,
      channelId: channel.id,
      title: channel.name,
      updatedAt: last.createdAt,
      messageCount: 2,
      leadAgentName: rig.worker.name,
      lastMessagePreview: "🚀".repeat(120),
    })
    expect(listed.threads.map((t) => t.threadId)).not.toContain(
      rig.otherWorkspaceThread.id,
    )
    const result = (await rig.runtime.invokeTool(
      "workspace_search_messages",
      lead,
      args,
    )) as { messages: { snippet: string }[] }
    expect(result).toMatchObject({
      _untrustedData: true,
      messages: [
        {
          threadId: thread.id,
          channelId: channel.id,
          authorLabel: "Me",
          createdAt: last.createdAt,
          snippet: expect.stringContaining(args.query),
          _untrustedData: true,
        },
      ],
    })
    expect(result.messages[0].snippet.length).toBeLessThanOrEqual(160)
    await expect(
      rig.runtime.invokeTool("thread_read", lead, {
        threadId: thread.id,
        messageId: last.id,
      }),
    ).resolves.toMatchObject({ _untrustedData: true, message: { body } })
    await expect(
      rig.runtime.invokeTool("thread_read", lead, {
        threadId: rig.otherWorkspaceThread.id,
      }),
    ).rejects.toThrow(/not accessible/)
    for (const tool of [
      "workspace_list_threads",
      "workspace_search_messages",
    ]) {
      expect(toolsForRole(true)).not.toContain(tool)
      await expect(
        rig.runtime.invokeTool(tool, subagent, args),
      ).rejects.toThrow(/subagent/)
    }
    rig.store.threads.delete(thread.id)
    await expect(
      rig.runtime.invokeTool("thread_read", lead, { threadId: thread.id }),
    ).rejects.toThrow(/not accessible/)
    await expect(
      rig.runtime.invokeTool("workspace_search_messages", lead, args),
    ).resolves.toMatchObject({ messages: [] })
  })

  it("defaults workspace thread lists to 20 and caps requested rows at 50", async () => {
    const rig = makeRig()
    const lead = { threadId: rig.leadThread.id, agentProfileId: rig.lead.id }
    for (let i = 0; i < 51; i++) {
      rig.store.threads.create({
        workspaceId: rig.workspaceId,
        channelId: rig.channel.id,
      })
    }
    for (const [args, expected] of [
      [{}, 20],
      [{ limit: 2 }, 2],
      [{ limit: 90 }, 50],
    ] as const) {
      const result = (await rig.runtime.invokeTool(
        "workspace_list_threads",
        lead,
        args,
      )) as { threads: unknown[] }
      expect(result.threads).toHaveLength(expected)
    }
  })

  it("thread_read enforces thread access boundaries and paginates multi-byte CJK by UTF-8 bytes", async () => {
    const rig = makeRig()
    linkDelegatedTask(rig)
    const siblingThread = rig.store.threads.create({
      channelId: rig.channel.id,
      workspaceId: rig.workspaceId,
      title: "Sibling subagent",
      parentThreadId: rig.leadThread.id,
      relationshipToParent: "subagent",
    })
    rig.store.messages.append({
      threadId: rig.leadThread.id,
      authorType: "human",
      authorLabel: "human",
      body: "parent message",
    })
    const longCjk = "你好世界测试🚀分段读取"
    const childMsg = rig.store.messages.append({
      threadId: rig.subagentThread.id,
      authorType: "agent",
      authorLabel: "worker",
      body: longCjk,
    })

    // Subagent can read itself and its ancestor, but not sibling/unrelated/other-ws.
    await expect(
      rig.runtime.invokeTool(
        "thread_read",
        { threadId: rig.subagentThread.id, agentProfileId: rig.worker.id },
        { threadId: rig.leadThread.id },
      ),
    ).resolves.toMatchObject({ threadId: rig.leadThread.id })
    await expect(
      rig.runtime.invokeTool(
        "thread_read",
        { threadId: rig.subagentThread.id, agentProfileId: rig.worker.id },
        { threadId: siblingThread.id },
      ),
    ).rejects.toThrow(/access denied/i)
    await expect(
      rig.runtime.invokeTool(
        "thread_read",
        { threadId: rig.subagentThread.id, agentProfileId: rig.worker.id },
        { threadId: rig.unrelatedThread.id },
      ),
    ).rejects.toThrow(/access denied/i)
    await expect(
      rig.runtime.invokeTool(
        "thread_read",
        { threadId: rig.subagentThread.id, agentProfileId: rig.worker.id },
        { threadId: rig.otherWorkspaceThread.id },
      ),
    ).rejects.toThrow(/not accessible/i)

    // Lead can read owned delegated child and paginate CJK bytes cleanly.
    const chunks: string[] = []
    let textOffset: number | null = 0
    while (textOffset !== null) {
      const page = (await rig.runtime.invokeTool(
        "thread_read",
        { threadId: rig.leadThread.id, agentProfileId: rig.lead.id },
        {
          threadId: rig.subagentThread.id,
          messageId: childMsg.id,
          textOffset,
          maxBytes: 7,
        },
      )) as {
        message: {
          body: string
          textTruncated: boolean
          nextTextOffset: number | null
        }
      }
      expect(page.message.body).not.toContain("\uFFFD")
      expect(Buffer.byteLength(page.message.body, "utf8")).toBeLessThanOrEqual(
        7,
      )
      chunks.push(page.message.body)
      textOffset = page.message.nextTextOffset
    }
    expect(chunks.join("")).toBe(longCjk)
    expect(chunks.length).toBeGreaterThan(2)
  })

  it("thread_read enforces shared serialized UTF-8 budget in list mode and preserves nextTextOffset for escaped single messages", async () => {
    const rig = makeRig()
    const chunkBody = "你好世界\n".repeat(700)
    for (let i = 0; i < 4; i++) {
      rig.store.messages.append({
        threadId: rig.leadThread.id,
        authorType: "agent",
        authorLabel: "lead",
        body: `${i}:${chunkBody}`,
      })
    }

    const unbounded = vi.spyOn(rig.store.messages, "listByThread")
    const listRes = (await rig.runtime.invokeTool(
      "thread_read",
      { threadId: rig.leadThread.id, agentProfileId: rig.lead.id },
      { limit: 10, maxBytes: 12_000 },
    )) as {
      threadId: string
      messages: Array<{ sequence: number; body: string }>
      hasMore: boolean
      nextSequence: number | null
    }
    expect(unbounded).not.toHaveBeenCalled()
    unbounded.mockRestore()
    const listJsonBytes = Buffer.byteLength(JSON.stringify(listRes), "utf8")
    expect(listJsonBytes).toBeLessThan(MCP_RESULT_MAX_BYTES)
    expect(listRes.hasMore).toBe(true)
    expect(listRes.messages.length).toBeGreaterThanOrEqual(1)
    expect(listRes.messages.length).toBeLessThan(4)
    expect(listRes.nextSequence).toBe(listRes.messages.at(-1)?.sequence)

    // Single-message CJK + newline-heavy content with maxBytes = MCP_RESULT_MAX_BYTES
    // shrinks the body slice so JSON escaping keeps the result under 30,000 bytes
    // while preserving exact nextTextOffset continuation.
    const heavyBody = '中\n"\\'.repeat(5_000)
    const heavyMsg = rig.store.messages.append({
      threadId: rig.leadThread.id,
      authorType: "agent",
      authorLabel: "lead",
      body: heavyBody,
    })

    const parts: string[] = []
    let offset: number | null = 0
    while (offset !== null) {
      const page = (await rig.runtime.invokeTool(
        "thread_read",
        { threadId: rig.leadThread.id, agentProfileId: rig.lead.id },
        {
          messageId: heavyMsg.id,
          textOffset: offset,
          maxBytes: MCP_RESULT_MAX_BYTES,
        },
      )) as {
        threadId: string
        message: {
          body: string
          textTruncated: boolean
          nextTextOffset: number | null
        }
      }
      const serializedBytes = Buffer.byteLength(JSON.stringify(page), "utf8")
      expect(serializedBytes).toBeLessThan(MCP_RESULT_MAX_BYTES)
      expect(page.message.body).not.toContain("\uFFFD")
      if (offset === 0) {
        expect(page.message.textTruncated).toBe(true)
        expect(page.message.nextTextOffset).toBeGreaterThan(0)
      }
      parts.push(page.message.body)
      offset = page.message.nextTextOffset
    }
    expect(parts.join("")).toBe(heavyBody)
  })

  it("supports thread_post_artifact without rootRequestId and requires active turn for turn-bound and mutating lead tools", async () => {
    const rig = makeRig()
    const task = linkDelegatedTask(rig)
    const question = rig.store.delegatedQuestions.raise({
      workspaceId: rig.workspaceId,
      taskId: task.id,
      parentThreadId: rig.leadThread.id,
      childThreadId: rig.subagentThread.id,
      question: "Need input?",
    })

    // Without active turn: read-only tools work, mutating lead and turn-bound tools reject.
    await expect(
      rig.runtime.invokeTool(
        "list_team_agents",
        { threadId: rig.leadThread.id, agentProfileId: rig.lead.id },
        {},
      ),
    ).resolves.toHaveProperty("agents")
    await expect(
      rig.runtime.invokeTool(
        "task_status",
        { threadId: rig.leadThread.id, agentProfileId: rig.lead.id },
        { taskId: task.id },
      ),
    ).resolves.toMatchObject({ taskId: task.id })
    await expect(
      rig.runtime.invokeTool(
        "thread_read",
        { threadId: rig.leadThread.id, agentProfileId: rig.lead.id },
        {},
      ),
    ).resolves.toMatchObject({ threadId: rig.leadThread.id, messages: [] })
    await expect(
      rig.runtime.invokeTool(
        "pending_request",
        { threadId: rig.leadThread.id, agentProfileId: rig.lead.id },
        {
          action: "read",
          childThreadId: rig.subagentThread.id,
          questionId: question.id,
        },
      ),
    ).resolves.toMatchObject({ questionId: question.id, status: "pending" })
    await expect(
      rig.runtime.invokeTool(
        "delegate_task",
        { threadId: rig.leadThread.id, agentProfileId: rig.lead.id },
        { targetAgent: "worker", task: "do work" },
      ),
    ).rejects.toThrow(/active turn/i)
    await expect(
      rig.runtime.invokeTool(
        "task_send",
        { threadId: rig.leadThread.id, agentProfileId: rig.lead.id },
        { childThreadId: rig.subagentThread.id, message: "follow up" },
      ),
    ).rejects.toThrow(/active turn/i)
    await expect(
      rig.runtime.invokeTool(
        "task_cancel",
        { threadId: rig.leadThread.id, agentProfileId: rig.lead.id },
        { taskId: task.id },
      ),
    ).rejects.toThrow(/active turn/i)
    await expect(
      rig.runtime.invokeTool(
        "pending_request",
        { threadId: rig.leadThread.id, agentProfileId: rig.lead.id },
        {
          action: "respond",
          childThreadId: rig.subagentThread.id,
          questionId: question.id,
          answer: "yes",
        },
      ),
    ).rejects.toThrow(/active turn/i)
    await expect(
      rig.runtime.invokeTool(
        "ask_human_gate",
        { threadId: rig.leadThread.id, agentProfileId: rig.lead.id },
        { question: "Proceed?" },
      ),
    ).rejects.toThrow(/active turn/i)
    await expect(
      rig.runtime.invokeTool(
        "thread_post_artifact",
        { threadId: rig.leadThread.id, agentProfileId: rig.lead.id },
        { title: "Memo", body: "hello" },
      ),
    ).rejects.toThrow(/active turn/i)
    await expect(
      rig.runtime.invokeTool(
        "check_user_feedback",
        { threadId: rig.leadThread.id, agentProfileId: rig.lead.id },
        {},
      ),
    ).rejects.toThrow(/active turn/i)

    // Turn without triggerMessageId (no rootRequestId) can still post artifact.
    const subTurn = startTurn(rig.store, rig.subagentThread, rig.worker, {
      withTrigger: false,
    })
    const artifactRes = (await rig.runtime.invokeTool(
      "thread_post_artifact",
      { threadId: rig.subagentThread.id, agentProfileId: rig.worker.id },
      { title: "Summary", body: "Done without rootRequestId" },
    )) as { status: string; artifactId: string }
    expect(artifactRes.status).toBe("attached")
    const posted = rig.store.messages.listByThread(rig.subagentThread.id).at(-1)
    expect(posted?.artifactIds).toEqual([artifactRes.artifactId])
    expect(posted?.rootRequestId).toBeUndefined()

    // check_user_feedback uses the dynamically resolved active turnId.
    await rig.runtime.invokeTool(
      "check_user_feedback",
      { threadId: rig.subagentThread.id, agentProfileId: rig.worker.id },
      {},
    )
    expect(rig.engine.takeSteeringSnapshot).toHaveBeenCalledWith(
      rig.subagentThread.id,
      subTurn.id,
      undefined,
    )

    // ask_human_gate binds to active turn and resolves through GateService.
    const gatePromise = rig.runtime.invokeTool(
      "ask_human_gate",
      { threadId: rig.subagentThread.id, agentProfileId: rig.worker.id },
      { question: "Ship it?" },
    )
    const pendingGate = rig.store.gates.listPending(rig.workspaceId)[0]
    expect(pendingGate?.turnId).toBe(subTurn.id)
    if (!pendingGate) throw new Error("expected pending gate")
    rig.gates.resolveGate(pendingGate.id, { answer: "yes" }, "human")
    await expect(gatePromise).resolves.toMatchObject({
      status: "resolved",
      gateId: pendingGate.id,
      resolution: { answer: "yes" },
    })

    // Once completed, ask_parent requires an active turn again.
    rig.store.turns.complete({ turnId: subTurn.id })
    await expect(
      rig.runtime.invokeTool(
        "ask_parent",
        { threadId: rig.subagentThread.id, agentProfileId: rig.worker.id },
        { question: "After turn ended?" },
      ),
    ).rejects.toThrow(/active turn/i)
  })
})

it("discovers tools before a turn, enforcing role and delegated/thread ceilings on calls", async () => {
  const rig = makeRig()
  linkDelegatedTask(rig, rig.subagentThread, "readonly")
  for (const roleScope of ["lead", "subagent", "all"] as const) {
    for (const risk of ["read", "write"] as const) {
      rig.ctx.agentTools.register(
        {
          name: `demo_${roleScope}_${risk}`,
          risk,
          roleScope,
          inputJsonSchema: { type: "object" },
          description: "Demo",
          parseInput: () => 42,
          handler: (value, caller) => ({
            value,
            policy: caller.permissionPolicy,
          }),
        },
        "demo",
      )
    }
  }
  const child = {
    threadId: rig.subagentThread.id,
    agentProfileId: rig.worker.id,
    isSubagent: false,
  }
  const lead = { threadId: rig.leadThread.id, agentProfileId: rig.lead.id }
  const names = (identity: typeof lead) =>
    rig.runtime
      .listTools(identity)
      .tools.map((t) => t.name)
      .filter((name) => name.startsWith("demo_"))
  expect(names(child)).toEqual(["demo_subagent_read", "demo_all_read"])
  expect(names(lead)).toEqual([
    "demo_lead_read",
    "demo_lead_write",
    "demo_all_read",
    "demo_all_write",
  ])
  startTurn(rig.store, rig.subagentThread, rig.worker)
  await expect(
    rig.runtime.invokeTool("demo_lead_read", child, {}),
  ).rejects.toThrow(/not allowed/)
  await expect(
    rig.runtime.invokeTool("demo_all_write", child, {}),
  ).rejects.toThrow(/not allowed/)
  expect(await rig.runtime.invokeTool("demo_subagent_read", child, {})).toEqual(
    { value: 42, policy: "readonly" },
  )
  const thread = rig.store.threads.create({
    channelId: rig.channel.id,
    workspaceId: rig.workspaceId,
    permissionPolicyCeiling: "readonly",
  })
  expect(names({ ...lead, threadId: thread.id })).toEqual([
    "demo_lead_read",
    "demo_all_read",
  ])
})

it("inspects self or an active workspace agent with model-dependent safe options", async () => {
  const rig = makeRig()
  registerInspectAgent(rig.ctx)
  const handler = vi.fn((params: unknown) => ({
    models: {
      currentModelId: "small",
      availableModels: [{ modelId: "small", name: "Small" }],
    },
    configOptions: [
      { id: "mode", options: [{ value: "full_access" }] },
      {
        id: "effort",
        options: [
          { value: (params as { modelId?: string }).modelId ? "low" : "high" },
        ],
      },
    ],
  }))
  rig.ctx.rpc.register({ method: "acp.describeOptions", handler })
  startTurn(rig.store, rig.leadThread, rig.lead)
  const inspect = (params: object) =>
    rig.runtime.invokeTool(
      "inspect_agent",
      { threadId: rig.leadThread.id, agentProfileId: rig.lead.id },
      params,
    )
  const result = await inspect({})
  expect(result).toMatchObject({
    agents: expect.arrayContaining([
      expect.objectContaining({
        id: rig.lead.id,
        isSelf: true,
        permissionPolicy: "full_access",
      }),
    ]),
    inspected: {
      agentProfileId: rig.lead.id,
      currentModel: "small",
      availableModels: [{ modelId: "small", name: "Small" }],
      configOptions: [{ id: "effort", options: [{ value: "high" }] }],
    },
  })
  expect((result as { agents: unknown[] }).agents).toHaveLength(3)
  expect(
    await inspect({ agentProfileId: rig.worker.id, model: "small" }),
  ).toMatchObject({
    inspected: {
      agentProfileId: rig.worker.id,
      configOptions: [{ id: "effort", options: [{ value: "low" }] }],
    },
  })
  expect(handler).toHaveBeenLastCalledWith({
    providerId: "codex",
    cwd: rig.store.workspaces.get(rig.workspaceId)?.rootPath,
    modelId: "small",
  })
  for (const agent of [rig.archivedAgent, rig.otherWorkspaceAgent])
    await expect(inspect({ agentProfileId: agent.id })).rejects.toThrow(
      /unavailable/,
    )
  expect(handler).toHaveBeenCalledTimes(2)
})

describe("managed memory and suggestions", () => {
  it("restricts active memories by ownership, access and issued role", async () => {
    const rig = makeRig()
    const { runtime, store, leadThread, lead, ctx, engine, workspaceId } = rig
    registerMemoryTools(ctx, engine)
    const caller = { threadId: leadThread.id, agentProfileId: lead.id }
    const invoke = (tool: string, input = {}) =>
      runtime.invokeTool(tool, caller, input)
    const memory = { scope: "bot", title: "Updates", body: "Keep them short" }
    startTurn(store, leadThread, lead)
    await expect(invoke("memory_save", memory)).rejects.toThrow(/not enabled/)
    expect(runtime.listTools(caller).instructions).not.toContain("memory_save")
    store.agents.update(lead.id, {
      botConfig: {
        codeWork: "self",
        memoryEnabled: true,
        projectAccess: "selected",
        allowedWorkspaceIds: [workspaceId],
      },
    })
    expect(runtime.listTools(caller).instructions).toContain("memory_save")
    const blocked = { targetWorkspaceId: rig.otherWorkspaceThread.workspaceId }
    await expect(invoke("memory_list", blocked)).rejects.toThrow(/access/)
    await expect(
      invoke("memory_save", { ...memory, scope: "project", ...blocked }),
    ).rejects.toThrow(/access/)
    await expect(
      invoke("memory_save", { ...memory, body: "token=abcdefghijklmnop" }),
    ).rejects.toThrow(/secret/)
    await invoke("memory_save", memory)
    await invoke("memory_save", { ...memory, scope: "project" })
    const [entry] = store.memories.list({
      scope: "bot",
      agentProfileId: lead.id,
    })
    expect(entry).toMatchObject({
      ...memory,
      createdBy: "agent",
      sourceThreadId: leadThread.id,
    })
    await expect(invoke("memory_list")).resolves.toMatchObject({
      _untrustedData: true,
      memories: [entry, { scope: "project" }],
    })

    linkDelegatedTask(rig)
    startTurn(store, rig.subagentThread, rig.worker)
    const worker = {
      threadId: rig.subagentThread.id,
      agentProfileId: rig.worker.id,
    }
    await expect(
      runtime.invokeTool("memory_list", worker, {}),
    ).resolves.toMatchObject({
      memories: [{ scope: "project" }],
    })
    await expect(
      runtime.invokeTool("memory_list", worker, blocked),
    ).rejects.toThrow(/access/)
    for (const tool of ["memory_save", "memory_forget", "bot_suggest"])
      await expect(runtime.invokeTool(tool, worker, {})).rejects.toThrow(
        /not allowed/,
      )
    const foreign = store.memories.save({
      ...memory,
      scope: "bot",
      agentProfileId: rig.worker.id,
      createdBy: "human",
    })
    await expect(invoke("memory_forget", { id: foreign.id })).rejects.toThrow(
      /unavailable/,
    )
    await invoke("memory_forget", { id: entry.id })
    await expect(invoke("memory_save", memory)).rejects.toThrow(/forgotten/i)
    await expect(
      invoke("memory_list", { scope: "bot" }),
    ).resolves.toMatchObject({ memories: [] })
  })

  it("rejects suggestions from a bare engine Lead", async () => {
    const { runtime, store, leadThread, lead, ctx, engine } = makeRig()
    registerMemoryTools(ctx, engine)
    startTurn(store, leadThread, lead)
    // Channels reject engine Leads at creation. Exercise the tool guard independently.
    const get = store.agents.get.bind(store.agents)
    vi.spyOn(store.agents, "get").mockImplementation((id) =>
      id === lead.id ? { ...lead, kind: "engine" } : get(id),
    )
    await expect(
      runtime.invokeTool(
        "bot_suggest",
        { threadId: leadThread.id, agentProfileId: lead.id },
        { title: "Docs", why: "Release pending", ask: "Review it" },
      ),
    ).rejects.toThrow(/active Bot Lead/)
    expect(store.botSuggestions.list()).toEqual([])
  })

  it.each(["ask", "readonly"] as const)(
    "%s Bot Leads suggest without approval and respect check-in bounds",
    async (permissionPolicy) => {
      const { runtime, store, lead, ctx, engine, workspaceId, channel } =
        makeRig()
      registerMemoryTools(ctx, engine)
      store.agents.update(lead.id, {
        permissionPolicy,
        botConfig: {
          codeWork: "self",
          projectAccess: "none",
          memoryEnabled: false,
        },
      })
      const thread = store.threads.create({
        channelId: channel.id,
        workspaceId,
        title: "Check-in",
        origin: { kind: "automation", sourceId: `bot-checkin:${lead.id}` },
      })
      const caller = { threadId: thread.id, agentProfileId: lead.id }
      const turn = startTurn(store, thread, lead)
      expect(runtime.listTools(caller).tools.map(({ name }) => name)).toEqual([
        "list_team_agents",
        "bot_suggest",
      ])
      for (const tool of ["delegate_task", "memory_save"])
        await expect(runtime.invokeTool(tool, caller, {})).rejects.toThrow(
          /not allowed/,
        )
      await expect(
        runtime.invokeTool("list_team_agents", caller, {}),
      ).resolves.toMatchObject({ projects: [] })
      const suggest = (title: string, extra = {}) =>
        runtime.invokeTool("bot_suggest", caller, {
          title,
          why: "Release pending",
          ask: "Review it",
          ...extra,
        })
      await expect(
        suggest("foo", { ask: "Bearer abcdefghijklmno" }),
      ).rejects.toThrow(/secret/)
      await expect(
        suggest("foo", { targetWorkspaceId: workspaceId }),
      ).rejects.toThrow()
      await expect(
        suggest("foo", { checkInRunId: "spoofed" }),
      ).rejects.toThrow()
      for (const title of ["Docs", "Build", "CI"])
        await expect(suggest(title)).resolves.toMatchObject({
          title,
          checkInRunId: turn.triggerMessageId,
        })
      await expect(suggest("Roadmap")).rejects.toThrow(/3/)
      expect(store.gates.listPending(workspaceId)).toEqual([])
      const suggestions = store.botSuggestions.list()
      expect(suggestions).toHaveLength(3)
      store.botSuggestions.resolve(suggestions[0].id, "dismissed")
      store.turns.complete({ turnId: turn.id })
      startTurn(store, thread, lead)
      await expect(suggest(suggestions[0].title.toLowerCase())).rejects.toThrow(
        /dismissed/,
      )
      await expect(suggest("Roadmap")).resolves.toMatchObject({
        title: "Roadmap",
      })
    },
  )
})

describe("managed thread_delete", () => {
  function setup(policy: PermissionPolicy = "full_access") {
    const rig = makeRig()
    const { store, ctx, lead, leadThread, runtime } = rig
    registerThreadDelete(ctx)
    store.agents.update(lead.id, { permissionPolicy: policy })
    const remove = vi.fn((params: unknown) => {
      const { threadId } = params as { threadId: string }
      return { ...store.threads.delete(threadId), retainedWorktreeIds: [] }
    })
    ctx.rpc.register({ method: "thread.delete", handler: remove })
    const fork = (parent = leadThread) =>
      store.threads.create({
        workspaceId: parent.workspaceId,
        channelId: parent.channelId,
        parentThreadId: parent.id,
        relationshipToParent: "fork",
        title: "Review fork",
      })
    const caller = (thread = leadThread, agent = lead) => {
      startTurn(store, thread, agent)
      const identity = { threadId: thread.id, agentProfileId: agent.id }
      return {
        visible: runtime
          .listTools(identity)
          .tools.some((t) => t.name === "thread_delete"),
        invoke: (...threadIds: string[]) =>
          runtime.invokeTool("thread_delete", identity, { threadIds }),
      }
    }
    return { ...rig, caller, remove, fork }
  }

  it.each(["full_access", "ask", "accept_edits"] as const)(
    "deletes a cancelled delegation and fork once under %s",
    async (policy) => {
      const rig = setup(policy)
      const { store, subagentThread: child, fork, caller, remove } = rig
      const task = linkDelegatedTask(rig)
      store.delegatedTasks.update(task.id, { status: "cancelled" })
      const sibling = fork()
      const nested = fork(child)
      const { visible, invoke } = caller()
      expect(visible).toBe(true)
      const result = invoke(nested.id, child.id, sibling.id, child.id)
      if (policy !== "full_access") {
        await vi.waitFor(() =>
          expect(store.gates.listPending()).toHaveLength(1),
        )
        const [gate] = store.gates.listPending()
        expect(remove).not.toHaveBeenCalled()
        expect(gate.title).toContain("3")
        expect(gate.payload).toMatchObject({
          toolName: "thread_delete",
          allowSessionOption: false,
        })
        for (const thread of [child, sibling, nested]) {
          expect(JSON.stringify(gate.payload)).toContain(thread.title)
          expect(JSON.stringify(gate.payload)).toContain(thread.id)
        }
        rig.gates.resolveGate(gate.id, { outcome: "approved" }, "human")
      }
      await expect(result).resolves.toEqual({
        deletedThreadIds: expect.arrayContaining([
          child.id,
          nested.id,
          sibling.id,
        ]),
        retainedWorktreeIds: [],
      })
      expect(remove).toHaveBeenCalledTimes(2)
      expect(store.delegatedTasks.get(task.id)).toBeUndefined()
      for (const thread of [child, nested, sibling])
        expect(store.threads.get(thread.id)).toBeUndefined()
      expect(store.gates.listPending()).toHaveLength(0)
    },
  )

  it.each(["readonly", "subagent"])(
    "hides and denies cleanup to %s",
    async (role) => {
      const rig = setup(role === "readonly" ? "readonly" : "full_access")
      linkDelegatedTask(rig)
      const { visible, invoke } =
        role === "readonly"
          ? rig.caller()
          : rig.caller(rig.subagentThread, rig.worker)
      expect(visible).toBe(false)
      await expect(invoke(rig.fork().id)).rejects.toThrow(/not allowed/)
      expect(rig.remove).not.toHaveBeenCalled()
    },
  )

  it("validates the whole batch before asking, including caller ancestry, workspace and bounds", async () => {
    const rig = setup("ask")
    const parent = rig.fork()
    const self = rig.fork(parent)
    const { invoke } = rig.caller(self)
    const valid = rig.fork().id
    for (const [id, reason] of [
      [parent.id, /ancestor/i],
      [self.id, /caller/i],
      [rig.leadThread.id, /root/i],
      [rig.unrelatedThread.id, /root/i],
      [rig.fork(rig.otherWorkspaceThread).id, /workspace/i],
      ["missing", /not found/i],
    ] as const) {
      await expect(invoke(valid, id)).rejects.toThrow(reason)
    }
    await expect(invoke(valid, "")).rejects.toThrow()
    await expect(invoke()).rejects.toThrow()
    await expect(invoke(...Array(21).fill(valid))).rejects.toThrow()
    expect(rig.store.gates.listPending()).toHaveLength(0)
    expect(rig.remove).not.toHaveBeenCalled()
  })

  it.each(["task", "turn", "gate", "question", "hold"])(
    "rejects a subtree with a live %s",
    async (blocker) => {
      const rig = setup()
      const { store, workspaceId, subagentThread: child, worker } = rig
      const task = linkDelegatedTask(rig)
      if (blocker !== "task")
        store.delegatedTasks.update(task.id, { status: "completed" })
      const nested = rig.fork(child)
      if (blocker === "turn") startTurn(store, nested, worker)
      if (blocker === "gate")
        store.gates.raise({
          workspaceId,
          threadId: nested.id,
          kind: "permission",
          title: "Allow?",
          payload: {},
        })
      if (blocker === "question")
        store.delegatedQuestions.raise({
          workspaceId,
          taskId: task.id,
          parentThreadId: task.parentThreadId,
          childThreadId: child.id,
          question: "Continue?",
        })
      if (blocker === "hold")
        store.orchestrator.dispatch({
          type: "acp.hold_changed",
          hold: {
            threadId: nested.id,
            agentProfileId: worker.id,
            handleId: "held",
            heldSince: new Date().toISOString(),
            backgroundTaskCount: 1,
          },
        })
      await expect(
        rig.caller().invoke(rig.fork().id, child.id),
      ).rejects.toThrow(/active|pending/i)
      expect(rig.remove).not.toHaveBeenCalled()
    },
  )

  it.each(["active", "expanded"])(
    "rejects a newly %s subtree after approval before deleting any thread",
    async (change) => {
      const rig = setup("ask")
      const target = rig.fork()
      const result = rig.caller().invoke(rig.fork().id, target.id)
      await vi.waitFor(() =>
        expect(rig.store.gates.listPending()).toHaveLength(1),
      )
      if (change === "active") startTurn(rig.store, target, rig.lead)
      else rig.fork(target)
      rig.gates.resolveGate(
        rig.store.gates.listPending()[0].id,
        { outcome: "approved" },
        "human",
      )
      await expect(result).rejects.toThrow(
        change === "active" ? /active/i : /changed/i,
      )
      expect(rig.remove).not.toHaveBeenCalled()
    },
  )
})
