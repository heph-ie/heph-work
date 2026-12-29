import { mkdtempSync, rmSync } from "node:fs"
import os from "node:os"
import path from "node:path"
import type { AcpSessionHandle, OpenSessionOptions } from "@core/acp-runtime"
import { PathWriteLock, runGit } from "@core/worktree"
import { createHostContext, type HostContext } from "@heph/kernel"
import type {
  AgentProfile,
  Channel,
  PermissionPolicy,
  Thread,
} from "@heph/protocol"
import { type HephStore, openStore } from "@heph/store"
import { afterEach, describe, expect, it } from "vitest"
import {
  type ChannelAcpHost,
  ChannelBusEngine,
  ChannelBusService,
  type ChannelWorktreeHost,
} from "./channel-service.js"
import { RUNNING_TASK_NEXT } from "./collab-mcp.js"
import { DelegateLaunchLimiter } from "./delegate-limiter.js"
import { recoverStaleDelegations } from "./delegation-reactors.js"
import { PermissionEscalationError } from "./permission-ceiling.js"

const tmpDirs: string[] = []
const disposers: Array<() => Promise<void> | void> = []

function tmpDir(prefix: string): string {
  const dir = mkdtempSync(path.join(os.tmpdir(), prefix))
  tmpDirs.push(dir)
  return dir
}

async function tmpGitRepo(): Promise<string> {
  const dir = tmpDir("heph-delegation-git-")
  await runGit(dir, ["init"])
  return dir
}

async function waitUntil(cond: () => boolean, timeoutMs = 3000): Promise<void> {
  const start = Date.now()
  while (!cond()) {
    if (Date.now() - start > timeoutMs) {
      throw new Error("waitUntil: condition not met in time")
    }
    await new Promise((resolve) => setTimeout(resolve, 5))
  }
}

function wait(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

interface PromptRecord {
  agentName: string
  threadId: string
  cwd: string
  text: string
  resumed: boolean
  permissionPolicy: PermissionPolicy
}

function makeFakeAcp(store: HephStore) {
  const prompts: PromptRecord[] = []
  const started: string[] = []
  const cancelledHandleIds: string[] = []
  const gates = new Map<string, Promise<void>>()
  const gateOpeners = new Map<string, () => void>()
  const metaByHandle = new Map<
    string,
    {
      agentName: string
      threadId: string
      cwd: string
      resumed: boolean
      permissionPolicy: PermissionPolicy
    }
  >()
  const liveHandles = new Map<string, AcpSessionHandle>()
  let nextId = 0

  const acp: ChannelAcpHost & {
    prompts: PromptRecord[]
    started: string[]
    cancelledHandleIds: string[]
    hold(key: string): void
    release(key: string): void
  } = {
    prompts,
    started,
    cancelledHandleIds,
    hold(key) {
      let open!: () => void
      const gate = new Promise<void>((resolve) => {
        open = resolve
      })
      gates.set(key, gate)
      gateOpeners.set(key, open)
    },
    release(key) {
      gateOpeners.get(key)?.()
      gateOpeners.delete(key)
      gates.delete(key)
    },
    async openSession(opts: OpenSessionOptions): Promise<AcpSessionHandle> {
      nextId += 1
      const handleId = `handle_${nextId}`
      const agent = opts.agentProfileId
        ? store.agents.get(opts.agentProfileId)
        : undefined
      metaByHandle.set(handleId, {
        agentName: agent?.name ?? opts.providerId,
        threadId: opts.threadId ?? "",
        cwd: opts.cwd,
        resumed: opts.resumeSessionId !== undefined,
        permissionPolicy: opts.permissionPolicy,
      })
      const handle: AcpSessionHandle = {
        handleId,
        providerId: opts.providerId,
        acpSessionId: opts.resumeSessionId ?? `acp_${nextId}`,
        permissionPolicy: opts.permissionPolicy,
        capabilities: {
          supportsNativeFork: false,
          supportsStreamingDiff: false,
          supportsModes: false,
          supportsMcpAttach: false,
        },
        status: "connected",
        mcpSkippedCount: 0,
      }
      if (opts.threadId !== undefined) handle.threadId = opts.threadId
      if (opts.workspaceId !== undefined) handle.workspaceId = opts.workspaceId
      liveHandles.set(handleId, handle)
      return handle
    },
    async sendPrompt(handleId, opts) {
      const meta = metaByHandle.get(handleId) ?? {
        agentName: "unknown",
        threadId: "",
        cwd: "",
        resumed: false,
        permissionPolicy: "ask" as PermissionPolicy,
      }
      started.push(meta.agentName)
      const text =
        opts.blocks.find(
          (block): block is { type: "text"; text: string } =>
            block.type === "text",
        )?.text ?? ""
      prompts.push({ ...meta, text })
      const gate = gates.get(meta.agentName)
      if (gate) await gate
      return {
        stopReason: "end_turn",
        text: `${meta.agentName} reply`,
        tokenUsage: { inputTokens: 1, outputTokens: 1 },
        durationMs: 1,
      }
    },
    async cancel(handleId: string): Promise<void> {
      cancelledHandleIds.push(handleId)
      liveHandles.delete(handleId)
    },
    listHandles: () => [...liveHandles.values()],
  }
  return acp
}

function makeFakeWorktree(
  store: HephStore,
  lock: PathWriteLock = new PathWriteLock(),
) {
  const createCalls: Array<{ threadId: string; repoPath: string }> = []
  let nextId = 0
  const host: ChannelWorktreeHost & {
    createCalls: typeof createCalls
    lock: PathWriteLock
  } = {
    createCalls,
    lock,
    async createForThread(input) {
      createCalls.push({ threadId: input.threadId, repoPath: input.repoPath })
      nextId += 1
      const wtPath = path.join(
        input.repoPath,
        ".heph",
        "worktrees",
        input.threadId,
      )
      const wt = store.worktrees.create({
        workspaceId: input.workspaceId,
        repoPath: input.repoPath,
        path: wtPath,
        branch: `heph/task-${nextId}`,
      })
      store.threads.bindWorktree(input.threadId, wt.id)
      return { id: wt.id, path: wt.path }
    },
    acquireWriteLock: (targetPath, ownerId) =>
      lock.acquire(targetPath, ownerId),
  }
  return host
}

interface MemberSpec {
  name: string
  permissionPolicy?: PermissionPolicy
  lead?: boolean
}

interface Rig {
  store: HephStore
  ctx: HostContext
  workspaceId: string
  rootPath: string
  channel: Channel
  thread: Thread
  agents: Record<string, AgentProfile>
}

async function makeRig(
  opts: { repoPath?: string; members?: MemberSpec[] } = {},
): Promise<Rig> {
  const store = openStore(":memory:")
  const rootPath = opts.repoPath ?? tmpDir("heph-delegation-ws-")
  const workspace = store.workspaces.create({ name: "demo", rootPath })
  const specs: MemberSpec[] = opts.members ?? [
    {
      name: "lead",
      permissionPolicy: "full_access",
      lead: true,
    },
    { name: "worker1", permissionPolicy: "full_access" },
    { name: "worker2", permissionPolicy: "full_access" },
    { name: "reviewer", permissionPolicy: "readonly" },
  ]
  const agents: Record<string, AgentProfile> = {}
  const memberIds: string[] = []
  let leadAgentId = ""
  for (const spec of specs) {
    const agent = store.agents.create({
      workspaceId: workspace.id,
      name: spec.name,
      providerId: "mock",
      permissionPolicy: spec.permissionPolicy ?? "full_access",
    })
    agents[spec.name] = agent
    memberIds.push(agent.id)
    if (spec.lead) leadAgentId = agent.id
  }
  const channel = store.channels.create({
    workspaceId: workspace.id,
    kind: "channel",
    name: "core",
    leadAgentId,
    memberAgentIds: memberIds,
  })
  const thread = store.threads.create({
    channelId: channel.id,
    workspaceId: workspace.id,
    repoPath: rootPath,
  })
  const ctx = createHostContext({
    store,
    profile: "headless",
    homeDir: tmpDir("heph-delegation-home-"),
  }) as HostContext
  disposers.push(() => ctx.dispose())
  return {
    store,
    ctx,
    workspaceId: workspace.id,
    rootPath,
    channel,
    thread,
    agents,
  }
}

afterEach(async () => {
  for (const dispose of disposers.splice(0).reverse()) await dispose()
  for (const dir of tmpDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true })
  }
})

