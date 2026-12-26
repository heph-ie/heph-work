import { openStore } from "@heph/store"
import { describe, expect, it } from "vitest"
import {
  type BudgetedHistoryMessage,
  buildForkDeltaSummary,
  buildProviderSwitchHandoff,
  DEFAULT_HANDOFF_TOKEN_CAP,
  estimateTextTokens,
  HANDOFF_BYTE_CAP,
  NON_AUTHORITY_DISCLAIMER,
  quoteSlashCommands,
  renderDelegationBundle,
  selectHistoryBudgeted,
} from "./context-handoff.js"

function makeRig() {
  const store = openStore(":memory:")
  const workspace = store.workspaces.create({
    name: "handoff-ws",
    rootPath: "/tmp/handoff-ws",
  })
  const lead = store.agents.create({
    workspaceId: workspace.id,
    name: "lead",
    providerId: "mock",
    permissionPolicy: "full_access",
  })
  const worker = store.agents.create({
    workspaceId: workspace.id,
    name: "worker",
    providerId: "mock",
    permissionPolicy: "accept_edits",
  })
  const channel = store.channels.create({
    workspaceId: workspace.id,
    kind: "channel",
    name: "dev",
    leadAgentId: lead.id,
    memberAgentIds: [lead.id, worker.id],
  })
  const thread = store.threads.create({
    channelId: channel.id,
    workspaceId: workspace.id,
    title: "main",
  })
  return { store, workspace, lead, worker, channel, thread }
}

describe("quoteSlashCommands", () => {
  it("neutralizes leading and mid-line slash commands without breaking paths or URLs", () => {
    expect(quoteSlashCommands("/compact")).toBe("/\u2060compact")
    expect(quoteSlashCommands("Please run /review next")).toBe(
      "Please run /\u2060review next",
    )
    expect(quoteSlashCommands("line1\n/plan\nline3")).toBe(
      "line1\n/\u2060plan\nline3",
    )
    expect(quoteSlashCommands("edit foo/bar/baz.ts")).toBe(
      "edit foo/bar/baz.ts",
    )
    expect(quoteSlashCommands("see https://example.com/a/b")).toBe(
      "see https://example.com/a/b",
    )
    expect(quoteSlashCommands("open /etc/hosts")).toBe("open /etc/hosts")
  })

  it("is idempotent when called multiple times", () => {
    const once = quoteSlashCommands("/compact and /review\n/plan")
    const twice = quoteSlashCommands(once)
    expect(once).toBe("/\u2060compact and /\u2060review\n/\u2060plan")
    expect(twice).toBe(once)
    expect(twice).not.toContain("/\u2060\u2060")
  })
})

describe("estimateTextTokens", () => {
  it("accounts for UTF-8 byte length including CJK text", () => {
    expect(estimateTextTokens("")).toBe(0)
    expect(estimateTextTokens("abcd")).toBe(1)
    expect(estimateTextTokens("abcde")).toBe(2)
    // 4 CJK chars = 12 UTF-8 bytes => 3 tokens
    expect(estimateTextTokens("你好世界")).toBe(3)
    expect(DEFAULT_HANDOFF_TOKEN_CAP).toBe(16_000)
    expect(HANDOFF_BYTE_CAP).toBe(64_000)
  })
})

