import { describe, expect, it, vi } from "vitest"
import { seqGap } from "./rpc-client.js"
import { createWorkbenchStores } from "./stores.js"

function envelope(type: string, payload: unknown, seq = 1) {
  return {
    id: `evt_${seq}`,
    seq,
    type,
    workspaceId: "ws_1",
    createdAt: "2026-12-24T00:00:00.000Z",
    payload,
  }
}

describe("createWorkbenchStores", () => {
  it("updates snapshots immutably and notifies only the changed store", () => {
    const stores = createWorkbenchStores()
    const gateListener = vi.fn()
    const unsubscribe = stores.gate.subscribe(gateListener)
    const gateBefore = stores.gate.getSnapshot()
    expect(stores.gate.getSnapshot()).toBe(gateBefore)

    stores.daemon.set((prev) => ({ ...prev, state: "online" as const }))
    expect(stores.daemon.getSnapshot().state).toBe("online")
    expect(gateListener).not.toHaveBeenCalled()
    expect(stores.gate.getSnapshot()).toBe(gateBefore)

    stores.applyEnvelope(envelope("gate.cancelled", { gateId: "missing" }, 1))
    expect(gateListener).not.toHaveBeenCalled()

    unsubscribe()
  })
})

describe("workbench stores envelope projection", () => {
  it("upserts workspace, channel and thread snapshots from domain events", () => {
    const stores = createWorkbenchStores()
    stores.applyEnvelope(
      envelope("workspace.created", {
        workspace: {
          id: "ws_1",
          name: "demo",
          rootPath: "/tmp/demo",
          createdAt: "2026-12-24T00:00:00.000Z",
        },
      }),
    )
    stores.applyEnvelope(
      envelope("channel.created", {
        channel: {
          id: "ch_1",
          workspaceId: "ws_1",
          kind: "channel",
          name: "core",
          leadAgentId: "ag_1",
          memberAgentIds: ["ag_1"],
          maxAutoHops: 5,
        },
      }),
    )
    stores.applyEnvelope(
      envelope(
        "thread.created",
        {
          thread: {
            id: "th_1",
            channelId: "ch_1",
            workspaceId: "ws_1",
            createdAt: "2026-12-24T00:00:00.000Z",
          },
        },
        2,
      ),
    )
    expect(stores.workspace.getSnapshot().map((w) => w.id)).toEqual(["ws_1"])
    expect(stores.channel.getSnapshot().map((c) => c.id)).toEqual(["ch_1"])
    expect(stores.thread.getSnapshot().map((t) => t.id)).toEqual(["th_1"])

    stores.applyEnvelope(
      envelope(
        "channel.updated",
        {
          channel: {
            id: "ch_1",
            workspaceId: "ws_1",
            kind: "channel",
            name: "renamed",
            leadAgentId: "ag_1",
            memberAgentIds: ["ag_1"],
            maxAutoHops: 5,
          },
        },
        3,
      ),
    )
    expect(stores.channel.getSnapshot()[0]?.name).toBe("renamed")
    expect(stores.channel.getSnapshot()).toHaveLength(1)
  })

  it("tracks decision gates through raised, resolved and cancelled", () => {
    const stores = createWorkbenchStores()
    const gate = {
      id: "g_1",
      workspaceId: "ws_1",
      threadId: "th_1",
      kind: "question" as const,
      status: "pending" as const,
      title: "Approve?",
      payload: {},
      createdAt: "2026-12-24T00:00:00.000Z",
    }
    stores.applyEnvelope(envelope("gate.raised", { gate }))
    expect(stores.gate.getSnapshot()[0]?.status).toBe("pending")

    stores.applyEnvelope(
      envelope("gate.resolved", {
        gate: { ...gate, status: "resolved", resolvedBy: "human" },
      }),
    )
    expect(stores.gate.getSnapshot()[0]?.status).toBe("resolved")

    stores.applyEnvelope(envelope("gate.cancelled", { gateId: "g_1" }, 2))
    expect(stores.gate.getSnapshot().find((g) => g.id === "g_1")?.status).toBe(
      "cancelled",
    )
  })

  it("ignores unknown event types and resets ephemeral entity caches", () => {
    const stores = createWorkbenchStores()
    stores.applyEnvelope(
      envelope("workspace.created", {
        workspace: {
          id: "ws_1",
          name: "demo",
          rootPath: "/tmp/demo",
          createdAt: "2026-12-24T00:00:00.000Z",
        },
      }),
    )
    expect(() =>
      stores.applyEnvelope(envelope("future.plugin.event", {}, 2)),
    ).not.toThrow()
    expect(stores.workspace.getSnapshot()).toHaveLength(1)

    stores.resetEphemeral()
    expect(stores.workspace.getSnapshot()).toEqual([])
    expect(stores.daemon.getSnapshot()).toBeDefined()
  })
})