describe("Single-Lead routing & delegation engine", () => {
  it("routes @Name and mentionedAgentIds exclusively to the single Lead with a directive and ignores code blocks", async () => {
    const rig = await makeRig()
    const acp = makeFakeAcp(rig.store)
    const wt = makeFakeWorktree(rig.store)
    const engine = new ChannelBusEngine({
      store: rig.store,
      getWorktree: () => wt,
      getAcp: () => acp,
    })
    disposers.push(() => engine.dispose())

    const res = await engine.postHumanMessage({
      threadId: rig.thread.id,
      body: "Ask @worker1 to implement it (not `@worker2`)",
      mentionedAgentIds: [rig.agents.reviewer.id],
    })
    expect(res.dispatchedTurns).toHaveLength(1)
    expect(res.dispatchedTurns[0]?.agentProfileId).toBe(rig.agents.lead.id)
    expect(res.spawnedChildThreads).toEqual([])
    expect(acp.started).toEqual(["lead"])
    const prompt = acp.prompts[0]?.text ?? ""
    const directive =
      prompt
        .split("\n")
        .find((line) => line.startsWith("Routing directive:")) ?? ""
    expect(directive).toContain("Routing directive: the human mentioned")
    expect(directive).toContain("@reviewer")
    expect(directive).toContain("@worker1")
    expect(directive).not.toContain("@worker2")
  })

  it("supports async, wait, timeout-to-async upgrade, and clientRequestId idempotency", async () => {
    const rig = await makeRig()
    const acp = makeFakeAcp(rig.store)
    const wt = makeFakeWorktree(rig.store)
    const engine = new ChannelBusEngine({
      store: rig.store,
      getWorktree: () => wt,
      getAcp: () => acp,
    })
    disposers.push(() => engine.dispose())

    const asyncView = await engine.delegateTask({
      parentThreadId: rig.thread.id,
      parentAgentProfileId: rig.agents.lead.id,
      targetAgent: "worker1",
      task: "idempotent task",
      mode: "async",
      clientRequestId: "req-1",
    })
    expect(asyncView.next).toBe(RUNNING_TASK_NEXT)
    const duplicate = await engine.delegateTask({
      parentThreadId: rig.thread.id,
      parentAgentProfileId: rig.agents.lead.id,
      targetAgent: "worker1",
      task: "idempotent task",
      mode: "async",
      clientRequestId: "req-1",
    })
    expect(duplicate.taskId).toBe(asyncView.taskId)
    await waitUntil(
      () =>
        rig.store.delegatedTasks.get(asyncView.taskId)?.status === "completed",
    )

    // wait mode times out cleanly, upgrades completionWake to "always", keeps child running.
    acp.hold("worker2")
    const timedOut = await engine.delegateTask({
      parentThreadId: rig.thread.id,
      parentAgentProfileId: rig.agents.lead.id,
      targetAgent: "worker2",
      task: "slow task",
      mode: "wait",
      timeoutMs: 100,
    })
    expect(timedOut.waitTimedOut).toBe(true)
    expect(timedOut.completionWake).toBe("always")
    expect(timedOut.next).toBe(RUNNING_TASK_NEXT)
    expect(rig.store.delegatedTasks.get(timedOut.taskId)?.completionWake).toBe(
      "always",
    )
    acp.release("worker2")
    await waitUntil(
      () =>
        rig.store.delegatedTasks.get(timedOut.taskId)?.status === "completed",
    )
  })

  it("isolates 2 concurrent writer delegations in Git worktrees, serializes non-Git writers, and preserves readonly", async () => {
    const repoPath = await tmpGitRepo()
    const rig = await makeRig({ repoPath })
    const acp = makeFakeAcp(rig.store)
    const wt = makeFakeWorktree(rig.store)
    const engine = new ChannelBusEngine({
      store: rig.store,
      getWorktree: () => wt,
      getAcp: () => acp,
    })
    disposers.push(() => engine.dispose())

    const [t1, t2, tReadonly] = await Promise.all([
      engine.delegateTask({
        parentThreadId: rig.thread.id,
        parentAgentProfileId: rig.agents.lead.id,
        targetAgent: "worker1",
        task: "feature A",
        isolation: "worktree",
      }),
      engine.delegateTask({
        parentThreadId: rig.thread.id,
        parentAgentProfileId: rig.agents.lead.id,
        targetAgent: "worker2",
        task: "feature B",
        isolation: "worktree",
      }),
      engine.delegateTask({
        parentThreadId: rig.thread.id,
        parentAgentProfileId: rig.agents.lead.id,
        targetAgent: "reviewer",
        task: "review plan",
      }),
    ])
    expect(t1.isolation).toBe("worktree")
    expect(t2.isolation).toBe("worktree")
    expect(t1.worktreeId).not.toBe(t2.worktreeId)
    expect(t1.worktreePath).not.toBe(t2.worktreePath)
    expect(tReadonly.isolation).toBe("shared")
    expect(tReadonly.permissionPolicy).toBe("readonly")
    await waitUntil(
      () =>
        rig.store.delegatedTasks.get(t1.taskId)?.status === "completed" &&
        rig.store.delegatedTasks.get(t2.taskId)?.status === "completed" &&
        rig.store.delegatedTasks.get(tReadonly.taskId)?.status === "completed",
    )
    expect(wt.createCalls).toHaveLength(2)

    const review = await engine.delegateTask({
      parentThreadId: rig.thread.id,
      parentAgentProfileId: rig.agents.lead.id,
      targetAgent: "reviewer",
      task: "Inspect an isolated snapshot",
      isolation: "worktree",
      mode: "wait",
    })
    expect(review).toMatchObject({
      isolation: "worktree",
      permissionPolicy: "readonly",
    })
    // Non-Git directory uses shared isolation and serializes via PathWriteLock.
    const nonGitRig = await makeRig()
    const nonGitAcp = makeFakeAcp(nonGitRig.store)
    const nonGitWt = makeFakeWorktree(nonGitRig.store)
    const nonGitEngine = new ChannelBusEngine({
      store: nonGitRig.store,
      getWorktree: () => nonGitWt,
      getAcp: () => nonGitAcp,
    })
    disposers.push(() => nonGitEngine.dispose())
    nonGitAcp.hold("worker1")
    const ng1 = await nonGitEngine.delegateTask({
      parentThreadId: nonGitRig.thread.id,
      parentAgentProfileId: nonGitRig.agents.lead.id,
      targetAgent: "worker1",
      task: "write 1",
    })
    const ng2 = await nonGitEngine.delegateTask({
      parentThreadId: nonGitRig.thread.id,
      parentAgentProfileId: nonGitRig.agents.lead.id,
      targetAgent: "worker2",
      task: "write 2",
    })
    expect(ng1.isolation).toBe("shared")
    expect(ng2.isolation).toBe("shared")
    await waitUntil(() => nonGitAcp.started.includes("worker1"))
    await wait(25)
    expect(nonGitAcp.started).toEqual(["worker1"])
    nonGitAcp.release("worker1")
    await waitUntil(
      () =>
        nonGitRig.store.delegatedTasks.get(ng1.taskId)?.status ===
          "completed" &&
        nonGitRig.store.delegatedTasks.get(ng2.taskId)?.status === "completed",
    )
    expect(nonGitAcp.started.slice(0, 2)).toEqual(["worker1", "worker2"])
  })

  it("refuses permission escalation when an ask parent requests a full_access child", async () => {
    const rig = await makeRig({
      members: [
        { name: "lead", permissionPolicy: "ask", lead: true },
        { name: "worker1", permissionPolicy: "full_access" },
      ],
    })
    const engine = new ChannelBusEngine({
      store: rig.store,
      getWorktree: () => makeFakeWorktree(rig.store),
      getAcp: () => makeFakeAcp(rig.store),
    })
    disposers.push(() => engine.dispose())

    await expect(
      engine.delegateTask({
        parentThreadId: rig.thread.id,
        parentAgentProfileId: rig.agents.lead.id,
        targetAgent: "worker1",
        task: "escalate",
        permissionPolicy: "full_access",
      }),
    ).rejects.toThrow(PermissionEscalationError)
  })

  it("coalesces multiple child completion wakes arriving while the parent is busy into 1 Lead wake turn", async () => {
    const repoPath = await tmpGitRepo()
    const rig = await makeRig({ repoPath })
    const acp = makeFakeAcp(rig.store)
    const wt = makeFakeWorktree(rig.store)
    const engine = new ChannelBusEngine({
      store: rig.store,
      getWorktree: () => wt,
      getAcp: () => acp,
    })
    disposers.push(() => engine.dispose())

    acp.hold("lead")
    const leadTurn = engine.postHumanMessage({
      threadId: rig.thread.id,
      body: "coordinate",
    })
    await waitUntil(() => acp.started.includes("lead"))

    const t1 = await engine.delegateTask({
      parentThreadId: rig.thread.id,
      parentAgentProfileId: rig.agents.lead.id,
      targetAgent: "worker1",
      task: "part 1",
      isolation: "worktree",
    })
    const t2 = await engine.delegateTask({
      parentThreadId: rig.thread.id,
      parentAgentProfileId: rig.agents.lead.id,
      targetAgent: "worker2",
      task: "part 2",
      isolation: "worktree",
    })
    await waitUntil(
      () =>
        rig.store.delegatedTasks.get(t1.taskId)?.status === "completed" &&
        rig.store.delegatedTasks.get(t2.taskId)?.status === "completed",
    )

    acp.release("lead")
    await leadTurn
    await waitUntil(
      () => acp.prompts.filter((p) => p.agentName === "lead").length === 2,
    )
    await wait(30)
    const leadPrompts = acp.prompts.filter((p) => p.agentName === "lead")
    expect(leadPrompts).toHaveLength(2)
    expect(
      rig.store.messages
        .listByThread(rig.thread.id)
        .filter((m) => m.notice?.kind === "delegation_settled"),
    ).toHaveLength(2)
    expect(leadPrompts[1]?.text).toContain("Delegated tasks settled (2):")
    expect(leadPrompts[1]?.text).toContain(t1.taskId)
    expect(leadPrompts[1]?.text).toContain(t2.taskId)
  })

  it("routes ask_parent to Lead wake, restores running on answer, and cancels queued wake on human resolve", async () => {
    const repoPath = await tmpGitRepo()
    const rig = await makeRig({ repoPath })
    const acp = makeFakeAcp(rig.store)
    const wt = makeFakeWorktree(rig.store)
    const service = new ChannelBusService(rig.ctx, {
      getWorktree: () => wt,
      getAcp: () => acp,
    })
    const engine = service.engine

    acp.hold("lead")
    const leadTurn = engine.postHumanMessage({
      threadId: rig.thread.id,
      body: "busy lead",
    })
    await waitUntil(() => acp.started.includes("lead"))

    acp.hold("worker1")
    const task = await engine.delegateTask({
      parentThreadId: rig.thread.id,
      parentAgentProfileId: rig.agents.lead.id,
      targetAgent: "worker1",
      task: "ask question",
      isolation: "worktree",
    })
    await waitUntil(() => acp.started.includes("worker1"))

    const askPromise = engine.askParentQuestion({
      childThreadId: task.childThreadId,
      question: "Use Redis or SQLite?",
    })
    await waitUntil(
      () =>
        rig.store.delegatedTasks.get(task.taskId)?.status ===
        "waiting_question",
    )
    const [q1] = rig.store.delegatedQuestions.listPendingByChild(
      task.childThreadId,
    )
    expect(q1).toBeDefined()

    // Human answers via delegatedQuestion.resolve — cancels queued parent wake and restores running.
    const resolved = (await rig.ctx.rpc.dispatch("delegatedQuestion.resolve", {
      questionId: q1.id,
      answer: "SQLite",
    })) as { answeredBy: string; answer: string }
    expect(resolved.answeredBy).toBe("human")
    expect(resolved.answer).toBe("SQLite")
    expect(await askPromise).toMatchObject({
      status: "answered",
      questionId: q1.id,
      answer: "SQLite",
      answeredBy: "human",
    })
    expect(rig.store.delegatedTasks.get(task.taskId)?.status).toBe("running")

    acp.release("lead")
    acp.release("worker1")
    await leadTurn
    await waitUntil(
      () => rig.store.delegatedTasks.get(task.taskId)?.status === "completed",
    )
    // No stale question wake prompt reached the Lead after the human resolved it.
    const leadPrompts = acp.prompts.filter((p) => p.agentName === "lead")
    expect(leadPrompts.some((p) => p.text.includes(q1.id))).toBe(false)
  })

  it("cascades parent stopThread to cancel active children and flips completionWake to none", async () => {
    const rig = await makeRig()
    const acp = makeFakeAcp(rig.store)
    const wt = makeFakeWorktree(rig.store)
    const engine = new ChannelBusEngine({
      store: rig.store,
      getWorktree: () => wt,
      getAcp: () => acp,
    })
    disposers.push(() => engine.dispose())

    acp.hold("worker1")
    const task = await engine.delegateTask({
      parentThreadId: rig.thread.id,
      parentAgentProfileId: rig.agents.lead.id,
      targetAgent: "worker1",
      task: "long child",
    })
    await waitUntil(() => acp.started.includes("worker1"))

    await engine.stopThread(rig.thread.id)
    const stopped = rig.store.delegatedTasks.get(task.taskId)
    expect(stopped?.status).toBe("cancelled")
    expect(stopped?.completionWake).toBe("none")
    expect(acp.cancelledHandleIds.length).toBeGreaterThanOrEqual(1)

    acp.release("worker1")
    await wait(30)
    expect(acp.started.includes("lead")).toBe(false)
  })

  it("recovers orphaned active delegations on boot and appends one concise notice per parent", async () => {
    const rig = await makeRig()
    for (let i = 1; i <= 12; i += 1) {
      const child = rig.store.threads.create({
        channelId: rig.channel.id,
        workspaceId: rig.workspaceId,
        parentThreadId: rig.thread.id,
        relationshipToParent: "subagent",
        title: `child-${i}`,
      })
      const task = rig.store.delegatedTasks.create({
        workspaceId: rig.workspaceId,
        parentThreadId: rig.thread.id,
        childThreadId: child.id,
        targetAgentProfileId: rig.agents.worker1.id,
        title: `Task ${i}`,
        prompt: `Do ${i}`,
        isolation: "shared",
        mode: "async",
        status: "running",
        completionWake: "always",
        permissionPolicy: "full_access",
      })
      if (i === 1) {
        rig.store.delegatedQuestions.raise({
          workspaceId: rig.workspaceId,
          taskId: task.id,
          parentThreadId: rig.thread.id,
          childThreadId: child.id,
          question: "orphaned?",
        })
      }
    }

    const recovery = recoverStaleDelegations(rig.store)
    expect(recovery.cancelledTaskIds).toHaveLength(12)
    expect(recovery.cancelledQuestionIds).toHaveLength(1)
    expect(recovery.notifiedParentThreadIds).toEqual([rig.thread.id])
    expect(rig.store.delegatedTasks.listActive()).toEqual([])
    const notices = rig.store.messages
      .listByThread(rig.thread.id)
      .filter((m) => m.authorType === "system")
    expect(notices).toHaveLength(1)
    expect(notices[0]?.body).toContain("- and 2 more")
  })

  it.each(["resume", "replacement", "failure"])(
    "switch-back recovers the correct history on %s",
    async (mode) => {
      const rig = await makeRig()
      const acp = makeFakeAcp(rig.store)
      const wt = makeFakeWorktree(rig.store)
      const engine = new ChannelBusEngine({
        store: rig.store,
        getWorktree: () => wt,
        getAcp: () => acp,
      })
      disposers.push(() => engine.dispose())

      // Lead sees msg 1 and replies msg 2.
      await engine.postHumanMessage({
        threadId: rig.thread.id,
        body: "turn-one-lead",
      })
      // Switch to worker1 (sees delta 1..2 + msg 3, replies msg 4).
      const sw1 = engine.switchThreadAgent(rig.thread.id, rig.agents.worker1.id)
      expect(sw1.handoff?.strategy).toBe("full_summary")
      await engine.postHumanMessage({
        threadId: rig.thread.id,
        body: "turn-two-worker1",
      })
      // Switch back to lead (lastSeenSequence is 2 -> delta covers 3..4 only).
      const sw2 = engine.switchThreadAgent(rig.thread.id, rig.agents.lead.id)
      expect(sw2.handoff?.strategy).toBe("provider_switch_delta")
      expect(sw2.handoff?.coveredFromSeq).toBe(3)
      expect(sw2.handoff?.coveredToSeq).toBe(4)
      expect(sw2.handoff?.baseAcpSessionId).toBe("acp_1")
      const open = acp.openSession
      acp.openSession = async (opts) => {
        if (mode === "failure" && opts.resumeSessionId)
          throw new Error("resume failed")
        return open(
          mode === "replacement"
            ? { ...opts, resumeSessionId: undefined }
            : opts,
        )
      }

      await engine.postHumanMessage({
        threadId: rig.thread.id,
        body: "turn-three-lead",
      })
      const finalPrompt = acp.prompts.at(-1)?.text ?? ""
      expect(finalPrompt.includes("turn-one-lead")).toBe(mode !== "resume")
      expect(finalPrompt.split("turn-two-worker1")).toHaveLength(2)
      expect(finalPrompt).toContain("turn-three-lead")
      expect(
        rig.store.contextHandoffs
          .listByThreadAgent(rig.thread.id, rig.agents.lead.id)
          .every(
            (h) => h.deliveryStatus === "delivered" && !!h.deliveredTurnId,
          ),
      ).toBe(true)
    },
  )

  it("records fork_delta handoff and appends merge-back summary on target thread", async () => {
    const rig = await makeRig()
    const acp = makeFakeAcp(rig.store)
    const wt = makeFakeWorktree(rig.store)
    const engine = new ChannelBusEngine({
      store: rig.store,
      getWorktree: () => wt,
      getAcp: () => acp,
    })
    disposers.push(() => engine.dispose())

    await engine.postHumanMessage({
      threadId: rig.thread.id,
      body: "root prompt",
    })
    const rootTurn = rig.store.turns.listByThread(rig.thread.id)[0]
    const fork = rig.store.threads.createFork({
      threadId: rig.thread.id,
      forkFromTurnId: rootTurn.id,
      title: "alt path",
    })
    rig.store.messages.append({
      threadId: fork.id,
      authorType: "human",
      authorLabel: "human",
      body: "fork exploration note",
    })

    const merged = await engine.mergeBackFork(fork.id)
    expect(merged.targetThreadId).toBe(rig.thread.id)
    expect(merged.handoff.strategy).toBe("fork_delta")
    expect(merged.handoff.deliveryStatus).toBe("pending")
    expect(merged.summaryText).toContain("fork exploration note")
    const targetMsgs = rig.store.messages.listByThread(rig.thread.id)
    expect(
      targetMsgs.some(
        (m) =>
          m.authorType === "system" &&
          m.body.includes("Merged fork") &&
          m.notice?.kind === "fork_merged" &&
          m.notice.handoffId === merged.handoff.id &&
          m.notice.summary?.includes("fork exploration note"),
      ),
    ).toBe(true)
    await engine.postHumanMessage({ threadId: rig.thread.id, body: "continue" })
    expect(
      acp.prompts.at(-1)?.text.split("fork exploration note"),
    ).toHaveLength(2)
  })

  it("enforces per-parent cap and adaptive 429 backoff in DelegateLaunchLimiter without blocking foreground turns", async () => {
    let clock = 1_000
    const limiter = new DelegateLaunchLimiter({
      maxConcurrentPerParent: 2,
      initialBackoffMs: 2_000,
      maxBackoffMs: 30_000,
      now: () => clock,
    })
    const r1 = await limiter.acquire("p1", "anthropic")
    const r2 = await limiter.acquire("p1", "anthropic")
    let thirdAcquired = false
    const third = limiter.acquire("p1", "anthropic").then((release) => {
      thirdAcquired = true
      return release
    })
    await wait(15)
    expect(thirdAcquired).toBe(false)
    r1()
    const r3 = await third
    expect(thirdAcquired).toBe(true)
    r2()
    r3()

    expect(limiter.recordError("anthropic", new Error("HTTP 429"))).toBe(true)
    expect(limiter.getBackoffRemainingMs("anthropic")).toBe(2_000)
    expect(limiter.recordError("anthropic", { code: "overloaded" })).toBe(true)
    expect(limiter.getBackoffRemainingMs("anthropic")).toBe(4_000)
    clock += 4_000
    limiter.recordSuccess("anthropic")
    expect(limiter.getBackoffRemainingMs("anthropic")).toBe(0)

    // dispose() wakes/rejects pending callers cleanly.
    const hold1 = await limiter.acquire("p2", "openai")
    const hold2 = await limiter.acquire("p2", "openai")
    const blocked = limiter.acquire("p2", "openai")
    limiter.dispose()
    await expect(blocked).rejects.toThrow(/disposed/i)
    hold1()
    hold2()
  })

  it("B1: cancels in-flight delegateTask when stopThread runs during worktree creation and never wakes parent", async () => {
    const repoPath = await tmpGitRepo()
    const rig = await makeRig({ repoPath })
    const acp = makeFakeAcp(rig.store)
    const wt = makeFakeWorktree(rig.store)
    let enteredCreate!: () => void
    const enteredCreatePromise = new Promise<void>((resolve) => {
      enteredCreate = resolve
    })
    let releaseCreate!: () => void
    const createGate = new Promise<void>((resolve) => {
      releaseCreate = resolve
    })
    const rawCreate = wt.createForThread.bind(wt)
    wt.createForThread = async (input) => {
      enteredCreate()
      await createGate
      return rawCreate(input)
    }
    const engine = new ChannelBusEngine({
      store: rig.store,
      getWorktree: () => wt,
      getAcp: () => acp,
    })
    disposers.push(() => engine.dispose())

    const delegatePromise = engine.delegateTask({
      parentThreadId: rig.thread.id,
      parentAgentProfileId: rig.agents.lead.id,
      targetAgent: "worker1",
      task: "in-flight child",
      isolation: "worktree",
    })
    await enteredCreatePromise
    await engine.stopThread(rig.thread.id)
    releaseCreate()

    const view = await delegatePromise
    expect(view.status).toBe("cancelled")
    expect(view.completionWake).toBe("none")
    expect(rig.store.delegatedTasks.listActive(rig.workspaceId)).toEqual([])
    await wait(30)
    expect(acp.started).not.toContain("worker1")
    expect(acp.started).not.toContain("lead")
  })

  it("B2: askParentQuestion on a cancelled task returns cancelled without raising a question or waking parent", async () => {
    const rig = await makeRig()
    const acp = makeFakeAcp(rig.store)
    const wt = makeFakeWorktree(rig.store)
    const engine = new ChannelBusEngine({
      store: rig.store,
      getWorktree: () => wt,
      getAcp: () => acp,
    })
    disposers.push(() => engine.dispose())

    acp.hold("worker1")
    const task = await engine.delegateTask({
      parentThreadId: rig.thread.id,
      parentAgentProfileId: rig.agents.lead.id,
      targetAgent: "worker1",
      task: "ask after cancel",
    })
    await waitUntil(() => acp.started.includes("worker1"))

    await engine.cancelDelegatedTask({ taskId: task.taskId })
    const res = await engine.askParentQuestion({
      childThreadId: task.childThreadId,
      question: "Too late?",
    })
    expect(res).toEqual({ status: "cancelled", questionId: "" })
    expect(
      rig.store.delegatedQuestions.listPendingByChild(task.childThreadId),
    ).toEqual([])
    expect(
      rig.store.delegatedQuestions.listPendingByParent(rig.thread.id),
    ).toEqual([])
    acp.release("worker1")
    await wait(30)
    expect(acp.started).not.toContain("lead")
  })

  it("B4: requireApproval turn cannot delegate a full_access child and clamps inherited child to ask", async () => {
    const rig = await makeRig()
    const acp = makeFakeAcp(rig.store)
    const wt = makeFakeWorktree(rig.store)
    const engine = new ChannelBusEngine({
      store: rig.store,
      getWorktree: () => wt,
      getAcp: () => acp,
    })
    disposers.push(() => engine.dispose())

    acp.hold("lead")
    const turnPromise = engine.postHumanMessage({
      threadId: rig.thread.id,
      body: "require approval turn",
      requireApproval: true,
    })
    await waitUntil(() => acp.started.includes("lead"))
    const runningTurn = rig.store.turns
      .listByThread(rig.thread.id)
      .find((t) => t.status === "running")
    expect(runningTurn).toBeDefined()
    const parentTurnId = runningTurn?.id ?? ""

    await expect(
      engine.delegateTask({
        parentThreadId: rig.thread.id,
        parentTurnId,
        parentAgentProfileId: rig.agents.lead.id,
        targetAgent: "worker1",
        task: "escalate",
        permissionPolicy: "full_access",
      }),
    ).rejects.toThrow(PermissionEscalationError)

    const clamped = await engine.delegateTask({
      parentThreadId: rig.thread.id,
      parentTurnId,
      parentAgentProfileId: rig.agents.lead.id,
      targetAgent: "worker1",
      task: "inherit approval ceiling",
    })
    expect(clamped.permissionPolicy).toBe("ask")

    await expect(
      engine.delegateTask({
        parentThreadId: rig.thread.id,
        parentTurnId: "turn_missing",
        parentAgentProfileId: rig.agents.lead.id,
        targetAgent: "worker1",
        task: "stale turn",
      }),
    ).rejects.toThrow(/active parent turn/i)

    acp.release("lead")
    await turnPromise
    await waitUntil(
      () =>
        rig.store.delegatedTasks.get(clamped.taskId)?.status === "completed",
    )
  })

  it("H1: coalesces concurrent child completions into 1 wake turn and drops wake when stopThread lands during drain", async () => {
    const repoPath = await tmpGitRepo()
    const rig = await makeRig({ repoPath })
    const acp = makeFakeAcp(rig.store)
    const wt = makeFakeWorktree(rig.store)
    const engine = new ChannelBusEngine({
      store: rig.store,
      getWorktree: () => wt,
      getAcp: () => acp,
    })
    disposers.push(() => engine.dispose())

    acp.hold("lead")
    const leadTurn = engine.postHumanMessage({
      threadId: rig.thread.id,
      body: "coordinate with stop",
    })
    await waitUntil(() => acp.started.includes("lead"))

    const t1 = await engine.delegateTask({
      parentThreadId: rig.thread.id,
      parentAgentProfileId: rig.agents.lead.id,
      targetAgent: "worker1",
      task: "part 1",
      isolation: "worktree",
    })
    const t2 = await engine.delegateTask({
      parentThreadId: rig.thread.id,
      parentAgentProfileId: rig.agents.lead.id,
      targetAgent: "worker2",
      task: "part 2",
      isolation: "worktree",
    })
    await waitUntil(
      () =>
        rig.store.delegatedTasks.get(t1.taskId)?.status === "completed" &&
        rig.store.delegatedTasks.get(t2.taskId)?.status === "completed",
    )

    const rawAppend = rig.store.messages.append.bind(rig.store.messages)
    let stopPromise: Promise<unknown> | undefined
    const settledIds: string[] = []
    rig.store.messages.append = (input) => {
      const msg = rawAppend(input)
      if (input.notice?.kind === "delegation_settled")
        settledIds.push(input.notice.taskId)
      if (stopPromise === undefined && settledIds.length === 2) {
        stopPromise = engine.stopThread(rig.thread.id)
      }
      return msg
    }

    try {
      acp.release("lead")
      await leadTurn
      await waitUntil(() => stopPromise !== undefined)
      await stopPromise
      await wait(30)
    } finally {
      rig.store.messages.append = rawAppend
    }

    expect(settledIds).toEqual(expect.arrayContaining([t1.taskId, t2.taskId]))
    expect(acp.prompts.filter((p) => p.agentName === "lead")).toHaveLength(1)
  })

  it("H2: stopThread during openSession skips sendPrompt and stopThread during sendPrompt skips late reply append", async () => {
    const rig = await makeRig()
    const acp = makeFakeAcp(rig.store)
    const wt = makeFakeWorktree(rig.store)
    const engine = new ChannelBusEngine({
      store: rig.store,
      getWorktree: () => wt,
      getAcp: () => acp,
    })
    disposers.push(() => engine.dispose())

    const rawOpen = acp.openSession.bind(acp)
    let stopDuringOpen = true
    acp.openSession = async (opts) => {
      if (stopDuringOpen) {
        stopDuringOpen = false
        await engine.stopThread(rig.thread.id)
      }
      return rawOpen(opts)
    }

    await engine.postHumanMessage({
      threadId: rig.thread.id,
      body: "stopped during open",
    })
    expect(acp.started).toEqual([])
    expect(
      rig.store.memberSessions.getByThreadAgent(
        rig.thread.id,
        rig.agents.lead.id,
      )?.status,
    ).toBe("idle")
    expect(rig.store.turns.listByThread(rig.thread.id)[0]?.status).toBe(
      "cancelled",
    )
    expect(
      rig.store.messages
        .listByThread(rig.thread.id)
        .filter((m) => m.authorType === "agent"),
    ).toEqual([])

    acp.hold("lead")
    const secondTurn = engine.postHumanMessage({
      threadId: rig.thread.id,
      body: "stopped during prompt",
    })
    await waitUntil(() => acp.started.includes("lead"))
    await engine.stopThread(rig.thread.id)
    acp.release("lead")
    await secondTurn

    expect(
      rig.store.messages
        .listByThread(rig.thread.id)
        .filter((m) => m.authorType === "agent"),
    ).toEqual([])
    expect(rig.store.turns.listByThread(rig.thread.id).at(-1)?.status).toBe(
      "cancelled",
    )
    expect(
      rig.store.memberSessions.getByThreadAgent(
        rig.thread.id,
        rig.agents.lead.id,
      )?.status,
    ).toBe("idle")
  })

  it("H4: concurrent sendToDelegatedTask assigns distinct handoffVersions and rejects cancelled tasks", async () => {
    const rig = await makeRig()
    const acp = makeFakeAcp(rig.store)
    const wt = makeFakeWorktree(rig.store)
    const engine = new ChannelBusEngine({
      store: rig.store,
      getWorktree: () => wt,
      getAcp: () => acp,
    })
    disposers.push(() => engine.dispose())

    acp.hold("worker1")
    const task = await engine.delegateTask({
      parentThreadId: rig.thread.id,
      parentAgentProfileId: rig.agents.lead.id,
      targetAgent: "worker1",
      task: "initial work",
    })
    await waitUntil(() => acp.started.includes("worker1"))

    const [s1, s2] = await Promise.all([
      engine.sendToDelegatedTask({
        parentThreadId: rig.thread.id,
        childThreadId: task.childThreadId,
        message: "follow up one",
        mode: "queue",
      }),
      engine.sendToDelegatedTask({
        parentThreadId: rig.thread.id,
        childThreadId: task.childThreadId,
        message: "follow up two",
        mode: "queue",
      }),
    ])
    expect([s1.handoffVersion, s2.handoffVersion].sort()).toEqual([2, 3])
    expect(rig.store.delegatedTasks.get(task.taskId)?.handoffVersion).toBe(3)
    const childBodies = rig.store.messages
      .listByThread(task.childThreadId)
      .map((m) => m.body)
    expect(childBodies.some((b) => b.includes("[handoff v1 -> v2]"))).toBe(true)
    expect(childBodies.some((b) => b.includes("[handoff v2 -> v3]"))).toBe(true)

    await engine.cancelDelegatedTask({ taskId: task.taskId })
    await expect(
      engine.sendToDelegatedTask({
        parentThreadId: rig.thread.id,
        childThreadId: task.childThreadId,
        message: "after cancel",
      }),
    ).rejects.toThrow(/cancelled/i)
    acp.release("worker1")
  })

  it("H5: two concurrent shared writer delegations in a Git repo use distinct worktrees", async () => {
    const repoPath = await tmpGitRepo()
    const rig = await makeRig({ repoPath })
    const acp = makeFakeAcp(rig.store)
    const wt = makeFakeWorktree(rig.store)
    const engine = new ChannelBusEngine({
      store: rig.store,
      getWorktree: () => wt,
      getAcp: () => acp,
    })
    disposers.push(() => engine.dispose())

    acp.hold("worker1")
    acp.hold("worker2")
    const [d1, d2] = await Promise.all([
      engine.delegateTask({
        parentThreadId: rig.thread.id,
        parentAgentProfileId: rig.agents.lead.id,
        targetAgent: "worker1",
        task: "shared writer A",
        isolation: "shared",
      }),
      engine.delegateTask({
        parentThreadId: rig.thread.id,
        parentAgentProfileId: rig.agents.lead.id,
        targetAgent: "worker2",
        task: "shared writer B",
        isolation: "shared",
      }),
    ])
    expect(d1.isolation).toBe("worktree")
    expect(d2.isolation).toBe("worktree")
    expect(d1.worktreePath).not.toBe(d2.worktreePath)
    expect(wt.createCalls).toHaveLength(2)
    acp.release("worker1")
    acp.release("worker2")
    await waitUntil(
      () =>
        rig.store.delegatedTasks.get(d1.taskId)?.status === "completed" &&
        rig.store.delegatedTasks.get(d2.taskId)?.status === "completed",
    )
  })

  it("H10: mergeBackFork rejects cross-workspace, cross-channel, and non-fork merges", async () => {
    const rig = await makeRig()
    const acp = makeFakeAcp(rig.store)
    const wt = makeFakeWorktree(rig.store)
    const engine = new ChannelBusEngine({
      store: rig.store,
      getWorktree: () => wt,
      getAcp: () => acp,
    })
    disposers.push(() => engine.dispose())

    await engine.postHumanMessage({
      threadId: rig.thread.id,
      body: "root turn",
    })
    const rootTurn = rig.store.turns.listByThread(rig.thread.id)[0]
    const fork = rig.store.threads.createFork({
      threadId: rig.thread.id,
      forkFromTurnId: rootTurn.id,
      title: "forked path",
    })

    const otherWs = rig.store.workspaces.create({
      name: "other",
      rootPath: tmpDir("heph-merge-other-ws-"),
    })
    const otherAgent = rig.store.agents.create({
      workspaceId: otherWs.id,
      name: "other-lead",
      providerId: "mock",
      permissionPolicy: "full_access",
    })
    const otherWsChannel = rig.store.channels.create({
      workspaceId: otherWs.id,
      kind: "channel",
      name: "other-chan",
      leadAgentId: otherAgent.id,
      memberAgentIds: [otherAgent.id],
    })
    const otherWsThread = rig.store.threads.create({
      channelId: otherWsChannel.id,
      workspaceId: otherWs.id,
    })

    const sameWsOtherChannel = rig.store.channels.create({
      workspaceId: rig.workspaceId,
      kind: "channel",
      name: "other-same-ws",
      leadAgentId: rig.agents.lead.id,
      memberAgentIds: [rig.agents.lead.id],
    })
    const sameWsOtherThread = rig.store.threads.create({
      channelId: sameWsOtherChannel.id,
      workspaceId: rig.workspaceId,
    })

    await expect(
      engine.mergeBackFork(fork.id, otherWsThread.id),
    ).rejects.toThrow(/different workspace/i)
    await expect(
      engine.mergeBackFork(fork.id, sameWsOtherThread.id),
    ).rejects.toThrow(/different channel/i)
    await expect(
      engine.mergeBackFork(rig.thread.id, otherWsThread.id),
    ).rejects.toThrow(/not a fork/i)
  })
})