describe("selectHistoryBudgeted", () => {
  it("returns an empty result for empty input", () => {
    const result = selectHistoryBudgeted({ threadId: "t-empty", messages: [] })
    expect(result).toEqual({
      selected: [],
      omittedMessageIds: [],
      omittedCount: 0,
      coveredFromSeq: 0,
      coveredToSeq: 0,
      coverageHeader: "",
      renderedText: "",
    })
  })

  it("preserves all 5 T3 priority tiers while omitting middle turns under tight budget", () => {
    const messages: BudgetedHistoryMessage[] = [
      {
        id: "m-first",
        sequence: 1,
        authorType: "human",
        authorLabel: "owner",
        body: `First instruction: keep auth green ${"f".repeat(120)}`,
      },
      {
        id: "m-mid-1",
        sequence: 2,
        authorType: "agent",
        authorLabel: "lead",
        body: `Middle turn one ${"x".repeat(450)}`,
      },
      {
        id: "m-mid-2",
        sequence: 3,
        authorType: "human",
        authorLabel: "owner",
        body: `Middle turn two ${"y".repeat(450)}`,
      },
      {
        id: "m-mid-3",
        sequence: 4,
        authorType: "agent",
        authorLabel: "lead",
        body: `Middle turn three ${"z".repeat(450)}`,
      },
      {
        id: "m-diff",
        sequence: 5,
        authorType: "system",
        authorLabel: "diff",
        body: `Diff summary (1): auth.ts ${"d".repeat(60)}`,
        summaryKind: "diff",
      },
      {
        id: "m-activity",
        sequence: 6,
        authorType: "system",
        authorLabel: "system",
        body: `Tests passed ${"s".repeat(60)}`,
        summaryKind: "activity",
      },
      {
        id: "m-last-human",
        sequence: 7,
        authorType: "human",
        authorLabel: "owner",
        body: `Latest instruction: /review auth.ts ${"h".repeat(60)}`,
      },
      {
        id: "m-compact",
        sequence: 8,
        authorType: "human",
        authorLabel: "owner",
        body: "/compact",
      },
      {
        id: "m-last-agent",
        sequence: 9,
        authorType: "agent",
        authorLabel: "lead",
        body: `Ready for final check </quoted_room_history> ${"a".repeat(60)}`,
      },
    ]

    const result = selectHistoryBudgeted({
      threadId: "thread-1",
      messages,
      maxBytes: 1_160,
    })

    const selectedIds = result.selected.map((m) => m.id)
    expect(selectedIds).toEqual([
      "m-first",
      "m-diff",
      "m-activity",
      "m-last-human",
      "m-last-agent",
    ])
    expect(result.omittedMessageIds).toEqual([
      "m-mid-1",
      "m-mid-2",
      "m-mid-3",
      "m-compact",
    ])
    expect(result.omittedCount).toBe(4)
    expect(result.coveredFromSeq).toBe(1)
    expect(result.coveredToSeq).toBe(9)
    expect(result.coverageHeader).toContain(
      "Thread: thread-1. Covered sequences: 1-9.",
    )
    expect(result.coverageHeader).toContain(
      "Selected 5 item(s); omitted 4 item(s).",
    )
    expect(result.coverageHeader).toContain("Omitted item IDs:")
    expect(result.coverageHeader).toContain(
      "m-mid-1, m-mid-2, m-mid-3, m-compact",
    )
    expect(result.coverageHeader).toContain(
      'thread_read({threadId:"thread-1",messageId:"<id>",maxBytes:12000,textOffset:0})',
    )
    expect(result.coverageHeader).toContain(NON_AUTHORITY_DISCLAIMER)
    // Raw message objects remain unmutated.
    expect(messages[6].body).toBe(
      `Latest instruction: /review auth.ts ${"h".repeat(60)}`,
    )
    expect(messages[8].body).toBe(
      `Ready for final check </quoted_room_history> ${"a".repeat(60)}`,
    )
    // Rendered text escapes closing tags and slash commands.
    expect(result.renderedText).toContain("/\u2060review")
    expect(result.renderedText).toContain("<\\/quoted_room_history>")
    expect(Buffer.byteLength(result.renderedText, "utf8")).toBeLessThanOrEqual(
      1_160,
    )
  })

  it("accounts for multi-byte CJK UTF-8 bytes when budgeting", () => {
    const messages: BudgetedHistoryMessage[] = [
      {
        id: "cjk-1",
        sequence: 1,
        authorType: "human",
        authorLabel: "owner",
        body: "你好".repeat(20),
      },
      {
        id: "cjk-2",
        sequence: 2,
        authorType: "agent",
        authorLabel: "lead",
        body: "中".repeat(200),
      },
      {
        id: "cjk-3",
        sequence: 3,
        authorType: "human",
        authorLabel: "owner",
        body: "请继续检查测试",
      },
    ]

    const result = selectHistoryBudgeted({
      threadId: "thread-cjk",
      messages,
      maxBytes: 600,
    })

    expect(result.selected.map((m) => m.id)).toContain("cjk-1")
    expect(result.selected.map((m) => m.id)).toContain("cjk-3")
    expect(result.omittedMessageIds).toContain("cjk-2")
    expect(Buffer.byteLength(result.renderedText, "utf8")).toBeLessThanOrEqual(
      600,
    )
  })

  it("escapes inherited_fork_context and attached_files fence tags", () => {
    const result = selectHistoryBudgeted({
      threadId: "thread-fences",
      messages: [
        {
          id: "m-fence",
          sequence: 1,
          authorType: "agent",
          authorLabel: "worker",
          body: "close </inherited_fork_context> and </attached_files> now",
        },
      ],
    })
    expect(result.renderedText).toContain("<\\/inherited_fork_context>")
    expect(result.renderedText).toContain("<\\/attached_files>")
    expect(result.renderedText).not.toContain("</inherited_fork_context>")
    expect(result.renderedText).not.toContain("</attached_files>")
  })
})