describe("seqGap watermark rule", () => {
  it("applies the next seq, drops replays and flags gaps", () => {
    expect(seqGap(0, 1)).toBe("apply")
    expect(seqGap(1, 2)).toBe("apply")
    expect(seqGap(3, 3)).toBe("drop")
    expect(seqGap(3, 1)).toBe("drop")
    expect(seqGap(1, 3)).toBe("gap")
  })
})

describe("BF-1: all 19 StoreDomainEvent variants project into entity stores", () => {
  const AGENT = {
    id: "ag_1",
    workspaceId: "ws_1",
    name: "claude",
    providerId: "claude-code",
    permissionPolicy: "ask",
    createdAt: "2026-12-24T00:00:00.000Z",
  }
  const CHANNEL = {
    id: "ch_1",
    workspaceId: "ws_1",
    kind: "channel",
    name: "core",
    leadAgentId: "ag_1",
    memberAgentIds: ["ag_1"],
    maxAutoHops: 5,
  }
  const THREAD = {
    id: "th_1",
    channelId: "ch_1",
    workspaceId: "ws_1",
    createdAt: "2026-12-24T00:00:00.000Z",
  }
  const SESSION = {
    id: "ms_1",
    threadId: "th_1",
    agentProfileId: "ag_1",
    status: "idle",
    lastSeenSequence: 0,
    stoppedThroughSequence: 0,
    createdAt: "2026-12-24T00:00:00.000Z",
    updatedAt: "2026-12-24T00:00:00.000Z",
  }
  const TURN = {
    id: "turn_1",
    threadId: "th_1",
    memberSessionId: "ms_1",
    agentProfileId: "ag_1",
    triggerSequence: 1,
    status: "running",
    handedOff: false,
    createdAt: "2026-12-24T00:00:00.000Z",
  }
  const WORKTREE = {
    id: "wt_1",
    workspaceId: "ws_1",
    repoPath: "/tmp/demo",
    path: "/tmp/demo/.heph/wt_1",
    branch: "heph/wt-1",
    status: "active",
    createdAt: "2026-12-24T00:00:00.000Z",
  }

  function freshStores() {
    const stores = createWorkbenchStores()
    stores.applyEnvelope(
      envelope("workspace.created", {
        workspace: {
          id: "ws_1",
          name: "demo",
          rootPath: "/tmp/demo",
          createdAt: "2026-12-24T00:00:00.000Z",
        },
      }),
    )
    return stores
  }

  it("projects agent_profile added/updated/removed (snapshot tombstone)", () => {
    const stores = freshStores()
    stores.applyEnvelope(
      envelope("agent_profile.added", { agentProfile: AGENT }),
    )
    expect(stores.agent.getSnapshot()).toHaveLength(1)
    stores.applyEnvelope(
      envelope("agent_profile.updated", {
        agentProfile: { ...AGENT, name: "claude-2" },
      }),
    )
    expect(stores.agent.getSnapshot()[0].name).toBe("claude-2")
    stores.applyEnvelope(
      envelope("agent_profile.removed", { agentProfile: AGENT }),
    )
    expect(stores.agent.getSnapshot()).toHaveLength(0)
  })

  it("projects channel created/updated and thread.created", () => {
    const stores = freshStores()
    stores.applyEnvelope(envelope("channel.created", { channel: CHANNEL }))
    stores.applyEnvelope(
      envelope("channel.updated", { channel: { ...CHANNEL, name: "renamed" } }),
    )
    expect(stores.channel.getSnapshot()[0].name).toBe("renamed")
    stores.applyEnvelope(envelope("thread.created", { thread: THREAD }))
    expect(stores.thread.getSnapshot()).toHaveLength(1)
  })

  it("projects member_session upserted and the bare-id removed tombstone", () => {
    const stores = freshStores()
    stores.applyEnvelope(
      envelope("member_session.upserted", { memberSession: SESSION }),
    )
    expect(stores.memberSession.getSnapshot()).toHaveLength(1)
    stores.applyEnvelope(
      envelope("member_session.upserted", {
        memberSession: { ...SESSION, status: "running" },
      }),
    )
    expect(stores.memberSession.getSnapshot()[0].status).toBe("running")
    stores.applyEnvelope(
      envelope("member_session.removed", { memberSessionId: "ms_1" }),
    )
    expect(stores.memberSession.getSnapshot()).toHaveLength(0)
  })

  it("upserts handoff delivery and drops handoffs on thread deletion or reset", () => {
    const stores = freshStores()
    const contextHandoff = {
      id: "h_1",
      workspaceId: "ws_1",
      threadId: "th_1",
      targetAgentProfileId: "ag_1",
      strategy: "fork_delta",
      version: 1,
      coveredFromSeq: 1,
      coveredToSeq: 4,
      omittedMessageIds: [],
      renderedText: "summary",
      deliveryStatus: "pending",
      createdAt: THREAD.createdAt,
    }
    const recorded = envelope("context_handoff.recorded", { contextHandoff })
    stores.applyEnvelope(recorded)
    expect(stores.contextHandoff.getSnapshot()).toEqual([contextHandoff])
    const delivered = { ...contextHandoff, deliveryStatus: "delivered" }
    stores.applyEnvelope(
      envelope("context_handoff.updated", { contextHandoff: delivered }),
    )
    expect(stores.contextHandoff.getSnapshot()).toEqual([delivered])
    stores.applyEnvelope(
      envelope("thread.deleted", {
        threadId: THREAD.id,
        channelId: THREAD.channelId,
      }),
    )
    expect(stores.contextHandoff.getSnapshot()).toEqual([])
    stores.applyEnvelope(recorded)
    stores.resetEphemeral()
    expect(stores.contextHandoff.getSnapshot()).toEqual([])
  })

  it("indexes timeline slices independently through hydration, streaming and reset", () => {
    const stores = freshStores()
    const message = {
      id: "msg_1",
      threadId: THREAD.id,
      sequence: 1,
      authorType: "human" as const,
      authorLabel: "human",
      body: "hi",
      hopCount: 0,
      createdAt: THREAD.createdAt,
    }
    stores.message.set(() => [
      message,
      { ...message, id: "msg_2", threadId: "th_2" },
    ])
    stores.applyEnvelope(envelope("turn.started", { turn: TURN }))
    const messages = stores.messagesByThreadId.getSnapshot()
    const turns = stores.turnsByThreadId.getSnapshot()
    expect(messages.get(THREAD.id)).toEqual([message])
    expect(turns.get(THREAD.id)).toEqual(stores.turn.getSnapshot())
    const before = stores.turnEventsByTurnId.getSnapshot()
    stores.applyEnvelope(
      envelope("turn_event.appended", {
        turnEvent: {
          id: "te_1",
          turnId: TURN.id,
          sequence: 0,
          kind: "text_delta",
          payload: { text: "hello" },
          createdAt: THREAD.createdAt,
        },
      }),
    )
    expect(stores.turnEventsByTurnId.getSnapshot().get(TURN.id)).toEqual(
      stores.turnEvent.getSnapshot(),
    )
    expect(before.size).toBe(0)
    expect(stores.messagesByThreadId.getSnapshot()).toBe(messages)
    expect(stores.turnsByThreadId.getSnapshot()).toBe(turns)
    stores.resetEphemeral()
    expect(stores.messagesByThreadId.getSnapshot().size).toBe(0)
    expect(stores.turnsByThreadId.getSnapshot().size).toBe(0)
    expect(stores.turnEventsByTurnId.getSnapshot().size).toBe(0)
  })

  it("projects message.appended, turn.started/completed and turn_event.appended", () => {
    const stores = freshStores()
    stores.applyEnvelope(
      envelope("message.appended", {
        message: {
          id: "msg_1",
          threadId: "th_1",
          sequence: 1,
          authorType: "human",
          authorLabel: "human",
          body: "hi",
          hopCount: 0,
          createdAt: "2026-12-24T00:00:00.000Z",
        },
      }),
    )
    expect(stores.message.getSnapshot()).toHaveLength(1)
    stores.applyEnvelope(envelope("turn.started", { turn: TURN }))
    expect(stores.turn.getSnapshot()[0].status).toBe("running")
    stores.applyEnvelope(
      envelope("turn_event.appended", {
        turnEvent: {
          id: "te_1",
          turnId: "turn_1",
          sequence: 0,
          kind: "tool_call",
          payload: { tool: "read" },
          createdAt: "2026-12-24T00:00:00.000Z",
        },
      }),
    )
    expect(stores.turnEvent.getSnapshot()).toHaveLength(1)
    stores.applyEnvelope(
      envelope("turn.completed", { turn: { ...TURN, status: "completed" } }),
    )
    expect(stores.turn.getSnapshot()[0].status).toBe("completed")
  })

  it("projects gate raised/resolved and the bare-id cancelled tombstone", () => {
    const stores = freshStores()
    const gate = {
      id: "g_1",
      workspaceId: "ws_1",
      threadId: "th_1",
      kind: "permission",
      status: "pending",
      title: "run rm -rf",
      payload: { command: "rm -rf" },
      createdAt: "2026-12-24T00:00:00.000Z",
    }
    stores.applyEnvelope(envelope("gate.raised", { gate }))
    expect(stores.gate.getSnapshot()[0].status).toBe("pending")
    stores.applyEnvelope(
      envelope("decision_gate.updated", {
        gate: { ...gate, workspaceId: "ws_2" },
      }),
    )
    expect(stores.gate.getSnapshot().map((row) => row.workspaceId)).toEqual([
      "ws_2",
    ])
    stores.applyEnvelope(
      envelope("gate.resolved", {
        gate: { ...gate, status: "resolved", resolvedBy: "human" },
      }),
    )
    expect(stores.gate.getSnapshot()[0].status).toBe("resolved")
    stores.applyEnvelope(
      envelope("gate.raised", { gate: { ...gate, id: "g_2" } }),
    )
    stores.applyEnvelope(envelope("gate.cancelled", { gateId: "g_2" }))
    expect(stores.gate.getSnapshot()[1].status).toBe("cancelled")
  })

  it("projects worktree created and the snapshot-carrying removed tombstone", () => {
    const stores = freshStores()
    stores.applyEnvelope(envelope("worktree.created", { worktree: WORKTREE }))
    expect(stores.worktree.getSnapshot()).toHaveLength(1)
    stores.applyEnvelope(
      envelope("worktree.updated", {
        worktree: { ...WORKTREE, workspaceId: "ws_2" },
      }),
    )
    expect(stores.worktree.getSnapshot().map((row) => row.workspaceId)).toEqual(
      ["ws_2"],
    )
    stores.applyEnvelope(
      envelope("worktree.removed", {
        worktree: { ...WORKTREE, status: "removed" },
      }),
    )
    expect(stores.worktree.getSnapshot()).toHaveLength(0)
  })

  it("projects artifact.attached", () => {
    const stores = freshStores()
    stores.applyEnvelope(
      envelope("artifact.attached", {
        artifactRef: {
          id: "ar_1",
          workspaceId: "ws_1",
          threadId: "th_1",
          kind: "image",
          label: "pic.png",
          uri: "file:///tmp/pic.png",
          createdAt: "2026-12-24T00:00:00.000Z",
        },
      }),
    )
    expect(stores.artifact.getSnapshot()).toHaveLength(1)
    stores.applyEnvelope(
      envelope("artifact.updated", {
        artifactRef: {
          ...stores.artifact.getSnapshot()[0],
          workspaceId: "ws_2",
        },
      }),
    )
    expect(stores.artifact.getSnapshot().map((row) => row.workspaceId)).toEqual(
      ["ws_2"],
    )
  })

  it("resetEphemeral clears every entity store", () => {
    const stores = freshStores()
    stores.applyEnvelope(
      envelope("agent_profile.added", { agentProfile: AGENT }),
    )
    stores.applyEnvelope(envelope("channel.created", { channel: CHANNEL }))
    stores.applyEnvelope(envelope("thread.created", { thread: THREAD }))
    stores.applyEnvelope(
      envelope("member_session.upserted", { memberSession: SESSION }),
    )
    stores.applyEnvelope(
      envelope("message.appended", {
        message: {
          id: "msg_1",
          threadId: "th_1",
          sequence: 1,
          authorType: "human",
          authorLabel: "human",
          body: "hi",
          hopCount: 0,
          createdAt: "2026-12-24T00:00:00.000Z",
        },
      }),
    )
    stores.applyEnvelope(envelope("turn.started", { turn: TURN }))
    stores.applyEnvelope(envelope("worktree.created", { worktree: WORKTREE }))
    stores.resetEphemeral()
    expect(stores.workspace.getSnapshot()).toEqual([])
    expect(stores.agent.getSnapshot()).toEqual([])
    expect(stores.channel.getSnapshot()).toEqual([])
    expect(stores.thread.getSnapshot()).toEqual([])
    expect(stores.memberSession.getSnapshot()).toEqual([])
    expect(stores.message.getSnapshot()).toEqual([])
    expect(stores.turn.getSnapshot()).toEqual([])
    expect(stores.turnEvent.getSnapshot()).toEqual([])
    expect(stores.gate.getSnapshot()).toEqual([])
    expect(stores.worktree.getSnapshot()).toEqual([])
    expect(stores.artifact.getSnapshot()).toEqual([])
    expect(stores.delegatedTask.getSnapshot()).toEqual([])
    expect(stores.delegatedQuestion.getSnapshot()).toEqual([])
  })
})