async function admissionRig(rig: Rig, limiter?: DelegateLaunchLimiter) {
  const acp = makeFakeAcp(rig.store)
  const wt = makeFakeWorktree(rig.store)
  const engine = new ChannelBusEngine({
    store: rig.store,
    getAcp: () => acp,
    getWorktree: () => wt,
    limiter,
  })
  disposers.push(() => engine.dispose())
  return { ...rig, acp, wt, engine }
}

it("reserves a readonly human dispatch before admitting a simultaneous post", async () => {
  const { engine, acp, thread, store } = await admissionRig(
    await makeRig({
      members: [{ name: "lead", permissionPolicy: "readonly", lead: true }],
    }),
  )
  acp.hold("lead")
  const first = engine.postHumanMessage({ threadId: thread.id, body: "first" })
  const second = engine.postHumanMessage({
    threadId: thread.id,
    body: "second",
    deliveryMode: "queue",
  })
  await waitUntil(() => acp.started.length > 0)
  expect(store.turns.listByThread(thread.id)).toHaveLength(1)
  acp.release("lead")
  const [a, b] = await Promise.all([first, second])
  expect(a.dispatchedTurns).toHaveLength(1)
  expect(b.queued).toBe(true)
  expect(b.dispatchedTurns).toHaveLength(0)
  expect(acp.started).toHaveLength(2)
  expect(engine.isThreadBusy(thread.id)).toBe(false)
})