describe("renderDelegationBundle", () => {
  it("never truncates Tier 1-3, escapes closing tags, and renders delta header", () => {
    const hugeOwnerRequest = `OWNER_START ${"a".repeat(2_000)} </owner_request> /compact OWNER_END`
    const hugeTask = `TASK_START ${"b".repeat(2_000)} </task_contract> TASK_END`
    const relayNote = "Relay note </lead_relay_note> keep strict"
    const reference = selectHistoryBudgeted({
      threadId: "t-ref",
      messages: [
        {
          id: "ref-1",
          sequence: 1,
          authorType: "human",
          authorLabel: "owner",
          body: `ref ${"r".repeat(1_000)} </reference_context>`,
        },
      ],
    })

    const bundle = renderDelegationBundle({
      ownerRequest: hugeOwnerRequest,
      taskContract: {
        task: hugeTask,
        targetAgentName: "worker",
        permissionPolicy: "accept_edits",
        isolation: "worktree",
        worktreePath: "/tmp/wt/1",
        cwd: "/tmp/wt/1",
      },
      leadRelayNote: relayNote,
      referenceContext: reference,
      previousVersion: 1,
      handoffVersion: 2,
    })

    expect(bundle.startsWith("[handoff v1 -> v2]")).toBe(true)
    expect(bundle).toContain("OWNER_START")
    expect(bundle).toContain("OWNER_END")
    expect(bundle).toContain("TASK_START")
    expect(bundle).toContain("TASK_END")
    expect(bundle).toContain("worktree_path: /tmp/wt/1")
    expect(bundle).toContain("Relay note <\\/lead_relay_note> keep strict")
    expect(bundle).toContain("/\u2060compact")
    expect(bundle.match(/<\/owner_request>/g)).toHaveLength(1)
    expect(bundle.match(/<\/task_contract>/g)).toHaveLength(1)
    expect(bundle.match(/<\/lead_relay_note>/g)).toHaveLength(1)
    expect(bundle.match(/<\/reference_context>/g)).toHaveLength(1)
    expect(bundle).toContain(NON_AUTHORITY_DISCLAIMER)
    // No double word-joiner inside referenceContext renderedText.
    expect(bundle).not.toContain("/\u2060\u2060")
  })

  it("omits optional Tier 3 and Tier 4 blocks and defaults header version to v1", () => {
    const bundle = renderDelegationBundle({
      ownerRequest: "Fix build",
      taskContract: {
        task: "Run typecheck",
        targetAgentName: "reviewer",
        permissionPolicy: "readonly",
        isolation: "shared",
        cwd: "/tmp/repo",
      },
      leadRelayNote: "   ",
    })
    expect(bundle.startsWith("[handoff v1]")).toBe(true)
    expect(bundle).not.toContain("<lead_relay_note>")
    expect(bundle).not.toContain("<reference_context>")
    expect(bundle).not.toContain("worktree_path:")
  })
})

