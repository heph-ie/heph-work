import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { expect, it } from "vitest"
import { downgradeToV21 } from "../migration-fixtures.js"
import { openStore } from "./index.js"

it("acknowledges only complete feedback IDs for the requested turn", () => {
  const store = openStore(":memory:")
  try {
    const workspaceId = store.workspaces.create({
      name: "feedback",
      rootPath: tmpdir(),
    }).id
    const agentProfileId = store.agents.create({
      name: "agent",
      providerId: "codex",
    }).id
    const channelId = store.channels.create({
      workspaceId,
      name: "feedback",
      kind: "dm",
      leadAgentId: agentProfileId,
      memberAgentIds: [agentProfileId],
    }).id
    const threadId = store.threads.create({ workspaceId, channelId }).id
    const memberSessionId = store.memberSessions.upsert({
      threadId,
      agentProfileId,
    }).id
    const turnId = store.turns.start({
      threadId,
      memberSessionId,
      agentProfileId,
    }).id
    const [first, second] = ["read", "partial"].map((requestId) =>
      store.deliveries.enqueue(threadId, {
        requestId,
        kind: "note",
        agentProfileId,
        turnId,
        body: requestId,
        origin: { kind: "human" },
      }),
    )
    const read = { op: "fetched" as const, turnId, ids: [first.id] }
    expect(
      store.deliveries.apply(threadId, { ...read, turnId: "other" }),
    ).toEqual([])
    expect(store.deliveries.apply(threadId, read)).toMatchObject([
      { id: first.id, origin: { kind: "human" }, status: "fetched" },
    ])
    expect(store.deliveries.apply(threadId, read)).toEqual([])
    expect(store.deliveries.pending(threadId)).toEqual([second])
    store.turns.complete({ turnId })
    expect(store.deliveries.find(threadId, "partial")?.status).toBe("expired")
  } finally {
    store.db.close()
  }
})

it("pauses only unclaimed queued deliveries, leaving the current dispatch owned", () => {
  const store = openStore(":memory:")
  try {
    const workspaceId = store.workspaces.create({
      name: "test",
      rootPath: tmpdir(),
    }).id
    const agentProfileId = store.agents.create({
      name: "lead",
      providerId: "codex",
    }).id
    const channelId = store.channels.create({
      workspaceId,
      name: "test",
      kind: "dm",
      leadAgentId: agentProfileId,
      memberAgentIds: [agentProfileId],
    }).id
    const threadId = store.threads.create({ workspaceId, channelId }).id
    for (const requestId of ["first", "second"])
      store.deliveries.enqueue(threadId, {
        requestId,
        kind: "queue",
        body: requestId,
        agentProfileId,
      })
    const [claimed] = store.deliveries.apply(threadId, { op: "claim" })
    expect(store.deliveries.apply(threadId, { op: "pause" })).toMatchObject([
      { requestId: "second", status: "paused" },
    ])
    expect(store.deliveries.find(threadId, "first")).toEqual(claimed)
    store.deliveries.apply(threadId, { op: "resume" })
    expect(store.deliveries.apply(threadId, { op: "claim" })).toEqual([])
  } finally {
    store.db.close()
  }
})

it("recovers pending deliveries after restart without replaying notes or losing attachments", () => {
  const dir = mkdtempSync(join(tmpdir(), "heph-delivery-"))
  const path = join(dir, "heph.db")
  let store = openStore(path)
  try {
    const workspaceId = store.workspaces.create({
      name: "test",
      rootPath: dir,
    }).id
    const agentProfileId = store.agents.create({
      name: "a",
      providerId: "codex",
    }).id
    const channelId = store.channels.create({
      workspaceId,
      name: "test",
      kind: "dm",
      leadAgentId: agentProfileId,
      memberAgentIds: [agentProfileId],
    }).id
    const threadId = store.threads.create({ workspaceId, channelId }).id
    const memberSessionId = store.memberSessions.upsert({
      threadId,
      agentProfileId,
    }).id
    const turnId = store.turns.start({
      threadId,
      memberSessionId,
      agentProfileId,
    }).id
    const observed: string[] = []
    store.events.subscribe((event) => {
      if (event.type === "delivery.updated") {
        expect(store.db.isTransaction).toBe(false)
        observed.push(event.payload.delivery.status)
      }
    })
    const request = {
      requestId: "follow",
      kind: "queue" as const,
      body: "task",
      agentProfileId,
      attachments: ["image"],
    }
    expect(() =>
      store.orchestrator.transaction(() => {
        store.deliveries.enqueue(threadId, request)
        throw new Error("rollback")
      }),
    ).toThrow("rollback")
    expect(observed).toEqual([])
    expect(store.deliveries.list(threadId)).toEqual([])
    const queued = store.deliveries.enqueue(threadId, request)
    expect(store.deliveries.enqueue(threadId, request)).toEqual(queued)
    store.deliveries.enqueue(threadId, {
      requestId: "note",
      kind: "note",
      body: "note",
      agentProfileId,
      turnId,
    })
    expect(observed).toEqual(["queued", "queued"])
    expect(store.deliveries.apply(threadId, { op: "claim" })[0].id).toBe(
      queued.id,
    )
    expect(() =>
      store.deliveries.apply(threadId, {
        op: "edit",
        id: queued.id,
        body: "late",
        revision: queued.revision,
      }),
    ).toThrow(/no longer pending/)
    store.db.close()
    store = openStore(path)
    store.deliveries.recover()
    expect(store.deliveries.find(threadId, "note")?.status).toBe("expired")
    expect(store.deliveries.pending(threadId)).toMatchObject([
      { id: queued.id, attachments: ["image"], status: "paused" },
    ])
    expect(store.deliveries.apply(threadId, { op: "claim" })).toEqual([])
    expect(store.deliveries.apply(threadId, { op: "discard" })).toMatchObject([
      { id: queued.id, status: "cancelled" },
    ])
    expect(store.deliveries.pending(threadId)).toEqual([])
  } finally {
    store.db.close()
    rmSync(dir, { recursive: true, force: true })
  }
})