it("provisions one child and worktree for simultaneous identical requests", async () => {
  const { engine, acp, wt, thread, agents, store } = await admissionRig(
    await makeRig({ repoPath: await tmpGitRepo() }),
  )
  const request = {
    parentThreadId: thread.id,
    parentAgentProfileId: agents.lead.id,
    targetAgent: "worker1",
    task: "once",
    clientRequestId: "same",
    mode: "wait" as const,
  }
  const [a, b] = await Promise.all([
    engine.delegateTask(request),
    engine.delegateTask(request),
  ])
  expect(a.taskId).toBe(b.taskId)
  expect(a.childThreadId).toBe(b.childThreadId)
  expect(
    store.threads
      .listByChannel(thread.channelId)
      .filter((t) => t.parentThreadId === thread.id),
  ).toHaveLength(1)
  expect(wt.createCalls).toHaveLength(1)
  expect(store.worktrees.list()).toHaveLength(1)
  expect(acp.started).toEqual(["worker1"])
})

it("rejects privileged steering and limits queued and immediate follow-ups to the active parent", async () => {
  const { engine, acp, thread, agents, store } = await admissionRig(
    await makeRig({ repoPath: await tmpGitRepo() }),
  )
  acp.hold("worker1")
  const task = await engine.delegateTask({
    parentThreadId: thread.id,
    parentAgentProfileId: agents.lead.id,
    targetAgent: "worker1",
    task: "privileged",
  })
  await waitUntil(() => acp.started.includes("worker1"))
  acp.hold("lead")
  const parent = engine.postHumanMessage({
    threadId: thread.id,
    body: "restricted",
    requireApproval: true,
  })
  await waitUntil(() => acp.started.includes("lead"))
  const send = {
    parentThreadId: thread.id,
    parentTurnId: store.turns.listByThread(thread.id)[0].id,
    childThreadId: task.childThreadId,
    message: "restricted follow-up",
  }
  await expect(engine.sendToDelegatedTask(send)).rejects.toThrow(
    PermissionEscalationError,
  )
  expect(store.messages.listByThread(task.childThreadId)).toHaveLength(1)
  expect(
    (await engine.sendToDelegatedTask({ ...send, mode: "queue" })).status,
  ).toBe("queued")
  acp.release("worker1")
  const done = () =>
    store.delegatedTasks.get(task.taskId)?.status === "completed"
  await waitUntil(done)
  expect((await engine.sendToDelegatedTask(send)).status).toBe("dispatched")
  await waitUntil(done)
  expect(
    acp.prompts
      .filter((p) => p.agentName === "worker1")
      .map((p) => [p.permissionPolicy, p.resumed]),
  ).toEqual([
    ["full_access", false],
    ["ask", false],
    ["ask", false],
  ])
  acp.release("lead")
  await parent
  await expect(engine.sendToDelegatedTask(send)).rejects.toThrow(
    /active parent turn/,
  )
})