describe("delegation & thread.updated store projection", () => {
  const THREAD = {
    id: "th_1",
    channelId: "ch_1",
    workspaceId: "ws_1",
    createdAt: "2026-12-24T00:00:00.000Z",
  }
  const TASK = {
    id: "dt_1",
    workspaceId: "ws_1",
    parentThreadId: "th_1",
    childThreadId: "th_child_1",
    targetAgentProfileId: "ag_2",
    title: "Refactor auth",
    prompt: "Please refactor auth middleware",
    isolation: "worktree" as const,
    mode: "async" as const,
    status: "running" as const,
    completionWake: "always" as const,
    permissionPolicy: "accept_edits" as const,
    handoffVersion: 1,
    createdAt: "2026-12-25T00:00:00.000Z",
    updatedAt: "2026-12-25T00:00:00.000Z",
  }
  const QUESTION = {
    id: "dq_1",
    workspaceId: "ws_1",
    taskId: "dt_1",
    parentThreadId: "th_1",
    childThreadId: "th_child_1",
    question: "Keep legacy cookie fallback?",
    status: "pending" as const,
    createdAt: "2026-12-25T00:01:00.000Z",
  }

  it("upserts thread.updated into stores.thread", () => {
    const stores = createWorkbenchStores()
    stores.applyEnvelope(envelope("thread.created", { thread: THREAD }, 1))
    const updated = { ...THREAD, activeAgentProfileId: "ag_2" }
    stores.applyEnvelope(envelope("thread.updated", { thread: updated }, 2))
    expect(stores.thread.getSnapshot()).toEqual([updated])
  })

  it("projects delegated_task created/updated", () => {
    const stores = createWorkbenchStores()
    stores.applyEnvelope(
      envelope("delegated_task.created", { delegatedTask: TASK }, 1),
    )
    expect(stores.delegatedTask.getSnapshot()).toEqual([TASK])

    const completed = {
      ...TASK,
      status: "completed" as const,
      resultSummary: "Refactored auth cleanly",
      updatedAt: "2026-12-25T00:05:00.000Z",
      completedAt: "2026-12-25T00:05:00.000Z",
    }
    stores.applyEnvelope(
      envelope("delegated_task.updated", { delegatedTask: completed }, 2),
    )
    expect(stores.delegatedTask.getSnapshot()).toEqual([completed])
  })

  it("projects delegated_question raised/answered/cancelled", () => {
    const stores = createWorkbenchStores()
    const listener = vi.fn()
    stores.delegatedQuestion.subscribe(listener)

    // Cancelling a missing question is a no-op.
    stores.applyEnvelope(
      envelope(
        "delegated_question.cancelled",
        {
          delegatedQuestionId: "missing",
          parentThreadId: "th_1",
          childThreadId: "th_child_1",
        },
        1,
      ),
    )
    expect(listener).not.toHaveBeenCalled()

    stores.applyEnvelope(
      envelope("delegated_question.raised", { delegatedQuestion: QUESTION }, 2),
    )
    expect(stores.delegatedQuestion.getSnapshot()).toEqual([QUESTION])
    stores.applyEnvelope(
      envelope("delegated_question.updated", {
        delegatedQuestion: { ...QUESTION, workspaceId: "ws_2" },
      }),
    )
    expect(
      stores.delegatedQuestion.getSnapshot().map((row) => row.workspaceId),
    ).toEqual(["ws_2"])

    const answered = {
      ...QUESTION,
      status: "answered" as const,
      answer: "No, remove it",
      answeredBy: "human" as const,
      answeredAt: "2026-12-25T00:02:00.000Z",
    }
    stores.applyEnvelope(
      envelope(
        "delegated_question.answered",
        { delegatedQuestion: answered },
        3,
      ),
    )
    expect(stores.delegatedQuestion.getSnapshot()).toEqual([answered])

    stores.applyEnvelope(
      envelope(
        "delegated_question.cancelled",
        {
          delegatedQuestionId: "dq_1",
          parentThreadId: "th_1",
          childThreadId: "th_child_1",
        },
        4,
      ),
    )
    expect(stores.delegatedQuestion.getSnapshot()[0]?.status).toBe("cancelled")
  })

  it.each([TASK.parentThreadId, TASK.childThreadId])(
    "thread.deleted purges tasks and questions linked to %s only",
    (threadId) => {
      const stores = createWorkbenchStores()
      const other = { parentThreadId: "other", childThreadId: "other_child" }
      const task = { ...TASK, ...other, id: "dt_2" }
      const question = { ...QUESTION, ...other, id: "dq_2", taskId: task.id }
      stores.delegatedTask.set(() => [TASK, task])
      stores.delegatedQuestion.set(() => [QUESTION, question])

      stores.applyEnvelope(
        envelope("thread.deleted", { threadId, channelId: THREAD.channelId }),
      )

      expect(stores.delegatedTask.getSnapshot()).toEqual([task])
      expect(stores.delegatedQuestion.getSnapshot()).toEqual([question])
    },
  )

  it("resetEphemeral clears delegatedTask and delegatedQuestion", () => {
    const stores = createWorkbenchStores()
    stores.applyEnvelope(
      envelope("delegated_task.created", { delegatedTask: TASK }, 1),
    )
    stores.applyEnvelope(
      envelope("delegated_question.raised", { delegatedQuestion: QUESTION }, 2),
    )
    stores.resetEphemeral()
    expect(stores.delegatedTask.getSnapshot()).toEqual([])
    expect(stores.delegatedQuestion.getSnapshot()).toEqual([])
  })
})