it("upgrades a populated v13 database copy and retains human delegation through recovery", () => {
  const dir = mkdtempSync(join(tmpdir(), "heph-migration-"))
  const path = join(dir, "copy.db")
  let store = openStore(join(dir, "original.db"))
  try {
    const workspaceId = store.workspaces.create({
      name: "test",
      rootPath: dir,
    }).id
    const leadAgentId = store.agents.create({
      name: "lead",
      providerId: "codex",
    }).id
    const channelId = store.channels.create({
      workspaceId,
      name: "test",
      kind: "dm",
      leadAgentId,
      memberAgentIds: [leadAgentId],
    }).id
    const threadId = store.threads.create({ workspaceId, channelId }).id
    const human = {
      threadId,
      authorType: "human" as const,
      authorLabel: "Me",
      body: "old",
    }
    const old = store.messages.append(human)
    const request = {
      requestId: "legacy",
      kind: "queue" as const,
      body: "old",
      origin: { kind: "human" as const },
    }
    const queued = store.deliveries.enqueue(threadId, request)
    store.db.exec(
      `${downgradeToV21}
       ALTER TABLE messages DROP COLUMN delegation_targets_json;
       DROP INDEX idx_agent_profiles_active_name;
       DROP INDEX idx_global_profiles_active_name;
       ALTER TABLE agent_profiles DROP COLUMN kind;
       CREATE UNIQUE INDEX idx_agent_profiles_active_name ON agent_profiles(workspace_id,name)
         WHERE archived_at IS NULL AND id NOT GLOB 'engine-*';
       CREATE UNIQUE INDEX idx_global_profiles_active_name ON agent_profiles(name)
         WHERE archived_at IS NULL AND workspace_id IS NULL;
       INSERT INTO agent_profiles (id,name,provider_id,permission_policy,created_at)
         VALUES ('engine:claude-code','claude-code','claude-code','ask','2026'),
                ('engine-old','pi','pi','readonly','2026');
       DROP TABLE memory_entries;
       DROP TABLE bot_suggestions;
       DROP TABLE bot_check_ins;
       DROP INDEX idx_delegated_tasks_target_workspace;
       ALTER TABLE delegated_tasks DROP COLUMN target_workspace_id;
       DROP INDEX idx_workspaces_bot_agent;
       ALTER TABLE workspaces DROP COLUMN bot_agent_id;
       ALTER TABLE workspaces DROP COLUMN kind;
       ALTER TABLE agent_profiles DROP COLUMN pinned_at;
       ALTER TABLE agent_profiles DROP COLUMN bot_config_json;
       DROP TRIGGER late_turn_event;
       DROP INDEX idx_turn_compaction;
       ALTER TABLE turns DROP COLUMN compaction_cursor;
       DROP INDEX idx_outbox_retention;
       ALTER TABLE outbox_effects DROP COLUMN settled_at;
       ALTER TABLE member_sessions DROP COLUMN context_usage;
       PRAGMA user_version=13`,
    )
    store.db.prepare("VACUUM INTO ?").run(path)
    store.db.close()
    store = openStore(path)
    expect(store.agents.get(leadAgentId)?.kind).toBe("role")
    expect(store.agents.get("engine:claude-code")).toMatchObject({
      kind: "engine",
      name: "Claude Code",
    })
    expect(store.agents.get("engine-old")).toMatchObject({
      kind: "engine",
      name: "Pi",
    })
    expect(store.messages.listByThread(threadId)).toEqual([old])
    expect(() => store.deliveries.enqueue(threadId, request)).toThrow(
      /request_conflict.*unavailable/,
    )
    expect(store.deliveries.apply(threadId, { op: "claim" })[0].id).toBe(
      queued.id,
    )
    store.deliveries.apply(threadId, {
      op: "failed",
      id: queued.id,
      errorMessage: "done",
    })
    const engine = {
      kind: "engine" as const,
      providerId: "codex",
      label: "Codex",
    }
    const agent = { kind: "agent" as const, agentProfileId: "codex" }
    const input = {
      ...request,
      requestId: "new",
      delegationTargets: [engine, agent, { ...engine, label: "duplicate" }],
    }
    expect(() =>
      store.deliveries.enqueue(threadId, {
        ...input,
        origin: { kind: "todo", sourceId: "1" },
      }),
    ).toThrow(/human/)
    expect(() =>
      store.deliveries.enqueue(threadId, {
        ...input,
        delegationTargets: Array(17).fill(engine),
      }),
    ).toThrow()
    const row = store.deliveries.enqueue(threadId, input)
    expect(row.delegationTargets).toEqual([engine, agent])
    store.db.close()
    store = openStore(path)
    store.deliveries.recover()
    store.deliveries.apply(threadId, { op: "resume" })
    const [claimed] = store.deliveries.apply(threadId, { op: "claim" })
    expect(claimed.delegationTargets).toEqual([engine, agent])
    const delegated = {
      ...human,
      body: "new",
      delegationTargets: claimed.delegationTargets,
    }
    expect(() =>
      store.messages.append({ ...delegated, authorType: "agent" }),
    ).toThrow(/human/)
    store.messages.append(delegated)
    expect(store.messages.listByThread(threadId)).toMatchObject([
      old,
      delegated,
    ])
  } finally {
    store.db.close()
    rmSync(dir, { recursive: true, force: true })
  }
})