it("protects a capacity-queued worktree and rejects a changed binding before launch", async () => {
  const limiter = new DelegateLaunchLimiter({ maxConcurrentPerParent: 1 })
  const { engine, acp, thread, agents, store, rootPath, workspaceId } =
    await admissionRig(await makeRig({ repoPath: await tmpGitRepo() }), limiter)
  const release = await limiter.acquire(
    thread.id,
    "mock",
    new AbortController().signal,
  )
  const task = await engine.delegateTask({
    parentThreadId: thread.id,
    parentAgentProfileId: agents.lead.id,
    targetAgent: "worker1",
    task: "queued",
  })
  expect(store.delegatedTasks.get(task.taskId)?.status).toBe("queued")
  expect(() => store.worktrees.remove(task.worktreeId ?? "")).toThrow()
  const replacement = store.worktrees.create({
    workspaceId,
    repoPath: rootPath,
    path: path.join(rootPath, "other"),
    branch: "other",
  })
  store.threads.bindWorktree(task.childThreadId, replacement.id)
  release()
  await waitUntil(
    () => store.delegatedTasks.get(task.taskId)?.status === "failed",
  )
  expect(store.delegatedTasks.get(task.taskId)?.errorMessage).toMatch(/binding/)
  expect(acp.started).not.toContain("worker1")
})

