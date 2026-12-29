import { mkdtempSync, readFileSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import path from "node:path"
import { fileURLToPath } from "node:url"
import { PathWriteLock } from "@heph/kernel"
import { openStore } from "@heph/store"
import { describe, expect, it, onTestFinished, vi } from "vitest"
import { decideByPolicy } from "./acp-client.js"
import { SessionPool } from "./session-pool.js"

const fixture = fileURLToPath(
  new URL("../tests/fixtures/mock-acp-agent.mjs", import.meta.url),
)
const blocks = [{ type: "text" as const, text: "start" }]

async function setup(
  scenario: string,
  args: string[] = [],
  gateTimeoutMs = 5000,
) {
  const cwd = mkdtempSync(path.join(tmpdir(), "acp-safety-"))
  const pidFile = path.join(cwd, "pid")
  const store = openStore(":memory:")
  const pool = new SessionPool({
    store,
    timings: { gateTimeoutMs },
    presetOverrides: {
      mock: {
        command: process.execPath,
        args: [fixture, "--scenario", scenario, "--pid-log", pidFile, ...args],
      },
    },
  })
  onTestFinished(async () => {
    await pool.disposeAll()
    store.db.close()
    rmSync(cwd, { recursive: true, force: true })
  })
  const { id: workspaceId } = store.workspaces.create({
    name: "demo",
    rootPath: cwd,
  })
  const { id: agentProfileId } = store.agents.create({
    workspaceId,
    name: "claude",
    providerId: "mock",
    permissionPolicy: "ask",
  })
  const channel = store.channels.create({
    workspaceId,
    kind: "channel",
    name: "core",
    leadAgentId: agentProfileId,
    memberAgentIds: [agentProfileId],
  })
  const { id: threadId } = store.threads.create({
    workspaceId,
    channelId: channel.id,
  })
  const handle = await pool.openSession({
    providerId: "mock",
    cwd,
    permissionPolicy: "ask",
    workspaceId,
    threadId,
    agentProfileId,
    store,
    mcpServers: [{ id: "heph-collab", command: "mock" }],
    autoApproveMcpServerIds: ["heph-collab"],
  })
  return {
    pool,
    store,
    handle,
    threadId,
    cwd,
    pid: Number(readFileSync(pidFile)),
  }
}

describe("Turn-End Hold writer lease", () => {
  async function hold(scenario = "background", args: string[] = []) {
    const rig = await setup(scenario, args)
    const { pool, store, handle, cwd } = rig
    const counts: number[] = []
    store.events.subscribe((event) => {
      if (event.type === "acp.hold_changed")
        counts.push(event.payload.hold.backgroundTaskCount)
    })
    const locks = new PathWriteLock()
    const release = await locks.acquire(cwd, "first")
    let releases = 0
    let owner: (() => void) | undefined = () => {
      releases++
      release()
    }
    const next = locks.acquire(cwd, "second")
    try {
      await pool.sendPrompt(handle.handleId, {
        blocks,
        takeWriteLease() {
          const lease = owner
          owner = undefined
          return lease
        },
      })
    } finally {
      owner?.()
    }
    expect(handle.status).toBe("held")
    expect(locks.describe(cwd)).toBe("first")
    expect(releases).toBe(0)
    return {
      ...rig,
      counts,
      locks,
      async released() {
        const unlock = await next
        expect(locks.describe(cwd)).toBe("second")
        unlock()
        expect(releases).toBe(1)
        expect(pool.listActiveHolds()).toEqual([])
      },
    }
  }

  it("defers the next non-Git writer until the final background completion", async () => {
    const { released, counts, pool, handle } = await hold("background-done")
    await released()
    expect(counts).toEqual([1, 0])
    expect(pool.getHandle(handle.handleId)).toBeDefined()
  })

  it.each(["slow", "background-done"])(
    "waits for writer exit if persisting an event fails during %s",
    async (scenario) => {
      const { pool, handle, cwd, pid } = await setup(scenario, [
        "--ignore-term",
        "true",
      ])
      const locks = new PathWriteLock()
      let release: (() => void) | undefined = await locks.acquire(cwd, "first")
      const next = locks.acquire(cwd, "second")
      const failure = new Error("turn event could not be persisted")
      const prompt = pool
        .sendPrompt(handle.handleId, {
          blocks,
          takeWriteLease() {
            const lease = release
            release = undefined
            return lease
          },
          onEvent() {
            throw failure
          },
        })
        .finally(() => release?.())
      await expect(prompt).rejects.toBe(failure)
      const unlock = await next
      expect(() => process.kill(pid, 0)).toThrow(/ESRCH/)
      expect(handle.status).toBe("closed")
      expect(pool.listActiveHolds()).toEqual([])
      unlock()
    },
  )

  it("drains a dead wire without another update or an idle sweep", async () => {
    const { pid, released, counts, handle } = await hold()
    process.kill(pid, "SIGTERM")
    await vi.waitFor(() => expect(handle.status).toBe("closed"))
    await released()
    expect(counts).toEqual([1, 0])
  })

  it("terminates a held CLI when only its stdout closes", async () => {
    const { handle, pid, released, counts } = await hold(
      "background-wire-loss",
      ["--ignore-term", "true"],
    )
    await vi.waitFor(() => expect(handle.status).toBe("closed"), {
      timeout: 3000,
    })
    expect(() => process.kill(pid, 0)).toThrow(/ESRCH/)
    await released()
    expect(counts).toEqual([1, 0])
  })

  it("stops a writer whose background task starts during cancellation", async () => {
    const { pool, handle, pid, threadId } = await setup(
      "background-after-cancel",
    )
    const started = Promise.withResolvers<void>()
    const prompt = pool.sendPrompt(handle.handleId, {
      blocks,
      onEvent: () => started.resolve(),
    })
    await started.promise
    await pool.cancelThread(threadId)
    await prompt
    await vi.waitFor(() => expect(handle.status).toBe("closed"))
    expect(pool.listActiveHolds()).toEqual([])
    expect(() => process.kill(pid, 0)).toThrow(/ESRCH/)
  })

  it.each(["cancelThread", "disposeThread"] as const)(
    "%s waits for a reused held writer to exit even when it ignores SIGTERM",
    async (stop) => {
      const { pool, handle, pid, threadId, counts, locks, cwd, released } =
        await hold("background", ["--ignore-term", "true"])
      await pool.sendPrompt(handle.handleId, { blocks })
      expect(locks.describe(cwd)).toBe("first")
      const stopped = pool[stop](threadId)
      await new Promise((resolve) => setTimeout(resolve, 50))
      expect(locks.describe(cwd)).toBe("first")
      expect(pool.listActiveHolds()).toHaveLength(1)
      await stopped
      expect(() => process.kill(pid, 0)).toThrow(/ESRCH/)
      await released()
      expect(counts).toEqual([1, 0, 1, 0])
    },
  )
})

describe("ACP permission choices", () => {
  const always = [
    { kind: "allow_always" as const, name: "Always", optionId: "yes" },
    { kind: "reject_always" as const, name: "Never", optionId: "no" },
  ]
  it("never upgrades an implicit one-shot policy to persistent consent", () => {
    expect(
      decideByPolicy("edit", "accept_edits", always, {
        cwd: process.cwd(),
        toolCall: { locations: [{ path: "README.md" }] },
      }),
    ).toBeUndefined()
    expect(decideByPolicy("read", "full_access", always)).toBeUndefined()
    expect(decideByPolicy("edit", "readonly", always)).toMatchObject({
      outcome: "cancelled",
    })
  })

  it("cancels on timeout when no reject_once option exists", async () => {
    const { pool, handle, store } = await setup(
      "permission",
      ["--always-only", "true"],
      50,
    )
    const result = await pool.sendPrompt(handle.handleId, { blocks })
    expect(result.text).toBe("permission:cancelled")
    expect(store.gates.listPending()).toEqual([])
  })

  it("ignores a listener changing the provider's offer before timeout", async () => {
    const { pool, handle } = await setup(
      "permission",
      ["--always-only", "true"],
      50,
    )
    const result = await pool.sendPrompt(handle.handleId, {
      blocks,
      onPermission: (request) => {
        request.options[0].kind = "reject_once"
      },
    })
    expect(result.text).toBe("permission:cancelled")
  })

  it("honors a human resolution delivered by the gate.raised observer", async () => {
    const { pool, handle, store } = await setup("permission", [], 50)
    store.events.subscribe((event) => {
      if (event.type === "gate.raised")
        store.gates.resolve(
          event.payload.gate.id,
          { outcome: "approved" },
          "human",
        )
    })
    const result = await pool.sendPrompt(handle.handleId, { blocks })
    expect(result.text).toBe("permission:allow")
  })

  it("does not accept a changed option ID from another event subscriber", async () => {
    const { pool, handle, store } = await setup("permission")
    store.events.subscribe((event) => {
      if (event.type === "gate.resolved")
        event.payload.gate.resolution = {
          outcome: "allow_once",
          optionId: "allow",
        }
    })
    const result = await pool.sendPrompt(handle.handleId, {
      blocks,
      onPermission() {
        const gate = store.gates.listPending()[0]
        store.gates.resolve(gate.id, { outcome: "rejected" }, "human")
      },
    })
    expect(result.text).toBe("permission:reject")
  })

  it("cancels remaining gates when the requesting CLI exits", async () => {
    const { pool, handle, store, pid } = await setup("permission")
    const prompt = pool.sendPrompt(handle.handleId, {
      blocks,
      onPermission: () => {
        process.kill(pid, "SIGTERM")
      },
    })
    await expect(prompt).rejects.toThrow(/connection closed/i)
    expect(store.gates.listPending()).toEqual([])
  })

  it("returns cancellation without selecting an offered persistent rejection", async () => {
    const { pool, handle, store } = await setup("permission", [
      "--always-only",
      "true",
    ])
    const prompt = pool.sendPrompt(handle.handleId, { blocks })
    await vi.waitFor(() => expect(store.gates.listPending()).toHaveLength(1))
    store.gates.cancel(store.gates.listPending()[0].id)
    expect((await prompt).text).toBe("permission:cancelled")
  })

  it("requires explicit persistent consent even for a trusted MCP tool", async () => {
    const { pool, handle, store } = await setup("permission", [
      "--always-only",
      "true",
      "--permission-intent",
      "other",
    ])
    const prompt = pool.sendPrompt(handle.handleId, { blocks })
    await vi.waitFor(() => expect(store.gates.listPending()).toHaveLength(1))
    const gate = store.gates.listPending()[0]
    for (const resolution of [
      { outcome: "approved" },
      { outcome: "rejected", optionId: "yes" },
      { outcome: "allow_always" },
      { outcome: "allow_always", optionId: "no" },
      { outcome: "allow_always", optionId: "unoffered" },
      { outcome: "reject_always", optionId: "no", approved: true },
      { outcome: "cancelled", optionId: "yes" },
    ]) {
      expect(() => store.gates.resolve(gate.id, resolution, "human")).toThrow()
      expect(store.gates.get(gate.id)?.status).toBe("pending")
    }
    const selected = { outcome: "allow_always", optionId: "yes" }
    const resolved = store.gates.resolve(gate.id, selected, "human")
    expect(resolved.resolution).toEqual(selected)
    expect((await prompt).text).toBe("permission:yes")
  })

  it("records the same exact one-shot choice that reaches the CLI", async () => {
    const { pool, handle, store } = await setup("permission")
    const prompt = pool.sendPrompt(handle.handleId, { blocks })
    await vi.waitFor(() => expect(store.gates.listPending()).toHaveLength(1))
    const gate = store.gates.listPending()[0]
    expect(() =>
      store.gates.resolve(
        gate.id,
        { outcome: "rejected", optionId: "allow" },
        "human",
      ),
    ).toThrow()
    const resolved = store.gates.resolve(
      gate.id,
      { outcome: "rejected" },
      "human",
    )
    expect(resolved.resolution).toEqual({
      outcome: "reject_once",
      optionId: "reject",
    })
    expect((await prompt).text).toBe("permission:reject")
  })
})