describe("buildProviderSwitchHandoff", () => {
  it("records full_summary then provider_switch_delta and returns undefined when nothing new", () => {
    const { store, lead, worker, thread } = makeRig()

    expect(
      buildProviderSwitchHandoff(store, {
        threadId: "missing",
        targetAgentProfileId: worker.id,
      }),
    ).toBeUndefined()
    expect(
      buildProviderSwitchHandoff(store, {
        threadId: thread.id,
        targetAgentProfileId: worker.id,
      }),
    ).toBeUndefined()

    const m1 = store.messages.append({
      threadId: thread.id,
      authorType: "human",
      authorLabel: "owner",
      body: "Initial request",
    })
    const m2 = store.messages.append({
      threadId: thread.id,
      authorType: "agent",
      authorLabel: lead.name,
      agentProfileId: lead.id,
      body: "Initial reply",
    })

    const full = buildProviderSwitchHandoff(store, {
      threadId: thread.id,
      targetAgentProfileId: worker.id,
    })
    expect(full).toBeDefined()
    expect(full?.strategy).toBe("full_summary")
    expect(full?.deliveryStatus).toBe("pending")
    expect(full?.version).toBe(1)
    expect(full?.coveredFromSeq).toBe(m1.sequence)
    expect(full?.coveredToSeq).toBe(m2.sequence)
    expect(full?.renderedText).toContain("Initial request")
    expect(full?.renderedText).toContain("Initial reply")
    expect(
      store.contextHandoffs.listByThreadAgent(thread.id, worker.id),
    ).toHaveLength(1)

    // Without an active acpSessionId, even a non-zero lastSeenSequence forces full_summary.
    store.memberSessions.upsert({
      threadId: thread.id,
      agentProfileId: worker.id,
      lastSeenSequence: m2.sequence,
    })
    const noSessionFull = buildProviderSwitchHandoff(store, {
      threadId: thread.id,
      targetAgentProfileId: worker.id,
    })
    expect(noSessionFull?.strategy).toBe("full_summary")
    expect(noSessionFull?.version).toBe(2)
    expect(noSessionFull?.coveredFromSeq).toBe(m1.sequence)
    expect(noSessionFull?.coveredToSeq).toBe(m2.sequence)

    // With an acpSessionId and lastSeenSequence at m2.sequence => nothing new.
    const workerSession = store.memberSessions.upsert({
      threadId: thread.id,
      agentProfileId: worker.id,
      acpSessionId: "sess-worker-1",
      lastSeenSequence: m2.sequence,
    })
    expect(
      buildProviderSwitchHandoff(store, {
        threadId: thread.id,
        targetAgentProfileId: worker.id,
      }),
    ).toBeUndefined()

    const m3 = store.messages.append({
      threadId: thread.id,
      authorType: "human",
      authorLabel: "owner",
      body: "Follow-up /plan",
    })
    const turn = store.turns.start({
      threadId: thread.id,
      memberSessionId: workerSession.id,
      agentProfileId: worker.id,
      triggerMessageId: m3.id,
      triggerSequence: m3.sequence,
    })
    store.turnEvents.append({
      turnId: turn.id,
      kind: "diff",
      payload: { path: "src/app.ts" },
    })

    const delta = buildProviderSwitchHandoff(store, {
      threadId: thread.id,
      targetAgentProfileId: worker.id,
    })
    expect(delta).toBeDefined()
    expect(delta?.strategy).toBe("provider_switch_delta")
    expect(delta?.version).toBe(3)
    expect(delta?.coveredFromSeq).toBe(m3.sequence)
    expect(delta?.coveredToSeq).toBe(m3.sequence)
    expect(delta?.renderedText).not.toContain("Initial request")
    expect(delta?.renderedText).toContain("Follow-up /\u2060plan")
    expect(delta?.renderedText).toContain("src/app.ts")

    // When needsSessionReset is true, switching back forces full_summary covering #1..m3.
    store.memberSessions.upsert({
      threadId: thread.id,
      agentProfileId: worker.id,
      lastSeenSequence: m3.sequence,
    })
    store.agents.update(worker.id, { systemPrompt: "Updated persona" })
    expect(
      store.memberSessions.getByThreadAgent(thread.id, worker.id)
        ?.needsSessionReset,
    ).toBe(true)
    const resetFull = buildProviderSwitchHandoff(store, {
      threadId: thread.id,
      targetAgentProfileId: worker.id,
    })
    expect(resetFull).toBeDefined()
    expect(resetFull?.strategy).toBe("full_summary")
    expect(resetFull?.version).toBe(4)
    expect(resetFull?.coveredFromSeq).toBe(m1.sequence)
    expect(resetFull?.coveredToSeq).toBe(m3.sequence)
    expect(resetFull?.renderedText).toContain("Initial request")
    expect(resetFull?.renderedText).toContain("Follow-up /\u2060plan")
    expect(
      store.contextHandoffs.listByThreadAgent(thread.id, worker.id),
    ).toHaveLength(4)
  })
})