it.each(["completed", "failed"])(
  "settles a %s channel turn even with a pending permission",
  async (status) => {
    const { engine, acp, store, thread, workspaceId, agents } =
      await admissionRig(await makeRig())
    const send = acp.sendPrompt.bind(acp)
    acp.sendPrompt = async (handle, opts) => {
      store.gates.raise({
        workspaceId,
        threadId: thread.id,
        turnId: opts.turnId,
        kind: "permission",
        title: "still pending",
        payload: {},
      })
      expect(store.turns.listByThread(thread.id)[0].status).toBe("waiting_gate")
      if (status === "failed") throw new Error("provider failed")
      return send(handle, opts)
    }
    const post = engine.postHumanMessage({
      threadId: thread.id,
      body: "request",
    })
    if (status === "failed")
      await expect(post).rejects.toThrow("provider failed")
    else await post
    expect(store.turns.listByThread(thread.id)[0].status).toBe(status)
    expect(store.gates.listPending()).toHaveLength(0)
    expect(
      store.memberSessions.getByThreadAgent(thread.id, agents.lead.id)?.status,
    ).toBe(status === "failed" ? "error" : "idle")
  },
)

describe("Agent library and managed delegation", () => {
  it("upgrades a DM on adding a global teammate and dispatches with profile then runtime defaults", async () => {
    const { store, engine, acp, workspaceId, agents } = await admissionRig(
      await makeRig(),
    )
    const global = store.agents.create({
      name: "Global",
      providerId: "mock",
      defaultModel: "profile",
      defaultConfigOptions: { effort: "low" },
    })
    const channel = store.channels.create({
      workspaceId,
      name: "dm",
      kind: "dm",
      memberAgentIds: [global.id],
      leadAgentId: global.id,
    })
    const thread = store.threads.create({ workspaceId, channelId: channel.id })
    const calls: OpenSessionOptions[] = []
    const original = acp.openSession
    acp.openSession = async (opts) => {
      calls.push(opts)
      return original(opts)
    }
    await engine.postHumanMessage({ threadId: thread.id, body: "first" })
    expect(calls.at(-1)).toMatchObject({
      model: "profile",
      configOptions: { effort: "low" },
    })
    acp.getRuntimeOverrides = () => ({
      model: "runtime",
      configOptions: { effort: "medium" },
    })
    await engine.postHumanMessage({ threadId: thread.id, body: "second" })
    expect(calls.at(-1)).toMatchObject({
      model: "runtime",
      configOptions: { effort: "medium" },
    })
    await engine.postHumanMessage({
      threadId: thread.id,
      body: "third",
      executionAttemptId: crypto.randomUUID(),
      expectedAgentId: global.id,
      executionConfig: { model: "explicit", configOptions: { effort: "high" } },
    })
    expect(calls.at(-1)).toMatchObject({
      model: "explicit",
      configOptions: { effort: "high" },
    })
    store.channels.addMember(channel.id, agents.worker1.id)
    expect(store.channels.get(channel.id)?.kind).toBe("channel")
    await engine.postHumanMessage({ threadId: thread.id, body: "ask @worker1" })
    expect(acp.prompts.at(-1)?.text).toContain("Routing directive:")
  })

  it("creates a fresh self clone, honors one shared Git writer, and bounds delegation depth", async () => {
    const { store, engine, agents, thread } = await admissionRig(
      await makeRig({ repoPath: await tmpGitRepo() }),
    )
    const clone = await engine.delegateTask({
      parentThreadId: thread.id,
      parentAgentProfileId: agents.lead.id,
      targetAgent: "self",
      task: "review",
      mode: "wait",
      isolation: "shared",
    })
    expect(clone).toMatchObject({
      isolation: "shared",
      targetAgentProfileId: agents.lead.id,
      status: "completed",
    })
    expect(clone.childThreadId).not.toBe(thread.id)
    expect(store.threads.get(clone.childThreadId)?.activeAgentProfileId).toBe(
      agents.lead.id,
    )
    await expect(
      engine.delegateTask({
        parentThreadId: clone.childThreadId,
        parentAgentProfileId: agents.lead.id,
        targetAgent: "self",
        task: "loop",
      }),
    ).rejects.toThrow(/depth/)
  })

  it("uses a bare engine with execution options and clamps an additional level to its parent", async () => {
    const { store, ctx, agents, thread, workspaceId } = await makeRig()
    const acp = makeFakeAcp(store)
    const wt = makeFakeWorktree(store)
    const service = new ChannelBusService(ctx, {
      getAcp: () => acp,
      getWorktree: () => wt,
      maxDelegationDepth: 2,
    })
    const size = store.agents.listByWorkspace(workspaceId).length
    const task = await service.engine.delegateTask({
      parentThreadId: thread.id,
      parentAgentProfileId: agents.lead.id,
      targetEngine: "codex",
      model: "test-model",
      configOptions: { effort: "high" },
      task: "inspect",
      permissionPolicy: "readonly",
      mode: "wait",
    })
    expect(task.status).toBe("completed")
    expect(task.targetAgentProfileId).not.toContain(":")
    expect(store.agents.listByWorkspace(workspaceId)).toHaveLength(size)
    expect(store.agents.get(task.targetAgentProfileId)?.providerId).toBe(
      "codex",
    )
    expect(
      store.messages.listByThread(task.childThreadId)[0]?.executionConfig,
    ).toMatchObject({ model: "test-model", configOptions: { effort: "high" } })
    const tools = service.collab
      .listTools({
        threadId: task.childThreadId,
        agentProfileId: task.targetAgentProfileId,
      })
      .tools.map((tool) => tool.name)
    expect(tools).toContain("delegate_task")
    expect(tools).not.toContain("workspace_search_messages")
    const child = await service.engine.delegateTask({
      parentThreadId: task.childThreadId,
      parentAgentProfileId: task.targetAgentProfileId,
      targetAgent: agents.worker1.id,
      task: "review",
      mode: "wait",
    })
    expect(child.permissionPolicy).toBe("readonly")
    expect(service.engine.canDelegate(child.childThreadId)).toBe(false)
  })

  it("detaches a running child without losing its worktree, history or active turn", async () => {
    const { store, ctx, agents, thread } = await makeRig({
      repoPath: await tmpGitRepo(),
    })
    const acp = makeFakeAcp(store)
    const wt = makeFakeWorktree(store)
    const { engine } = new ChannelBusService(ctx, {
      getAcp: () => acp,
      getWorktree: () => wt,
    })
    acp.hold("worker1")
    const task = await engine.delegateTask({
      parentThreadId: thread.id,
      parentAgentProfileId: agents.lead.id,
      targetAgent: "worker1",
      task: "work",
      isolation: "worktree",
    })
    const threadId = task.childThreadId
    await waitUntil(() => acp.started.includes("worker1"))
    const history = store.messages.listByThread(threadId)
    const events: string[] = []
    const unsubscribe = store.events.subscribe((event) =>
      events.push(event.type),
    )
    const detached = (await ctx.rpc.dispatch("thread.detachSubagent", {
      threadId,
    })) as Thread
    unsubscribe()
    expect(detached.relationshipToParent).toBeUndefined()
    expect(detached.parentThreadId).toBeUndefined()
    expect(detached.rootThreadId).toBe(threadId)
    expect(detached.worktreeId).toBeTruthy()
    expect(store.delegatedTasks.getByChildThread(threadId)).toBeUndefined()
    expect(store.delegatedTasks.get(task.taskId)?.detachedAt).toBeTruthy()
    expect(store.messages.listByThread(threadId)).toEqual(history)
    expect(events).toContain("thread.updated")
    await engine.stopThread(thread.id)
    expect(store.turns.listByThread(threadId)[0]?.status).toBe("running")
    await expect(
      engine.cancelDelegatedTask({ taskId: task.taskId }),
    ).rejects.toThrow()
    acp.release("worker1")
    await waitUntil(
      () => store.turns.listByThread(threadId)[0]?.status === "completed",
    )
  })
})