describe("Task 5: workspace.updated and archived agent_profile", () => {
  it("projects workspace.updated immutably into stores.workspace", () => {
    const stores = createWorkbenchStores()
    const ws = {
      id: "ws_1",
      name: "demo",
      rootPath: "/tmp/demo",
      createdAt: "2026-12-24T00:00:00.000Z",
    }
    stores.applyEnvelope(envelope("workspace.created", { workspace: ws }, 1))
    stores.applyEnvelope(
      envelope(
        "workspace.updated",
        { workspace: { ...ws, name: "demo-v2" } },
        2,
      ),
    )
    expect(stores.workspace.getSnapshot()).toEqual([
      { ...ws, kind: "project", name: "demo-v2" },
    ])
  })

  it("keeps archived agent_profile on updated and drops on removed", () => {
    const stores = createWorkbenchStores()
    const agent = {
      id: "ag_1",
      workspaceId: "ws_1",
      name: "claude",
      providerId: "claude-code",
      permissionPolicy: "ask" as const,
      createdAt: "2026-12-24T00:00:00.000Z",
    }
    stores.applyEnvelope(
      envelope("agent_profile.added", { agentProfile: agent }, 1),
    )
    const archived = {
      ...agent,
      archivedAt: "2026-12-25T00:00:00.000Z",
      updatedAt: "2026-12-25T00:00:00.000Z",
    }
    stores.applyEnvelope(
      envelope("agent_profile.updated", { agentProfile: archived }, 2),
    )
    expect(stores.agent.getSnapshot()).toHaveLength(1)
    expect(stores.agent.getSnapshot()[0]?.archivedAt).toBe(
      "2026-12-25T00:00:00.000Z",
    )

    stores.applyEnvelope(
      envelope("agent_profile.removed", { agentProfile: archived }, 3),
    )
    expect(stores.agent.getSnapshot()).toHaveLength(0)
  })
})