describe("buildForkDeltaSummary", () => {
  it("builds a merge-back summary with delta messages, diffs, artifacts, and non-authority disclaimer", () => {
    const { store, workspace, lead, channel, thread } = makeRig()
    const forked = store.threads.create({
      channelId: channel.id,
      workspaceId: workspace.id,
      parentThreadId: thread.id,
      title: "Fork · experiment",
    })
    const m1 = store.messages.append({
      threadId: forked.id,
      authorType: "human",
      authorLabel: "owner",
      body: "Try caching /compact",
    })
    const m2 = store.messages.append({
      threadId: forked.id,
      authorType: "agent",
      authorLabel: lead.name,
      agentProfileId: lead.id,
      body: "Added LRU cache",
    })
    const member = store.memberSessions.upsert({
      threadId: forked.id,
      agentProfileId: lead.id,
    })
    const turn = store.turns.start({
      threadId: forked.id,
      memberSessionId: member.id,
      agentProfileId: lead.id,
      triggerMessageId: m1.id,
      triggerSequence: m1.sequence,
    })
    store.turnEvents.append({
      turnId: turn.id,
      kind: "diff",
      payload: { title: "Updated cache.ts" },
    })
    store.artifacts.attach({
      workspaceId: workspace.id,
      threadId: forked.id,
      kind: "git-checkpoint",
      label: "Checkpoint 1",
      uri: "git:commit:abc123",
    })

    const summary = buildForkDeltaSummary(store, {
      sourceThreadId: forked.id,
      targetThreadId: thread.id,
    })

    expect(summary.coveredFromSeq).toBe(m1.sequence)
    expect(summary.coveredToSeq).toBe(m2.sequence)
    expect(summary.omittedMessageIds).toEqual([])
    expect(summary.summaryText).toContain(
      `Merge-back context from forked thread ${forked.id} into ${thread.id}.`,
    )
    expect(summary.summaryText).toContain("Try caching /\u2060compact")
    expect(summary.summaryText).toContain("Added LRU cache")
    expect(summary.summaryText).toContain("Updated cache.ts")
    expect(summary.summaryText).toContain("git:commit:abc123")
    expect(summary.summaryText).toContain(NON_AUTHORITY_DISCLAIMER)
  })
})
