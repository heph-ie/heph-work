import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs"
import os from "node:os"
import path from "node:path"
import { fileURLToPath } from "node:url"
import { createHostContext, type HostContext } from "@heph/kernel"
import { type HephStore, openStore } from "@heph/store"
import { afterEach, describe, expect, it, vi } from "vitest"
import {
  AcpSessionConnection,
  hydratePromptBlocks,
  isTrustedMcpToolCall,
  negotiateCapabilities,
  selectPolicyModePatch,
} from "./acp-client.js"
import { NATIVE_CONFIG_SPECS } from "./agent-config-store.js"
import type { TurnEventInput } from "./contract.js"
import {
  AcpRuntimeService,
  BUILT_IN_PRESETS,
  type DescribeOptionsResult,
  decideByPolicy,
  extractSessionMetaFromNewSession,
  extractToolCallPaths,
  isPathWithinWorkspace,
  isPermissionNativeMode,
  mapAccessLevelToNativeMode,
  probePresets,
  resolveExecutablePath,
} from "./index.js"
import { enrichedPath, extraBinaryDirs } from "./presets.js"
import * as transient from "./transient-session.js"

const FIXTURE = fileURLToPath(
  new URL("../tests/fixtures/mock-acp-agent.mjs", import.meta.url),
)

const tmpDirs: string[] = []
const disposers: Array<() => Promise<void>> = []

function tmpDir(prefix: string): string {
  const dir = mkdtempSync(path.join(os.tmpdir(), prefix))
  tmpDirs.push(dir)
  return dir
}

function mockOverrides(args: string[]) {
  return { mock: { command: process.execPath, args: [FIXTURE, ...args] } }
}

/** Compressed clock so sweep/gate logic runs in real (fast) tests. */
function compressedConfig(extra?: {
  gateTimeoutMs?: number
  cancelGraceMs?: number
}): {
  idleTimeoutMs: number
  sweepIntervalMs: number
  keepaliveRecencyMs: number
  gateTimeoutMs: number
  cancelGraceMs: number
  maxBackgroundHoldMs: number
} {
  return {
    idleTimeoutMs: 40,
    sweepIntervalMs: 5,
    keepaliveRecencyMs: 15,
    gateTimeoutMs: extra?.gateTimeoutMs ?? 400,
    cancelGraceMs: extra?.cancelGraceMs ?? 2_500,
    maxBackgroundHoldMs: 60_000,
  }
}

async function wait(ms: number): Promise<void> {
  await new Promise((resolve) => setTimeout(resolve, ms))
}

interface Rig {
  ctx: HostContext
  store: HephStore
  homeDir: string
  attachmentsDir: string
  workspaceId: string
  threadId: string
  agentProfileId: string
  cwd: string
}

async function buildRig(
  opts: { skipAttachmentsDir?: boolean } = {},
): Promise<Rig> {
  const store = openStore(":memory:")
  const homeDir = tmpDir("heph-acp-home-")
  const attachmentsDir = path.join(homeDir, "attachments")
  if (!opts.skipAttachmentsDir) {
    mkdirSync(attachmentsDir, { recursive: true })
  }
  const workspace = store.workspaces.create({
    name: "demo",
    rootPath: tmpDir("heph-acp-ws-"),
  })
  const agent = store.agents.create({
    workspaceId: workspace.id,
    name: "claude",
    providerId: "mock",
    permissionPolicy: "ask",
  })
  const channel = store.channels.create({
    workspaceId: workspace.id,
    kind: "channel",
    name: "core",
    leadAgentId: agent.id,
    memberAgentIds: [agent.id],
  })
  const thread = store.threads.create({
    channelId: channel.id,
    workspaceId: workspace.id,
  })
  const ctx = createHostContext({
    store,
    profile: "headless",
    homeDir,
  }) as HostContext
  expect(ctx.homeDir).toBe(homeDir)
  disposers.push(async () => {
    await ctx.dispose()
  })
  return {
    ctx,
    store,
    homeDir,
    attachmentsDir,
    workspaceId: workspace.id,
    threadId: thread.id,
    agentProfileId: agent.id,
    cwd: tmpDir("heph-acp-cwd-"),
  }
}

function makeService(
  rig: Rig,
  overrides: Record<string, { command: string; args: string[] }>,
  extra?: {
    gateTimeoutMs?: number
    cancelGraceMs?: number
    idleTimeoutMs?: number
    sessionLoadTimeoutMs?: number
  },
): AcpRuntimeService {
  const svc = new AcpRuntimeService(rig.ctx, {
    presetOverrides: overrides,
    ...compressedConfig(extra),
    ...extra,
  })
  disposers.push(() => svc.dispose())
  return svc
}

afterEach(async () => {
  vi.restoreAllMocks()
  for (const dispose of disposers.splice(0)) {
    await dispose()
  }
  for (const dir of tmpDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true })
  }
})

describe("@core/acp-runtime", () => {
  it("tracks advertised commands and provider compaction lifecycles across turns", async () => {
    const rig = await buildRig()
    const script = path.join(rig.cwd, "compaction.mjs")
    writeFileSync(
      script,
      `
      import { createInterface } from "node:readline"
      const sessionId = "live"
      const send = msg => console.log(JSON.stringify({ jsonrpc: "2.0", ...msg }))
      const notify = update => send({ method: "session/update", params: { sessionId, update } })
      for await (const line of createInterface({ input: process.stdin })) {
        const { method, params, id } = JSON.parse(line)
        if (method === "initialize") {
          if (!params.clientCapabilities.session?.compaction) process.exit(1)
          send({ id, result: { protocolVersion: 1, agentCapabilities: {} } })
        } else if (method === "session/new") {
          notify({ sessionUpdate: "available_commands_update", availableCommands: [
            { name: "compact", description: "Compact history", input: { hint: "<scope>" } },
          ] })
          send({ id, result: { sessionId } })
        } else if (method === "session/prompt") {
          const text = params.prompt[0].text
          const updates = text.startsWith("/compact")
            ? [{ sessionUpdate: "usage_update", used: text === "/compact peak" ? 52700 : 11400, size: 100000 }]
            : JSON.parse(text)
          updates.forEach(notify)
          send({ id, result: { stopReason: "end_turn" } })
        } else if (id !== undefined) send({ id, result: {} })
      }
    `,
    )
    const svc = makeService(
      rig,
      {
        mock: { command: process.execPath, args: [script] },
      },
      { idleTimeoutMs: 10_000 },
    )
    const scope = { threadId: rig.threadId, agentProfileId: rig.agentProfileId }
    const handle = await svc.openSession({
      ...scope,
      providerId: "mock",
      cwd: rig.cwd,
      permissionPolicy: "ask",
      store: rig.store,
    })
    expect(handle.availableCommands).toEqual([
      { name: "compact", description: "Compact history", inputHint: "<scope>" },
    ])
    expect((await svc.getSessionMeta(scope))?.availableCommands).toEqual(
      handle.availableCommands,
    )
    const prompt = (updates: unknown[] | string) =>
      svc.sendPrompt(handle.handleId, {
        blocks: [
          {
            type: "text",
            text:
              typeof updates === "string" ? updates : JSON.stringify(updates),
          },
        ],
      })
    const usage = (used: number) => ({
      sessionUpdate: "usage_update",
      used,
      size: 100000,
    })
    const initial = await prompt([usage(42100)])
    expect(initial.compaction).toBeUndefined()
    expect(initial.contextUsage).toEqual({ used: 42100, size: 100000 })
    const memberUsage = () =>
      rig.store.memberSessions.getByThreadAgent(
        rig.threadId,
        rig.agentProfileId,
      )?.contextUsage
    expect(memberUsage()).toMatchObject({ used: 42100, size: 100000 })
    expect(await prompt("/compact keep tests")).toMatchObject({
      text: "",
      stopReason: "end_turn",
      compaction: {
        compacted: true,
        trigger: "manual",
        beforeTokens: 42100,
        afterTokens: 11400,
      },
    })
    expect(memberUsage()).toMatchObject({ used: 11400, size: 100000 })
    await prompt([usage(45300)])
    const peak = await prompt("/compact peak")
    expect(peak.compaction).toEqual({
      compacted: true,
      trigger: "manual",
      beforeTokens: 45300,
    })
    expect(peak.contextUsage).toEqual({ used: 52700, size: 100000 })
    const standard = {
      sessionUpdate: "compaction_update",
      compactionId: "first",
    }
    const chunk = (text: string) => ({
      sessionUpdate: "compaction_summary_chunk",
      compactionId: "first",
      content: { type: "text", text },
    })
    const result = await prompt([
      usage(45000),
      { ...standard, status: "in_progress" },
      chunk("Saved "),
      chunk("context"),
      { ...standard, status: "completed" },
      usage(8000),
      {
        sessionUpdate: "agent_message_chunk",
        content: { type: "text", text: "answer" },
      },
    ])
    expect(result).toMatchObject({
      text: "answer",
      compaction: {
        compacted: true,
        trigger: "auto",
        summary: "Saved context",
        beforeTokens: 45000,
        afterTokens: 8000,
      },
    })
    const replacement = await prompt([
      chunk("draft"),
      {
        ...standard,
        status: "completed",
        summary: [{ type: "text", text: "final" }],
      },
    ])
    expect(replacement.compaction).toEqual({
      compacted: true,
      trigger: "auto",
      summary: "final",
      beforeTokens: 8000,
    })
    const openCode = (status: string) => ({
      sessionUpdate: "session_info_update",
      _meta: {
        "opencode/compaction": { messageId: "msg", status, reason: "auto" },
      },
    })
    const legacy = await prompt([
      openCode("started"),
      openCode("completed"),
      usage(0),
    ])
    expect(legacy.compaction).toEqual({
      compacted: true,
      trigger: "auto",
      beforeTokens: 8000,
      afterTokens: 0,
    })
    const completedOnly = await prompt([
      usage(20000),
      openCode("completed"),
      usage(1000),
    ])
    expect(completedOnly.compaction).toMatchObject({
      beforeTokens: 20000,
      afterTokens: 1000,
    })
    expect((await prompt([openCode("failed")])).compaction?.compacted).toBe(
      false,
    )
    expect(
      (await prompt([chunk("partial"), { ...standard, status: "cancelled" }]))
        .compaction?.compacted,
    ).toBe(false)
    expect(
      (
        await prompt([
          { sessionUpdate: "available_commands_update", availableCommands: [] },
        ])
      ).compaction,
    ).toBeUndefined()
    expect(handle.availableCommands).toEqual([])
  })

  it.each([
    ["config", "low"],
    ["legacy", "high"],
  ])(
    "configures the %s provider before the first prompt",
    async (scenario, expected) => {
      const rig = await buildRig()
      const svc = makeService(rig, mockOverrides(["--scenario", scenario]))
      const handle = await svc.openSession({
        providerId: "mock",
        cwd: rig.cwd,
        permissionPolicy: "ask",
        store: rig.store,
        model: "small",
        ...(scenario === "config" ? { configOptions: { effort: "low" } } : {}),
      })
      const result = await svc.sendPrompt(handle.handleId, {
        blocks: [{ type: "text", text: "hi" }],
        onEvent: () => {},
      })
      expect(result.text).toBe(`small ${expected}`)
    },
  )

  it.each([
    ["config", "rejected", undefined, /model=rejected/],
    ["config", "ignored", undefined, /model=ignored/],
    ["legacy", "ignored", undefined, /reported model premium/],
    ["config", "small", { effort: "rejected" }, /effort=rejected/],
    ["default", "small", undefined, /Unsupported ACP model/],
    ["config", "premium", { effort: "low" }, /effort=low/],
    ["unsafe", "small", { effort: "low" }, /effort=low/],
    ["config", "small", { mode: "full_access" }, /mode/],
  ] as const)(
    "fails session open without prompting for %s %s %j",
    async (scenario, model, configOptions, error) => {
      const rig = await buildRig()
      const log = path.join(rig.cwd, "prompts")
      const svc = makeService(
        rig,
        mockOverrides(["--scenario", scenario, "--prompt-log", log]),
      )
      await expect(
        svc.openSession({
          providerId: "mock",
          cwd: rig.cwd,
          permissionPolicy: "readonly",
          store: rig.store,
          model,
          configOptions,
        }),
      ).rejects.toThrow(error)
      expect(existsSync(log)).toBe(false)
    },
  )

  it("negotiates capabilities and streams TurnEvents from a prompt turn", async () => {
    const rig = await buildRig()
    const svc = makeService(rig, mockOverrides(["--scenario", "default"]))
    const events: TurnEventInput[] = []
    const handle = await svc.openSession({
      providerId: "mock",
      cwd: rig.cwd,
      permissionPolicy: "ask",
      store: rig.store,
    })
    expect(handle.capabilities.supportsNativeFork).toBe(false)
    expect(handle.capabilities.supportsStreamingDiff).toBe(true)
    expect(handle.capabilities.supportsMcpAttach).toBe(true)
    expect(handle.capabilities.supportsModes).toBe(false)
    const result = await svc.sendPrompt(handle.handleId, {
      blocks: [{ type: "text", text: "hi" }],
      onEvent: (ev) => events.push(ev),
    })
    expect(result.stopReason).toBe("end_turn")
    expect(result.text).toContain("hello from mock")
    expect(events.some((ev) => ev.kind === "text_delta")).toBe(true)
  })

  it("auto-denies write and destructive requests for readonly before any human callback", async () => {
    for (const intent of ["edit", "execute"] as const) {
      const rig = await buildRig()
      const svc = makeService(
        rig,
        mockOverrides([
          "--scenario",
          "permission",
          "--permission-intent",
          intent,
        ]),
      )
      const humanCalls: unknown[] = []
      const handle = await svc.openSession({
        providerId: "mock",
        cwd: rig.cwd,
        permissionPolicy: "readonly",
        workspaceId: rig.workspaceId,
        threadId: rig.threadId,
        agentProfileId: rig.agentProfileId,
        store: rig.store,
      })
      const result = await svc.sendPrompt(handle.handleId, {
        blocks: [{ type: "text", text: "write something" }],
        onPermission: (req) => humanCalls.push(req),
      })
      expect(result.text).toBe("permission:reject")
      expect(humanCalls).toHaveLength(0)
      // No gate was ever raised: readonly never hits the human path.
      expect(rig.store.gates.listPending(rig.workspaceId)).toHaveLength(0)
      await svc.dispose()
    }
  })

  it("binds each permission gate and listener to the current turn on a reused connection", async () => {
    const rig = await buildRig()
    const svc = makeService(rig, mockOverrides(["--scenario", "permission"]), {
      gateTimeoutMs: 5000,
      idleTimeoutMs: 5000,
    })
    const options = {
      providerId: "mock",
      cwd: rig.cwd,
      permissionPolicy: "ask" as const,
      workspaceId: rig.workspaceId,
      threadId: rig.threadId,
      agentProfileId: rig.agentProfileId,
      store: rig.store,
    }
    const first = await svc.openSession(options)
    const member = rig.store.memberSessions.getByThreadAgent(
      rig.threadId,
      rig.agentProfileId,
    )
    if (!member) throw new Error("missing member")
    const listeners = [vi.fn(), vi.fn()]
    for (const listener of listeners) {
      const handle = await svc.openSession({
        ...options,
        resumeSessionId: first.acpSessionId,
      })
      expect(handle.handleId).toBe(first.handleId)
      const turn = rig.store.turns.start({
        threadId: rig.threadId,
        memberSessionId: member.id,
        agentProfileId: rig.agentProfileId,
      })
      const result = svc.sendPrompt(handle.handleId, {
        blocks: [{ type: "text", text: "request permission" }],
        turnId: turn.id,
        onPermission: listener,
      })
      await vi.waitFor(() => expect(listener).toHaveBeenCalledOnce())
      const [gate] = rig.store.gates.listPending(rig.workspaceId)
      expect(gate?.turnId).toBe(turn.id)
      expect(rig.store.turns.get(turn.id)?.status).toBe("waiting_gate")
      if (!gate) throw new Error("missing gate")
      rig.store.gates.resolve(
        gate.id,
        { outcome: "allow_once", optionId: "allow" },
        "human",
      )
      await result
      rig.store.turns.complete({ turnId: turn.id, completedReply: "done" })
    }
    for (const listener of listeners) expect(listener).toHaveBeenCalledOnce()
  })

  it.each(["cancelThread", "disposeThread", "dispose"] as const)(
    "%s drains an initializing child even when it ignores SIGTERM",
    async (stop) => {
      const rig = await buildRig()
      const pidPath = path.join(rig.cwd, "init.pid")
      const script = `
        process.on("SIGTERM", () => {})
        process.stdin.once("data", () => {
          require("node:fs").writeFileSync("init.pid", String(process.pid))
        })
        setInterval(() => {}, 1000)
      `
      const svc = makeService(rig, {
        mock: { command: process.execPath, args: ["-e", script] },
      })
      const open = () =>
        svc.pool.openSession({
          providerId: "mock",
          cwd: rig.cwd,
          permissionPolicy: "ask",
          store: rig.store,
          threadId: rig.threadId,
        })
      const opening = expect(open()).rejects.toThrow()
      await vi.waitFor(() => expect(existsSync(pidPath)).toBe(true), {
        timeout: 3000,
      })
      const pid = Number(readFileSync(pidPath, "utf8"))
      const shutdown = svc[stop](rig.threadId)
      if (stop === "dispose") await expect(open()).rejects.toThrow(/disposed/)
      await Promise.all([opening, shutdown, svc[stop](rig.threadId)])
      expect(svc.pool.listHandles()).toEqual([])
      expect(() => process.kill(pid, 0)).toThrow(/ESRCH/)
      if (stop === "dispose") await expect(open()).rejects.toThrow(/disposed/)
    },
  )

  it("routes writer+ask through a real DecisionGate and resumes only on human resolve", async () => {
    const rig = await buildRig()
    const svc = makeService(rig, mockOverrides(["--scenario", "permission"]))
    const humanCalls: unknown[] = []
    const handle = await svc.openSession({
      providerId: "mock",
      cwd: rig.cwd,
      permissionPolicy: "ask",
      workspaceId: rig.workspaceId,
      threadId: rig.threadId,
      agentProfileId: rig.agentProfileId,
      store: rig.store,
    })
    const promptPromise = svc.sendPrompt(handle.handleId, {
      blocks: [{ type: "text", text: "write something" }],
      onPermission: (req) => humanCalls.push(req),
    })
    await wait(150)
    // The gate is pending and the member session reflects it.
    const pending = rig.store.gates.listPending(rig.workspaceId)
    expect(pending).toHaveLength(1)
    const gate = pending[0]
    if (!gate) throw new Error("expected a pending permission gate")
    expect(gate.kind).toBe("permission")
    const member = rig.store.memberSessions
      .listByThread(rig.threadId)
      .find((m) => m.agentProfileId === rig.agentProfileId)
    expect(member?.status).toBe("waiting_gate")
    // Sweeper ticks past the idle threshold: connection must survive.
    await wait(80)
    svc.sweep()
    expect(svc.pool.getHandle(handle.handleId)).toBeDefined()
    expect(humanCalls).toHaveLength(1)
    // A human actor resolves; only then does the prompt resume.
    rig.store.gates.resolve(
      gate.id,
      { outcome: "allow_once", optionId: "allow" },
      "human",
    )
    const result = await promptPromise
    expect(result.text).toBe("permission:allow")
    expect(rig.store.gates.listPending(rig.workspaceId)).toHaveLength(0)
    const memberAfter = rig.store.memberSessions
      .listByThread(rig.threadId)
      .find((m) => m.agentProfileId === rig.agentProfileId)
    expect(memberAfter?.status).toBe("running")
  })

  it("sweep honours keepalive recency and reaps across the boundary", async () => {
    const rig = await buildRig()
    // Manual sweeper control: disable the automatic interval so each
    // tick below is explicit.
    const svc = new AcpRuntimeService(rig.ctx, {
      presetOverrides: mockOverrides(["--scenario", "default"]),
      ...compressedConfig(),
      sweepIntervalMs: 60_000,
    })
    disposers.push(() => svc.dispose())
    const handle = await svc.openSession({
      providerId: "mock",
      cwd: rig.cwd,
      permissionPolicy: "full_access",
      store: rig.store,
    })
    await svc.sendPrompt(handle.handleId, {
      blocks: [{ type: "text", text: "hi" }],
    })
    // Idle is now past the threshold; a fresh keepalive protects the
    // session across the recency boundary.
    await wait(80)
    expect(svc.keepalive(handle.handleId)).toBe(true)
    svc.sweep()
    expect(svc.pool.getHandle(handle.handleId)).toBeDefined()
    // Past the keepalive recency window (and the idle threshold, which
    // the keepalive refreshed) the next tick reaps.
    await wait(60)
    svc.sweep()
    expect(svc.pool.getHandle(handle.handleId)).toBeUndefined()
    expect(handle.status).toBe("closed")
  })

  it("cancels zombie permission gates on timeout so nothing stays pending", async () => {
    const rig = await buildRig()
    const svc = makeService(rig, mockOverrides(["--scenario", "permission"]), {
      gateTimeoutMs: 80,
    })
    const raisedGateIds: string[] = []
    rig.store.events.subscribe((event) => {
      if (event.type === "gate.raised") {
        const payload = event.payload as { gate?: { id: string } }
        if (payload.gate) raisedGateIds.push(payload.gate.id)
      }
    })
    const handle = await svc.openSession({
      providerId: "mock",
      cwd: rig.cwd,
      permissionPolicy: "ask",
      workspaceId: rig.workspaceId,
      threadId: rig.threadId,
      agentProfileId: rig.agentProfileId,
      store: rig.store,
    })
    const result = await svc.sendPrompt(handle.handleId, {
      blocks: [{ type: "text", text: "write something" }],
    })
    // Nobody resolved: the runtime fell back to reject_once...
    expect(result.text).toBe("permission:reject")
    // ...and cancelled the gate instead of leaving it pending forever.
    expect(raisedGateIds).toHaveLength(1)
    const gate = rig.store.gates.get(raisedGateIds[0] ?? "")
    expect(gate?.status).toBe("cancelled")
    expect(rig.store.gates.listPending(rig.workspaceId)).toHaveLength(0)
    await wait(120)
    svc.sweep()
    expect(svc.pool.getHandle(handle.handleId)).toBeUndefined()
  })

  it("prefers one-shot choices and gates unverifiable edits and unknown intents", () => {
    const options = (
      ["allow_always", "reject_always", "allow_once", "reject_once"] as const
    ).map((kind) => ({ kind, optionId: kind, name: kind }))
    for (const intent of ["other", "switch_mode"] as const) {
      for (const policy of ["readonly", "accept_edits"] as const)
        expect(decideByPolicy(intent, policy, options)).toBeUndefined()
    }
    expect(
      decideByPolicy("edit", "accept_edits", options, {
        cwd: process.cwd(),
        toolCall: {},
      }),
    ).toBeUndefined()
    expect(decideByPolicy("edit", "readonly", options)?.optionId).toBe(
      "reject_once",
    )
    expect(decideByPolicy("read", "accept_edits", options)?.optionId).toBe(
      "allow_once",
    )
    expect(decideByPolicy("read", "full_access", options)?.optionId).toBe(
      "allow_once",
    )
  })

  it("respects an explicit MCP opt-out", () => {
    expect(
      negotiateCapabilities({ mcpCapabilities: false }).supportsMcpAttach,
    ).toBe(false)
  })

  it.each([
    ["antigravity", true],
    ["antigravity", false],
    ["claude-code", true],
    ["codex", true],
    ["opencode", true],
  ] as const)(
    "scopes session metadata to %s (append support %s)",
    async (providerId, supportsAppend) => {
      const rig = await buildRig()
      const log = path.join(rig.homeDir, "session.json")
      const svc = makeService(
        rig,
        {
          [providerId]: mockOverrides([
            "--session-log",
            log,
            "--supports-append",
            String(supportsAppend),
          ]).mock,
        },
        { idleTimeoutMs: 10000 },
      )
      const options = {
        providerId,
        cwd: rig.cwd,
        permissionPolicy: "ask" as const,
        store: rig.store,
        threadId: rig.threadId,
        agentProfileId: rig.agentProfileId,
        instructions: "test instructions",
        instructionPolicyHash: "first",
        mcpServers: [
          { id: "heph-collab", command: "bridge" },
          { id: "other", command: "other" },
        ],
      }
      const eager = providerId === "antigravity"
      const servers = [
        {
          name: "heph-collab",
          ...(eager
            ? { _meta: { antigravity: { forceAllToolsEager: true } } }
            : {}),
        },
        { name: "other" },
      ]
      const first = await svc.openSession(options)
      const read = () => JSON.parse(readFileSync(log, "utf8"))
      expect(read()).toEqual({
        method: "session/new",
        appendMatches: eager && supportsAppend,
        hasMeta: eager && supportsAppend,
        servers,
      })
      const resume = { ...options, resumeSessionId: first.acpSessionId }
      expect((await svc.openSession(resume)).handleId).toBe(first.handleId)
      const replacement = await svc.openSession({
        ...resume,
        instructionPolicyHash: "changed",
      })
      expect(replacement.handleId).not.toBe(first.handleId)
      expect(first.status).toBe("closed")
      expect(read().method).toBe("session/new")
      await svc.openSession({ ...resume, resumeSessionId: "cold-session" })
      expect(read()).toEqual({
        method: "session/load",
        appendMatches: false,
        hasMeta: false,
        servers,
      })
    },
  )

  it("forwards merged mcpServers with or without HTTP transport", async ({
    onTestFinished,
  }) => {
    vi.stubEnv("HEPH_TOKEN", "master-test-token")
    onTestFinished(() => {
      vi.unstubAllEnvs()
    })
    for (const supportsMcp of ["true", "false"] as const) {
      const rig = await buildRig()
      const mcpLog = path.join(rig.homeDir, `mcp-${supportsMcp}.json`)
      const svc = makeService(
        rig,
        mockOverrides(["--supports-mcp", supportsMcp, "--mcp-log", mcpLog]),
      )
      // Registry fallback for this workspace; explicit opts win by id.
      rig.ctx.mcpRegistry.register({
        id: "reg-mcp",
        command: "registry-mcp",
        args: ["--from-registry"],
        workspaceId: rig.workspaceId,
      })
      rig.ctx.mcpRegistry.register({
        id: "zotero",
        command: "zotero-from-registry",
      })
      const handle = await svc.openSession({
        providerId: "mock",
        cwd: rig.cwd,
        permissionPolicy: "full_access",
        workspaceId: rig.workspaceId,
        store: rig.store,
        mcpServers: [
          { id: "zotero", command: "zotero-mcp-override", args: ["-x"] },
          { id: "cluster", command: "cluster-mcp", args: ["--verbose"] },
        ],
      })
      const logged = JSON.parse(readFileSync(mcpLog, "utf8")) as Array<{
        type?: string
        name: string
        command: string
        args?: string[]
      }>
      expect(handle.mcpSkippedCount).toBe(0)
      expect(handle.capabilities.supportsMcpAttach).toBe(true)
      const names = logged.map((spec) => spec.name).sort()
      // Exactly one spec per id: explicit override wins over registry.
      expect(names).toEqual(["cluster", "reg-mcp", "zotero"])
      expect(logged.every((spec) => !("type" in spec))).toBe(true)
      const zotero = logged.find((spec) => spec.name === "zotero")
      expect(zotero?.command).toBe("zotero-mcp-override")
      expect(zotero?.args).toEqual(["-x"])
      const cluster = logged.find((spec) => spec.name === "cluster")
      expect(cluster?.args).toEqual(["--verbose"])
      const regMcp = logged.find((spec) => spec.name === "reg-mcp")
      expect(regMcp?.command).toBe("registry-mcp")
      await svc.dispose()
    }
  })

  it("cancels an in-flight prompt and reports stopReason cancelled", async () => {
    const rig = await buildRig()
    const svc = makeService(
      rig,
      mockOverrides(["--scenario", "slow", "--delay", "4000"]),
    )
    const handle = await svc.openSession({
      providerId: "mock",
      cwd: rig.cwd,
      permissionPolicy: "full_access",
      store: rig.store,
    })
    const promptPromise = svc.sendPrompt(handle.handleId, {
      blocks: [{ type: "text", text: "churn" }],
    })
    await wait(200)
    await svc.cancel(handle.handleId)
    const result = await promptPromise
    expect(result.stopReason).toBe("cancelled")
    await svc.dispose()
  })

  it("tears down a stalled agent that ignores session/cancel after cancelGraceMs", async () => {
    const rig = await buildRig()
    const svc = makeService(
      rig,
      mockOverrides([
        "--scenario",
        "slow",
        "--delay",
        "30000",
        "--ignore-cancel",
        "true",
      ]),
      { cancelGraceMs: 150 },
    )
    const unhandled: unknown[] = []
    const onUnhandled = (reason: unknown) => {
      unhandled.push(reason)
    }
    process.on("unhandledRejection", onUnhandled)
    const handle = await svc.openSession({
      providerId: "mock",
      cwd: rig.cwd,
      permissionPolicy: "full_access",
      store: rig.store,
    })
    const promptPromise = svc.sendPrompt(handle.handleId, {
      blocks: [{ type: "text", text: "hang forever" }],
    })
    await wait(200)
    const cancelAt = Date.now()
    await svc.cancel(handle.handleId)
    try {
      await expect(promptPromise).rejects.toThrow(
        /cancelled after grace timeout|connection closed/i,
      )
    } finally {
      process.off("unhandledRejection", onUnhandled)
    }
    expect(Date.now() - cancelAt).toBeLessThan(2000)
    expect(handle.status).toBe("closed")
    expect(unhandled).toHaveLength(0)
    await svc.dispose()
  })

  async function lifecycleRig() {
    const rig = await buildRig()
    const svc = new AcpRuntimeService(rig.ctx, {
      ...compressedConfig({ gateTimeoutMs: 5000 }),
      presetOverrides: mockOverrides(["--scenario", "background"]),
      acpConcurrency: 1,
      maxBackgroundHoldMs: 100,
      sweepIntervalMs: 60000,
    })
    disposers.push(() => svc.dispose())
    const handle = await svc.openSession({
      providerId: "mock",
      cwd: rig.cwd,
      permissionPolicy: "ask",
      workspaceId: rig.workspaceId,
      threadId: rig.threadId,
      agentProfileId: rig.agentProfileId,
      store: rig.store,
    })
    const prompt = () =>
      svc.sendPrompt(handle.handleId, {
        blocks: [{ type: "text", text: "watch" }],
      })
    const inspect = () => svc.pool.entryFor(handle.handleId)
    return { rig, svc, handle, prompt, inspect }
  }

  it("waits for every concurrent permission gate before restoring running", async () => {
    const { rig, prompt } = await lifecycleRig()
    const status = () =>
      rig.store.memberSessions
        .listByThread(rig.threadId)
        .find((m) => m.agentProfileId === rig.agentProfileId)?.status
    vi.spyOn(AcpSessionConnection.prototype, "runTurn").mockImplementationOnce(
      async function (this: AcpSessionConnection) {
        const requests = ["one", "two"].map((id) =>
          this.decidePermission({
            sessionId: this.acpSessionId,
            options: [{ optionId: "allow", name: "Allow", kind: "allow_once" }],
            toolCall: { toolCallId: id, title: id, kind: "edit" },
          }),
        )
        expect(rig.store.gates.listPending(rig.workspaceId)).toHaveLength(2)
        for (const [i, request] of requests.entries()) {
          const gate = rig.store.gates
            .listPending(rig.workspaceId)
            .find((g) => g.title.endsWith(i === 0 ? "one" : "two"))
          if (!gate) throw new Error("missing gate")
          rig.store.gates.resolve(
            gate.id,
            { outcome: "allow_once", optionId: "allow" },
            "human",
          )
          await request
          expect(status()).toBe(i === 0 ? "waiting_gate" : "running")
        }
        return { text: "", stopReason: "end_turn" }
      },
    )
    await prompt()
  })

  it("correlates provider subagent tool results without creating managed tasks", async () => {
    const { svc, handle, rig } = await lifecycleRig()
    vi.spyOn(AcpSessionConnection.prototype, "runTurn").mockImplementationOnce(
      async function (this: AcpSessionConnection) {
        for (const title of [
          "Agent",
          "Task",
          "invoke_subagent",
          "spawn_subagent",
          "collab_agent",
        ]) {
          const started = this.mapUpdate({
            sessionUpdate: "tool_call",
            toolCallId: title,
            title,
            rawInput: { description: "review" },
          })
          expect(started?.payload).toMatchObject({
            providerSubagent: {
              parentThreadId: rig.threadId,
              parentTurnId: "turn",
              description: "review",
              status: "running",
            },
          })
          const done = this.mapUpdate({
            sessionUpdate: "tool_call_update",
            toolCallId: title,
            status: "completed",
            rawOutput: "ok",
          })
          expect(done?.payload).toMatchObject({
            providerSubagent: { title, status: "completed", summary: "ok" },
          })
        }
        return { text: "", stopReason: "end_turn" }
      },
    )
    await svc.sendPrompt(handle.handleId, {
      turnId: "turn",
      blocks: [{ type: "text", text: "test" }],
    })
    await svc.dispose()
  })
  it("bounds background hold after a failed turn", async () => {
    const { svc, handle, prompt, inspect } = await lifecycleRig()
    vi.spyOn(AcpSessionConnection.prototype, "runTurn").mockImplementationOnce(
      async function (this: AcpSessionConnection) {
        this.mapUpdate({
          sessionUpdate: "tool_call",
          toolCallId: "bg",
          _meta: { background: true },
        })
        throw new Error("turn failed")
      },
    )
    await expect(prompt()).rejects.toThrow("turn failed")
    expect(handle.status).toBe("held")
    const since = inspect().heldSince
    if (since === undefined) throw new Error("missing hold timestamp")
    const clock = vi.spyOn(Date, "now").mockReturnValue(since + 99)
    expect(svc.sweep()).toBe(0)
    clock.mockReturnValue(since + 100)
    expect(svc.sweep()).toBe(1)
  })

  it("clears a previous hold during reuse", async () => {
    const { prompt, inspect, handle } = await lifecycleRig()
    await prompt()
    expect(inspect().heldSince).toBeDefined()
    vi.spyOn(AcpSessionConnection.prototype, "runTurn").mockImplementationOnce(
      async () => {
        expect(handle.status).toBe("running")
        expect(inspect().heldSince).toBeUndefined()
        return { text: "", stopReason: "end_turn" }
      },
    )
    await prompt()
    expect(handle.status).toBe("held")
  })

  it("cancels queued prompts before they reach the CLI", async () => {
    const { svc, handle, prompt } = await lifecycleRig()
    const started = Promise.withResolvers<void>()
    const release = Promise.withResolvers<void>()
    const turns = vi
      .spyOn(AcpSessionConnection.prototype, "runTurn")
      .mockImplementationOnce(async () => {
        started.resolve()
        await release.promise
        return { text: "", stopReason: "cancelled" }
      })
    const first = prompt()
    await started.promise
    const queued = expect(prompt()).rejects.toThrow(/cancelled/)
    await svc.cancel(handle.handleId)
    release.resolve()
    await Promise.all([first, queued])
    expect(turns).toHaveBeenCalledTimes(1)
  })

  it("reads gates once per workspace per sweep and protects every thread on read failure", async () => {
    const rig = await buildRig()
    const svc = makeService(rig, mockOverrides([]), { idleTimeoutMs: 5000 })
    const open = (threadId: string, workspaceId = rig.workspaceId) =>
      svc.openSession({
        providerId: "mock",
        cwd: rig.cwd,
        permissionPolicy: "ask",
        threadId,
        workspaceId,
        store: rig.store,
      })
    const [one, two, other] = await Promise.all([
      open(rig.threadId),
      open("two"),
      open("three", "elsewhere"),
    ])
    svc.pool.stopSweeper()
    vi.spyOn(Date, "now").mockReturnValue(Date.now() + 10000)
    const gates = vi
      .spyOn(rig.store.gates, "listPending")
      .mockImplementation((id) => {
        if (id === rig.workspaceId) throw new Error("busy")
        return []
      })
    expect(svc.sweep()).toBe(1)
    expect(gates).toHaveBeenCalledTimes(2)
    expect(svc.pool.getHandle(other.handleId)).toBeUndefined()
    gates.mockReturnValue([
      {
        id: "gate",
        workspaceId: rig.workspaceId,
        threadId: rig.threadId,
        kind: "permission",
        status: "pending",
        title: "test",
        payload: {},
        createdAt: new Date().toISOString(),
      },
    ])
    expect(svc.sweep()).toBe(1)
    expect(gates).toHaveBeenCalledTimes(3)
    expect(svc.pool.getHandle(two.handleId)).toBeUndefined()
    expect(svc.pool.getHandle(one.handleId)).toBe(one)
    gates.mockReturnValue([])
    expect(svc.sweep()).toBe(1)
  })

  it("protects a queued prompt from sweep and stops it while another thread occupies the lane", async () => {
    const { svc, rig, prompt } = await lifecycleRig()
    const other = await svc.openSession({
      providerId: "mock",
      cwd: rig.cwd,
      permissionPolicy: "ask",
      threadId: "other",
      store: rig.store,
    })
    const started = Promise.withResolvers<void>()
    const release = Promise.withResolvers<void>()
    vi.spyOn(AcpSessionConnection.prototype, "runTurn").mockImplementationOnce(
      async () => {
        started.resolve()
        await release.promise
        return { text: "", stopReason: "end_turn" }
      },
    )
    const first = prompt()
    await started.promise
    const queued = svc.sendPrompt(other.handleId, {
      blocks: [{ type: "text", text: "never sent" }],
    })
    try {
      const clock = vi.spyOn(Date, "now").mockReturnValue(Date.now() + 1000)
      expect(svc.sweep()).toBe(0)
      clock.mockRestore()
      await svc.cancelThread("other")
      await expect(queued).rejects.toThrow(/cancelled/)
      expect(svc.pool.listHandles().map((h) => h.threadId)).toContain(
        rig.threadId,
      )
    } finally {
      release.resolve()
      await Promise.allSettled([first, queued])
    }
  })

  it("stops every held process for the same thread and provider session ID", async () => {
    const { rig, svc, handle, prompt } = await lifecycleRig()
    await prompt()
    const next = await svc.openSession({
      providerId: "mock",
      cwd: rig.cwd,
      permissionPolicy: "ask",
      workspaceId: rig.workspaceId,
      threadId: rig.threadId,
      agentProfileId: rig.agentProfileId,
      store: rig.store,
      resumeSessionId: handle.acpSessionId,
    })
    expect(next.handleId).not.toBe(handle.handleId)
    await svc.sendPrompt(next.handleId, {
      blocks: [{ type: "text", text: "watch" }],
    })
    expect(next.acpSessionId).toBe(handle.acpSessionId)
    expect(svc.listActiveHolds().map((h) => h.handleId)).toEqual([
      handle.handleId,
      next.handleId,
    ])
    await svc.cancelThread(rig.threadId)
    expect(svc.listActiveHolds()).toEqual([])
    expect(svc.pool.listHandles()).toEqual([])
  })

  it("drains background completion before another prompt", async () => {
    const rig = await buildRig()
    const svc = makeService(
      rig,
      mockOverrides(["--scenario", "background-done"]),
      { idleTimeoutMs: 5000 },
    )
    const handle = await svc.openSession({
      providerId: "mock",
      cwd: rig.cwd,
      permissionPolicy: "full_access",
      store: rig.store,
    })
    await svc.sendPrompt(handle.handleId, {
      blocks: [{ type: "text", text: "watch" }],
    })
    expect(handle.status).toBe("held")
    await vi.waitFor(() => expect(handle.status).toBe("connected"))
    expect(svc.pool.entryFor(handle.handleId).backgroundTasks).toBe(0)
    await svc.dispose()
  })

  it("holds the connection at turn end while background work is active", async () => {
    const rig = await buildRig()
    const svc = makeService(rig, mockOverrides(["--scenario", "background"]))
    const handle = await svc.openSession({
      providerId: "mock",
      cwd: rig.cwd,
      permissionPolicy: "full_access",
      workspaceId: rig.workspaceId,
      threadId: rig.threadId,
      agentProfileId: rig.agentProfileId,
      store: rig.store,
    })
    const counts: number[] = []
    rig.store.events.subscribe((event) => {
      if (event.type === "acp.hold_changed")
        counts.push(event.payload.hold.backgroundTaskCount)
    })
    const result = await svc.sendPrompt(handle.handleId, {
      blocks: [{ type: "text", text: "watch something" }],
    })
    expect(result.stopReason).toBe("end_turn")
    expect(svc.pool.listActiveHolds()).toMatchObject([
      { handleId: handle.handleId, backgroundTaskCount: 1 },
    ])
    // Turn-End Hold: background work outlives the turn.
    expect(handle.status).toBe("held")
    expect(svc.pool.entryFor(handle.handleId).backgroundTasks).toBe(1)
    await wait(80)
    svc.sweep()
    // Held with fresh background work: NOT reaped.
    expect(svc.pool.getHandle(handle.handleId)).toBeDefined()
    // The foreground must adopt the pending read without losing the
    // next turn's first update or stop marker.
    const next = await svc.sendPrompt(handle.handleId, {
      blocks: [{ type: "text", text: "watch again" }],
    })
    expect(next.text).toBe("spawned background work")
    expect(handle.status).toBe("held")
    await svc.dispose()
    expect(svc.pool.listActiveHolds()).toEqual([])
    expect(counts).toEqual([1, 0, 1, 0])
  })

  it.each([
    ["shot.jpg", "89504e470d0a1a0a", "image/png"],
    ["shot", "ffd8ff", "image/jpeg"],
    ["shot", "47494638", "image/gif"],
    ["shot", "524946460000000057454250", "image/webp"],
    ["shot.JPEG", "00", "image/jpeg"],
    ["shot.bin", "00", "application/octet-stream"],
  ])("hydrates %s with signature %s as %s", (name, hex, expected) => {
    const root = tmpDir("acp-image-")
    const file = path.join(root, name)
    writeFileSync(file, Buffer.from(hex, "hex"))
    const image = { type: "image" as const, uri: `file://${file}` }
    const blocks = hydratePromptBlocks(
      [image, { ...image, mimeType: "application/octet-stream" }],
      root,
    )
    expect(blocks.map((block) => block.mimeType)).toEqual([expected, expected])
  })

  it("hydrates file:// image blocks from the attachments root and rejects escapes", async () => {
    const rig = await buildRig()
    const svc = makeService(rig, mockOverrides(["--scenario", "default"]))
    const image = Buffer.from("fake-png-bytes")
    const imagePath = path.join(rig.attachmentsDir, "shot.png")
    writeFileSync(imagePath, image)
    const handle = await svc.openSession({
      providerId: "mock",
      cwd: rig.cwd,
      permissionPolicy: "full_access",
      store: rig.store,
    })
    const result = await svc.sendPrompt(handle.handleId, {
      blocks: [
        { type: "text", text: "see attachment" },
        {
          type: "image",
          uri: `file://${imagePath}`,
          mimeType: "image/png",
        },
      ],
    })
    expect(result.text).toContain(
      `image:image/png:${image.toString("base64").length}`,
    )
    // Path escapes are rejected BEFORE any read.
    await expect(
      svc.sendPrompt(handle.handleId, {
        blocks: [
          {
            type: "image",
            uri: "file:///etc/passwd",
            mimeType: "text/plain",
          },
        ],
      }),
    ).rejects.toThrow(/escapes the attachments root|ENOENT/)
    await expect(
      svc.sendPrompt(handle.handleId, {
        blocks: [
          {
            type: "image",
            uri: `file://${rig.attachmentsDir}/../outside-secret.txt`,
            mimeType: "text/plain",
          },
        ],
      }),
    ).rejects.toThrow(/escapes the attachments root|ENOENT/)
    await svc.dispose()
  })

  it("rejects cleanly when the agent dies mid-turn, with no unhandled rejection", async () => {
    const rig = await buildRig()
    const svc = makeService(rig, {
      ...mockOverrides(["--scenario", "crash"]),
      "mock-ok": {
        command: process.execPath,
        args: [FIXTURE, "--scenario", "default"],
      },
    })
    const unhandled: unknown[] = []
    const onUnhandled = (reason: unknown) => {
      unhandled.push(reason)
    }
    process.on("unhandledRejection", onUnhandled)
    const handle = await svc.openSession({
      providerId: "mock",
      cwd: rig.cwd,
      permissionPolicy: "full_access",
      store: rig.store,
    })
    try {
      await expect(
        svc.sendPrompt(handle.handleId, {
          blocks: [{ type: "text", text: "die" }],
        }),
      ).rejects.toThrow(/connection closed/i)
    } finally {
      process.off("unhandledRejection", onUnhandled)
    }
    expect(unhandled).toHaveLength(0)
    // The dead session is reapable immediately...
    svc.sweep()
    expect(svc.pool.getHandle(handle.handleId)).toBeUndefined()
    // ...and the lane slot was freed: a fresh session completes normally.
    const second = await svc.openSession({
      providerId: "mock-ok",
      cwd: rig.cwd,
      permissionPolicy: "full_access",
      store: rig.store,
    })
    const result = await svc.sendPrompt(second.handleId, {
      blocks: [{ type: "text", text: "hi" }],
    })
    expect(result.text).toContain("hello from mock")
    await svc.dispose()
  })

  it("sends text-only prompts on a fresh daemon before the attachments root exists", async () => {
    const rig = await buildRig({ skipAttachmentsDir: true })
    const svc = makeService(rig, mockOverrides(["--scenario", "default"]))
    const handle = await svc.openSession({
      providerId: "mock",
      cwd: rig.cwd,
      permissionPolicy: "full_access",
      store: rig.store,
    })
    const result = await svc.sendPrompt(handle.handleId, {
      blocks: [{ type: "text", text: "plain text" }],
    })
    expect(result.text).toContain("hello from mock")
    // An image block WITH the root still missing rejects clearly.
    await expect(
      svc.sendPrompt(handle.handleId, {
        blocks: [
          {
            type: "image",
            uri: `file://${rig.attachmentsDir}/nope.png`,
            mimeType: "image/png",
          },
        ],
      }),
    ).rejects.toThrow(/does not exist yet/)
    // Sibling-prefix and symlink escapes reject BEFORE any read: create
    // the root, an evil sibling sharing its prefix, and a symlink into it.
    mkdirSync(rig.attachmentsDir, { recursive: true })
    const evilDir = `${rig.attachmentsDir}-evil`
    mkdirSync(evilDir, { recursive: true })
    const secret = path.join(evilDir, "secret.txt")
    writeFileSync(secret, "top-secret")
    symlinkSync(secret, path.join(rig.attachmentsDir, "evil.png"))
    await expect(
      svc.sendPrompt(handle.handleId, {
        blocks: [
          {
            type: "image",
            uri: `file://${rig.attachmentsDir}/evil.png`,
            mimeType: "image/png",
          },
        ],
      }),
    ).rejects.toThrow(/escapes the attachments root/)
    await svc.dispose()
  })

  it("mounts via ctx.plugin and serves sessions from ctx.acp", async () => {
    const store = openStore(":memory:")
    const homeDir = tmpDir("heph-acp-home-")
    const ctx = createHostContext({
      store,
      profile: "headless",
      homeDir,
    }) as HostContext
    disposers.push(async () => {
      await ctx.dispose()
    })
    await ctx.plugin(AcpRuntimeService, {
      presetOverrides: mockOverrides(["--scenario", "default"]),
      ...compressedConfig(),
    })
    await ctx.start()
    expect(ctx.acp).toBeInstanceOf(AcpRuntimeService)
    const handle = await ctx.acp.openSession({
      providerId: "mock",
      cwd: homeDir,
      permissionPolicy: "full_access",
      store,
    })
    const result = await ctx.acp.sendPrompt(handle.handleId, {
      blocks: [{ type: "text", text: "hi" }],
    })
    expect(result.text).toContain("hello from mock")
    await ctx.acp.dispose()
  })

  it("registers the keepalive RPC and rejects unknown handles", async () => {
    const rig = await buildRig()
    const svc = makeService(rig, mockOverrides(["--scenario", "default"]))
    expect(rig.ctx.rpc.has("acp.session.keepalive")).toBe(true)
    const ok = await rig.ctx.rpc.dispatch("acp.session.keepalive", {
      handleId: "nope",
    })
    expect(ok).toEqual({ ok: false })
    void svc
  })

  it("installs the package that provides the Pi ACP binary", () => {
    expect(NATIVE_CONFIG_SPECS.pi?.install.packageSpec).toBe("pi-acp")
  })

  it("installs locally with an enriched PATH and prefers user binaries on subsequent probes", async () => {
    const rig = await buildRig()
    // Avoid collisions with a real Pi installation on the developer's machine.
    const command = "heph-test-pi-acp"
    makeService(rig, { pi: { command, args: [] } })
    const tools = path.join(rig.homeDir, "tools")
    const managedBin = path.join(tools, "node_modules", ".bin")
    const userBin = tmpDir("heph-acp-bin-")
    const log = path.join(userBin, "npm.log")
    writeFileSync(
      path.join(userBin, "npm"),
      `#!/bin/sh
set -eu
printf '%s\\n' "$PATH" "$@" > "$0.log"
[ "$2" = --prefix ] && [ -d "$3" ] || exit 1
bin="$3/node_modules/.bin"
/bin/mkdir -p "$bin"
/bin/ln -s /bin/sh "$bin/${command}"
`,
      { mode: 0o755 },
    )
    vi.stubEnv("PATH", userBin)
    try {
      const result = await rig.ctx.rpc.dispatch("acp.installAgent", {
        id: "pi",
      })
      const [childPath, ...args] = readFileSync(log, "utf8")
        .trimEnd()
        .split("\n")
      expect(args).toEqual([
        "install",
        "--prefix",
        tools,
        "--no-audit",
        "--no-fund",
        "pi-acp",
      ])
      const dirs = extraBinaryDirs(rig.homeDir)
      expect(dirs.at(-1)).toBe(managedBin)
      expect(childPath?.split(path.delimiter)).toEqual(
        expect.arrayContaining([userBin, ...dirs]),
      )
      expect(result).toMatchObject({
        installDir: tools,
        probe: {
          available: true,
          resolvedPath: path.join(managedBin, command),
        },
      })
      const userCommand = path.join(userBin, command)
      symlinkSync("/bin/sh", userCommand)
      expect(await rig.ctx.rpc.dispatch("acp.probePresets", {})).toContainEqual(
        expect.objectContaining({ id: "pi", resolvedPath: userCommand }),
      )
    } finally {
      vi.unstubAllEnvs()
    }
  })

  it("probePresets reports binary, npx (without executing npx), and missing, and registers acp.probePresets", async () => {
    const binDir = tmpDir("heph-acp-bin-")
    const npxMarker = path.join(binDir, "npx-was-executed")
    const fakeBin = path.join(binDir, "opencode")
    const fakeNpx = path.join(binDir, "npx")
    writeFileSync(fakeBin, "#!/bin/sh\nexit 0\n")
    chmodSync(fakeBin, 0o755)
    writeFileSync(fakeNpx, `#!/bin/sh\ntouch "${npxMarker}"\nexit 99\n`)
    chmodSync(fakeNpx, 0o755)

    const originalPath = process.env.PATH
    try {
      process.env.PATH = `${binDir}${path.delimiter}/usr/bin${path.delimiter}/bin`
      const results = await probePresets(
        {
          pi: { command: process.execPath, args: ["--version"] },
          antigravity: { command: path.join(binDir, "does-not-exist") },
        },
        { extraDirs: [] },
      )
      const byId = new Map(results.map((entry) => [entry.id, entry]))

      expect(byId.get("opencode")).toMatchObject({
        id: "opencode",
        label: "OpenCode",
        available: true,
        channel: "binary",
        command: "opencode",
      })
      expect(byId.get("pi")).toMatchObject({
        id: "pi",
        label: "Pi",
        available: true,
        channel: "binary",
        command: process.execPath,
      })
      expect(byId.get("claude-code")).toMatchObject({
        id: "claude-code",
        label: "Claude Code",
        available: true,
        channel: "npx",
        command: "npx",
      })
      expect(byId.get("antigravity")).toMatchObject({
        id: "antigravity",
        label: "Antigravity",
        available: false,
        channel: "missing",
      })
      // Never execute npx during probing.
      expect(existsSync(npxMarker)).toBe(false)

      // RPC exposes the configured presetOverrides probe results.
      const rig = await buildRig()
      const svc = makeService(rig, {
        pi: { command: process.execPath, args: ["--version"] },
      })
      expect(rig.ctx.rpc.has("acp.probePresets")).toBe(true)
      const rpcResults = (await rig.ctx.rpc.dispatch(
        "acp.probePresets",
        {},
      )) as Array<{
        id: string
        available: boolean
        channel: string
        command?: string
      }>
      expect(rpcResults.find((entry) => entry.id === "pi")).toMatchObject({
        id: "pi",
        available: true,
        channel: "binary",
        command: process.execPath,
      })
      void svc
    } finally {
      process.env.PATH = originalPath
    }

    const missingOverrides = Object.fromEntries(
      BUILT_IN_PRESETS.map((preset) => [
        preset.id,
        { command: path.join(binDir, `missing-${preset.id}`) },
      ]),
    )
    const missing = await probePresets(missingOverrides, { extraDirs: [] })
    expect(
      missing.every((entry) => !entry.available && entry.channel === "missing"),
    ).toBe(true)
  })

  it("updates built-in ACP presets to official package and CLI names", () => {
    const byId = new Map(BUILT_IN_PRESETS.map((preset) => [preset.id, preset]))
    expect(byId.get("claude-code")?.channels).toEqual([
      { kind: "binary", command: "claude-agent-acp", args: [] },
      { kind: "binary", command: "claude-code-acp", args: [] },
      {
        kind: "npx",
        command: "npx",
        args: ["-y"],
        packageSpec: "@agentclientprotocol/claude-agent-acp",
      },
    ])
    expect(byId.get("codex")?.channels).toEqual([
      { kind: "binary", command: "codex-acp", args: [] },
      {
        kind: "npx",
        command: "npx",
        args: ["-y"],
        packageSpec: "@agentclientprotocol/codex-acp",
      },
    ])
    expect(byId.get("antigravity")?.channels).toEqual([
      { kind: "binary", command: "agy", args: ["acp"] },
      { kind: "binary", command: "antigravity-acp", args: [] },
    ])
  })

  it("resolveExecutablePath skips directories and requires executable files", async () => {
    const dirOne = tmpDir("heph-acp-exec-1-")
    const dirTwo = tmpDir("heph-acp-exec-2-")
    const dirEntry = path.join(dirOne, "fake-cli")
    const nonExecFile = path.join(dirOne, "noexec-cli")
    const realExec = path.join(dirTwo, "fake-cli")
    mkdirSync(dirEntry)
    chmodSync(dirEntry, 0o755)
    writeFileSync(nonExecFile, "#!/bin/sh\nexit 0\n")
    chmodSync(nonExecFile, 0o644)
    writeFileSync(realExec, "#!/bin/sh\nexit 0\n")
    chmodSync(realExec, 0o755)

    const originalPath = process.env.PATH
    try {
      process.env.PATH = `${dirOne}${path.delimiter}${dirTwo}`
      expect(await resolveExecutablePath("fake-cli")).toBe(realExec)
      expect(await resolveExecutablePath(dirEntry)).toBeNull()
      expect(await resolveExecutablePath("noexec-cli")).toBeNull()
      expect(await resolveExecutablePath(nonExecFile)).toBeNull()
      process.env.PATH = ""
      expect(await resolveExecutablePath("fake-cli", [dirTwo])).toBe(realExec)
      expect(await resolveExecutablePath("fake-cli", [])).toBeNull()
    } finally {
      process.env.PATH = originalPath
    }
  })

  it("extractSessionMetaFromNewSession parses flat and grouped configOptions, modes, models, and commands", () => {
    const meta = extractSessionMetaFromNewSession(
      "claude-code",
      {
        configOptions: [
          {
            id: "effort",
            name: "Effort",
            category: "thought_level",
            type: "select",
            currentValue: "medium",
            options: [
              { value: "low", name: "Low" },
              { value: "medium", name: "Medium", description: "Balanced" },
            ],
          },
          {
            id: "model",
            name: "Model",
            category: "model",
            type: "select",
            currentValue: "claude-sonnet",
            options: [
              {
                group: "fast",
                name: "Fast",
                options: [{ value: "claude-haiku", name: "Haiku" }],
              },
              {
                group: "smart",
                name: "Smart",
                options: [
                  {
                    value: "claude-sonnet",
                    name: "Sonnet",
                    description: "General",
                  },
                ],
              },
            ],
          },
          { name: "invalid-missing-id" },
        ],
        modes: {
          currentModeId: "code",
          availableModes: [
            { id: "code", name: "Code" },
            { id: "plan", name: "Plan", description: "Read-only planning" },
            { id: 42, name: "Invalid" },
          ],
        },
        models: {
          currentModelId: "claude-sonnet",
          availableModels: [
            { modelId: "claude-sonnet", name: "Sonnet" },
            { modelId: "missing-name" },
          ],
        },
        availableCommands: [
          {
            name: "review",
            description: "Review diff",
            input: { hint: "<path>" },
          },
          { description: "missing-name" },
        ],
      },
      "acp_1234",
      "sess_1",
    )

    expect(meta).toEqual({
      providerId: "claude-code",
      handleId: "acp_1234",
      acpSessionId: "sess_1",
      configOptions: [
        {
          id: "effort",
          name: "Effort",
          category: "thought_level",
          type: "select",
          currentValue: "medium",
          options: [
            { value: "low", name: "Low" },
            { value: "medium", name: "Medium", description: "Balanced" },
          ],
        },
        {
          id: "model",
          name: "Model",
          category: "model",
          type: "select",
          currentValue: "claude-sonnet",
          options: [
            { value: "claude-haiku", name: "Haiku" },
            {
              value: "claude-sonnet",
              name: "Sonnet",
              description: "General",
            },
          ],
        },
      ],
      modes: {
        currentModeId: "code",
        availableModes: [
          { id: "code", name: "Code" },
          { id: "plan", name: "Plan", description: "Read-only planning" },
        ],
      },
      models: {
        currentModelId: "claude-sonnet",
        availableModels: [{ modelId: "claude-sonnet", name: "Sonnet" }],
      },
      availableCommands: [
        { name: "review", description: "Review diff", inputHint: "<path>" },
      ],
    })
  })

  it("extracts tokenUsage, resets textParts across turns, ignores meta updates in TurnEvents, and persists/replays session config", async () => {
    const rig = await buildRig()
    const scriptDir = tmpDir("heph-acp-meta-mock-")
    const scriptPath = path.join(scriptDir, "meta-agent.mjs")
    const configLog = path.join(scriptDir, "config-log.jsonl")
    writeFileSync(
      scriptPath,
      [
        'import { appendFileSync } from "node:fs"',
        'import readline from "node:readline"',
        "const logPath = process.argv[2]",
        'const sessionId = "meta-session-1"',
        "let turnCount = 0",
        'let effort = "low"',
        'let model = "claude-sonnet"',
        "const configOptions = () => [",
        "  {",
        '    id: "effort",',
        '    name: "Effort",',
        '    category: "thought_level",',
        '    type: "select",',
        "    currentValue: effort,",
        "    options: [",
        '      { value: "low", name: "Low" },',
        '      { value: "high", name: "High" },',
        "    ],",
        "  },",
        "  {",
        '    id: "model",',
        '    name: "Model",',
        '    category: "model",',
        '    type: "select",',
        "    currentValue: model,",
        "    options: [",
        '      { group: "g1", name: "Default", options: [',
        '        { value: "claude-haiku", name: "Haiku" },',
        '        { value: "claude-sonnet", name: "Sonnet" },',
        "      ]},",
        "    ],",
        "  },",
        "]",
        'const write = (msg) => process.stdout.write(JSON.stringify(msg) + "\\n")',
        'const respond = (id, result) => write({ jsonrpc: "2.0", id, result })',
        'const notify = (method, params) => write({ jsonrpc: "2.0", method, params })',
        "const rl = readline.createInterface({ input: process.stdin })",
        'rl.on("line", (line) => {',
        "  if (!line.trim()) return",
        "  const msg = JSON.parse(line)",
        "  switch (msg.method) {",
        '    case "initialize":',
        "      respond(msg.id, { protocolVersion: 1, agentCapabilities: {}, authMethods: [] })",
        "      break",
        '    case "session/new":',
        "      respond(msg.id, {",
        "        sessionId,",
        "        configOptions: configOptions(),",
        "        modes: {",
        '          currentModeId: "code",',
        "          availableModes: [",
        '            { id: "code", name: "Code" },',
        '            { id: "plan", name: "Plan" },',
        "          ],",
        "        },",
        "        models: {",
        "          currentModelId: model,",
        "          availableModels: [",
        '            { modelId: "claude-sonnet", name: "Sonnet" },',
        '            { modelId: "claude-haiku", name: "Haiku" },',
        "          ],",
        "        },",
        "        availableCommands: [",
        '          { name: "review", description: "Review diff", input: { hint: "<file>" } },',
        "        ],",
        "      })",
        "      break",
        '    case "session/set_config_option":',
        '      appendFileSync(logPath, JSON.stringify({ method: msg.method, params: msg.params }) + "\\n")',
        '      if (msg.params?.configId === "effort") effort = msg.params.value',
        '      if (msg.params?.configId === "model") model = msg.params.value',
        "      respond(msg.id, { configOptions: configOptions() })",
        "      break",
        '    case "session/set_mode":',
        '      appendFileSync(logPath, JSON.stringify({ method: msg.method, params: msg.params }) + "\\n")',
        "      respond(msg.id, {})",
        "      break",
        '    case "session/set_model":',
        '      appendFileSync(logPath, JSON.stringify({ method: msg.method, params: msg.params }) + "\\n")',
        '      if (typeof msg.params?.modelId === "string") model = msg.params.modelId',
        "      respond(msg.id, {})",
        "      break",
        '    case "session/prompt": {',
        "      turnCount += 1",
        "      if (turnCount === 1) {",
        '        notify("session/update", {',
        "          sessionId,",
        "          update: {",
        '            sessionUpdate: "available_commands_update",',
        '            availableCommands: [{ name: "compact", description: "Compact", input: { hint: "<scope>" } }],',
        "          },",
        "        })",
        '        notify("session/update", {',
        "          sessionId,",
        "          update: {",
        '            sessionUpdate: "current_mode_update",',
        '            currentModeId: "plan",',
        "          },",
        "        })",
        '        notify("session/update", {',
        "          sessionId,",
        "          update: {",
        '            sessionUpdate: "config_option_update",',
        "            configOptions: configOptions(),",
        "          },",
        "        })",
        '        notify("session/update", {',
        "          sessionId,",
        "          update: {",
        '            sessionUpdate: "agent_message_chunk",',
        '            content: { type: "text", text: "first-turn" },',
        "          },",
        "        })",
        '        respond(msg.id, { stopReason: "end_turn", usage: { inputTokens: 12.4, outputTokens: 34.6, cachedReadTokens: 5, cachedWriteTokens: 0, totalTokens: 47 } })',
        "      } else {",
        '        notify("session/update", {',
        "          sessionId,",
        "          update: {",
        '            sessionUpdate: "agent_message_chunk",',
        '            content: { type: "text", text: "second-turn" },',
        "          },",
        "        })",
        '        respond(msg.id, { stopReason: "end_turn", usage: { input_tokens: 56, output_tokens: 78, cache_read_tokens: 12, cache_write_tokens: 3, model_id: "reported-model" } })',
        "      }",
        "      break",
        "    }",
        "    default:",
        "      if (msg.id !== undefined) respond(msg.id, {})",
        "  }",
        "})",
      ].join("\n"),
    )

    const metaAgent = rig.store.agents.create({
      workspaceId: rig.workspaceId,
      name: "meta-agent",
      providerId: "mock-meta",
      permissionPolicy: "full_access",
    })
    const svc = makeService(rig, {
      "mock-meta": { command: process.execPath, args: [scriptPath, configLog] },
    })

    expect(rig.ctx.rpc.has("acp.getSessionMeta")).toBe(true)
    expect(rig.ctx.rpc.has("acp.setSessionConfig")).toBe(true)

    expect(
      await svc.getSessionMeta({
        threadId: rig.threadId,
        agentProfileId: metaAgent.id,
      }),
    ).toBeNull()

    const hydrated = await svc.getSessionMeta({
      threadId: rig.threadId,
      agentProfileId: metaAgent.id,
      hydrate: true,
    })
    expect(hydrated?.handleId).toBeUndefined()
    expect(hydrated?.acpSessionId).toBeUndefined()
    expect(hydrated?.modes?.currentModeId).toBe("code")
    expect(hydrated?.models?.currentModelId).toBe("claude-sonnet")
    expect(hydrated?.availableCommands).toEqual([
      { name: "review", description: "Review diff", inputHint: "<file>" },
    ])

    const updated = await svc.setSessionConfig({
      threadId: rig.threadId,
      agentProfileId: metaAgent.id,
      modeId: "plan",
      modelId: "claude-haiku",
      configId: "effort",
      value: "high",
    })
    expect(updated?.modes?.currentModeId).toBe("plan")
    expect(updated?.models?.currentModelId).toBe("claude-haiku")
    expect(
      updated?.configOptions.find((opt) => opt.id === "effort")?.currentValue,
    ).toBe("high")
    expect(
      updated?.configOptions.find((opt) => opt.id === "model")?.currentValue,
    ).toBe("claude-haiku")

    const handle = await svc.openSession({
      providerId: "mock-meta",
      cwd: rig.cwd,
      permissionPolicy: "full_access",
      workspaceId: rig.workspaceId,
      threadId: rig.threadId,
      agentProfileId: metaAgent.id,
      store: rig.store,
    })
    const logged = readFileSync(configLog, "utf8")
      .trim()
      .split("\n")
      .map(
        (line) =>
          JSON.parse(line) as {
            method: string
            params: Record<string, unknown>
          },
      )
    expect(logged).toEqual([
      {
        method: "session/set_mode",
        params: { sessionId: "meta-session-1", modeId: "plan" },
      },
      {
        method: "session/set_model",
        params: { sessionId: "meta-session-1", modelId: "claude-haiku" },
      },
      {
        method: "session/set_config_option",
        params: {
          sessionId: "meta-session-1",
          configId: "effort",
          value: "high",
        },
      },
    ])

    const events1: TurnEventInput[] = []
    const result1 = await svc.sendPrompt(handle.handleId, {
      blocks: [{ type: "text", text: "one" }],
      onEvent: (ev) => events1.push(ev),
    })
    expect(result1.text).toBe("first-turn")
    expect(result1.tokenUsage).toEqual({
      inputTokens: 12,
      outputTokens: 35,
      cacheReadTokens: 5,
      cacheWriteTokens: 0,
      totalTokens: 47,
      modelId: "claude-haiku",
    })
    expect(events1.every((ev) => ev.kind === "text_delta")).toBe(true)

    const afterTurn1 = await svc.getSessionMeta({
      threadId: rig.threadId,
      agentProfileId: metaAgent.id,
    })
    expect(afterTurn1?.availableCommands).toEqual([
      { name: "compact", description: "Compact", inputHint: "<scope>" },
    ])
    expect(afterTurn1?.modes?.currentModeId).toBe("plan")
    expect(
      afterTurn1?.configOptions.find((opt) => opt.id === "effort")
        ?.currentValue,
    ).toBe("high")

    const result2 = await svc.sendPrompt(handle.handleId, {
      blocks: [{ type: "text", text: "two" }],
    })
    expect(result2.text).toBe("second-turn")
    expect(result2.tokenUsage).toEqual({
      inputTokens: 56,
      outputTokens: 78,
      cacheReadTokens: 12,
      cacheWriteTokens: 3,
      modelId: "reported-model",
    })
    await svc.dispose()
  })

  it("propagates live setSessionConfig errors without poisoning prefs, keeps live mode updates authoritative, and reconciles model config", async () => {
    const rig = await buildRig()
    const scriptDir = tmpDir("heph-acp-review-fix-")
    const scriptPath = path.join(scriptDir, "review-fix-agent.mjs")
    const configLog = path.join(scriptDir, "config-log.jsonl")
    writeFileSync(
      scriptPath,
      [
        'import { appendFileSync } from "node:fs"',
        'import readline from "node:readline"',
        "const logPath = process.argv[2]",
        'const sessionId = "review-session-1"',
        'let model = "claude-sonnet"',
        "const configOptions = () => [",
        "  {",
        '    id: "model",',
        '    name: "Model",',
        '    category: "model",',
        '    type: "select",',
        "    currentValue: model,",
        "    options: [",
        '      { value: "claude-sonnet", name: "Sonnet" },',
        '      { value: "claude-haiku", name: "Haiku" },',
        '      { value: "claude-opus", name: "Opus" },',
        "    ],",
        "  },",
        "]",
        'const write = (msg) => process.stdout.write(JSON.stringify(msg) + "\\n")',
        'const respond = (id, result) => write({ jsonrpc: "2.0", id, result })',
        'const respondError = (id, message) => write({ jsonrpc: "2.0", id, error: { code: -32000, message } })',
        'const notify = (method, params) => write({ jsonrpc: "2.0", method, params })',
        "const rl = readline.createInterface({ input: process.stdin })",
        'rl.on("line", (line) => {',
        "  if (!line.trim()) return",
        "  const msg = JSON.parse(line)",
        "  switch (msg.method) {",
        '    case "initialize":',
        "      respond(msg.id, { protocolVersion: 1, agentCapabilities: {}, authMethods: [] })",
        "      break",
        '    case "session/new":',
        "      respond(msg.id, {",
        "        sessionId,",
        "        configOptions: configOptions(),",
        "        modes: {",
        '          currentModeId: "code",',
        "          availableModes: [",
        '            { id: "code", name: "Code" },',
        '            { id: "plan", name: "Plan" },',
        '            { id: "architect", name: "Architect" },',
        "          ],",
        "        },",
        "        models: {",
        "          currentModelId: model,",
        "          availableModels: [",
        '            { modelId: "claude-sonnet", name: "Sonnet" },',
        '            { modelId: "claude-haiku", name: "Haiku" },',
        '            { modelId: "claude-opus", name: "Opus" },',
        "          ],",
        "        },",
        "        availableCommands: [],",
        "      })",
        "      break",
        '    case "session/set_config_option":',
        '      appendFileSync(logPath, JSON.stringify({ method: msg.method, params: msg.params }) + "\\n")',
        '      if (msg.params?.configId === "model") model = msg.params.value',
        "      respond(msg.id, { configOptions: configOptions() })",
        "      break",
        '    case "session/set_mode":',
        '      appendFileSync(logPath, JSON.stringify({ method: msg.method, params: msg.params }) + "\\n")',
        "      respond(msg.id, {})",
        "      break",
        '    case "session/set_model":',
        '      appendFileSync(logPath, JSON.stringify({ method: msg.method, params: msg.params }) + "\\n")',
        '      if (msg.params?.modelId === "bad-model") {',
        '        respondError(msg.id, "unsupported model")',
        "        break",
        "      }",
        '      if (typeof msg.params?.modelId === "string") model = msg.params.modelId',
        "      respond(msg.id, {})",
        "      break",
        '    case "session/prompt":',
        '      notify("session/update", {',
        "        sessionId,",
        "        update: {",
        '          sessionUpdate: "current_mode_update",',
        '          currentModeId: "architect",',
        "        },",
        "      })",
        '      respond(msg.id, { stopReason: "end_turn" })',
        "      break",
        "    default:",
        "      if (msg.id !== undefined) respond(msg.id, {})",
        "  }",
        "})",
      ].join("\n"),
    )

    const agent = rig.store.agents.create({
      workspaceId: rig.workspaceId,
      name: "review-agent",
      providerId: "mock-review",
      permissionPolicy: "full_access",
    })
    const svc = makeService(rig, {
      "mock-review": {
        command: process.execPath,
        args: [scriptPath, configLog],
      },
    })

    await expect(
      svc.setSessionConfig({
        threadId: "missing-thread",
        agentProfileId: agent.id,
        modeId: "plan",
      }),
    ).rejects.toThrow(/unknown thread/i)
    await expect(
      svc.setSessionConfig({
        threadId: rig.threadId,
        agentProfileId: "missing-agent",
        modeId: "plan",
      }),
    ).rejects.toThrow(/unknown agent profile/i)

    // Hydrate offline meta, then reconcile model via configId -> modelId.
    const hydrated = await svc.getSessionMeta({
      threadId: rig.threadId,
      agentProfileId: agent.id,
      hydrate: true,
    })
    expect(hydrated?.models?.currentModelId).toBe("claude-sonnet")

    const viaConfigOption = await svc.setSessionConfig({
      threadId: rig.threadId,
      agentProfileId: agent.id,
      configId: "model",
      value: "claude-haiku",
    })
    expect(viaConfigOption?.models?.currentModelId).toBe("claude-haiku")
    expect(
      viaConfigOption?.configOptions.find((opt) => opt.id === "model")
        ?.currentValue,
    ).toBe("claude-haiku")

    const viaModelId = await svc.setSessionConfig({
      threadId: rig.threadId,
      agentProfileId: agent.id,
      modelId: "claude-opus",
    })
    expect(viaModelId?.models?.currentModelId).toBe("claude-opus")
    expect(
      viaModelId?.configOptions.find((opt) => opt.id === "model")?.currentValue,
    ).toBe("claude-opus")

    // Open a live session: stale configOptions["model"] must have been cleared
    // so only claude-opus is replayed.
    const handle = await svc.openSession({
      providerId: "mock-review",
      cwd: rig.cwd,
      permissionPolicy: "full_access",
      workspaceId: rig.workspaceId,
      threadId: rig.threadId,
      agentProfileId: agent.id,
      store: rig.store,
    })
    const replayLog = readFileSync(configLog, "utf8")
      .trim()
      .split("\n")
      .map(
        (line) =>
          JSON.parse(line) as {
            method: string
            params: Record<string, unknown>
          },
      )
    expect(replayLog).toEqual([
      {
        method: "session/set_model",
        params: { sessionId: "review-session-1", modelId: "claude-opus" },
      },
    ])

    // Partial failure on live patch: modeId succeeds (flushed via onMetaChange),
    // modelId rejects (error propagated, prefs not poisoned with bad-model).
    await expect(
      svc.setSessionConfig({
        threadId: rig.threadId,
        agentProfileId: agent.id,
        modeId: "plan",
        modelId: "bad-model",
      }),
    ).rejects.toThrow(/unsupported model/i)

    const afterFailure = await svc.getSessionMeta({
      threadId: rig.threadId,
      agentProfileId: agent.id,
    })
    expect(afterFailure?.modes?.currentModeId).toBe("plan")
    expect(afterFailure?.models?.currentModelId).toBe("claude-opus")

    // Agent-initiated current_mode_update on live session is authoritative
    // (must not be overwritten by saved prefs.modeId).
    await svc.setSessionConfig({
      threadId: rig.threadId,
      agentProfileId: agent.id,
      modeId: "plan",
    })
    await svc.sendPrompt(handle.handleId, {
      blocks: [{ type: "text", text: "switch mode" }],
    })
    const afterAgentUpdate = await svc.getSessionMeta({
      threadId: rig.threadId,
      agentProfileId: agent.id,
    })
    expect(afterAgentUpdate?.modes?.currentModeId).toBe("architect")

    // Closing the live session keeps unpoisoned prefs (still claude-opus).
    await svc.pool.close(handle.handleId)
    const afterClose = await svc.getSessionMeta({
      threadId: rig.threadId,
      agentProfileId: agent.id,
    })
    expect(afterClose?.models?.currentModelId).toBe("claude-opus")
    await svc.dispose()
  })

  it("kills a hung session/load and allows a fresh session", async () => {
    const rig = await buildRig()
    const script = path.join(rig.cwd, "hung.mjs")
    const pidFile = path.join(rig.cwd, "hung.pid")
    writeFileSync(
      script,
      `import { writeFileSync } from "node:fs"
import readline from "node:readline"
readline.createInterface({ input: process.stdin }).on("line", (line) => {
  const { method, id } = JSON.parse(line)
  if (method === "session/load") {
    process.on("SIGTERM", () => {})
    setInterval(() => {}, 1000)
    writeFileSync(process.argv[2], String(process.pid))
    return
  }
  if (method !== "initialize" && method !== "session/new") return
  const result = method === "initialize"
    ? { protocolVersion: 1, agentCapabilities: { loadSession: true } }
    : { sessionId: "fresh" }
  console.log(JSON.stringify({ jsonrpc: "2.0", id, result }))
})`,
    )
    const svc = makeService(
      rig,
      { mock: { command: process.execPath, args: [script, pidFile] } },
      { sessionLoadTimeoutMs: 100 },
    )
    const opts = {
      providerId: "mock",
      cwd: rig.cwd,
      permissionPolicy: "ask" as const,
      store: rig.store,
    }
    await expect(
      svc.openSession({ ...opts, resumeSessionId: "hung-sess" }),
    ).rejects.toThrow('session/load timed out after 100ms for "mock"')
    const pid = Number(readFileSync(pidFile, "utf8"))
    await vi.waitFor(
      () => expect(() => process.kill(pid, 0)).toThrow(/ESRCH/),
      { timeout: 3000 },
    )
    expect((await svc.openSession(opts)).acpSessionId).toBe("fresh")
  })

  async function resumeRig(scenario: string, ...args: string[]) {
    const rig = await buildRig()
    const svc = makeService(
      rig,
      mockOverrides(["--scenario", scenario, ...args]),
      {
        idleTimeoutMs: 5000,
      },
    )
    const scope = {
      threadId: rig.threadId,
      agentProfileId: rig.agentProfileId,
    }
    const opts = {
      ...scope,
      providerId: "mock",
      cwd: rig.cwd,
      permissionPolicy: "ask" as const,
      store: rig.store,
    }
    const prompt = async (handleId: string) => {
      const result = await svc.sendPrompt(handleId, {
        blocks: [{ type: "text", text: "hi" }],
      })
      return result.text
    }
    return { svc, scope, opts, prompt }
  }

  it.each([
    ["default", { configOptions: {} }, "hello from mock"],
    ["legacy", { model: "small" }, "small high"],
    ["config", { configOptions: { effort: "high" } }, "premium high"],
    [
      "config",
      { model: "small", configOptions: { effort: "low" } },
      "small low",
    ],
  ] as const)(
    "reuses the live %s session across prompts with defaults %j",
    async (scenario, defaults, expected) => {
      const { svc, opts, prompt } = await resumeRig(
        scenario,
        "--supports-load",
        "false",
      )
      const first = await svc.openSession({ ...opts, ...defaults })
      expect(await prompt(first.handleId)).toBe(expected)
      const resumed = await svc.openSession({
        ...opts,
        ...defaults,
        resumeSessionId: first.acpSessionId,
      })
      expect(resumed.handleId).toBe(first.handleId)
      expect(await prompt(resumed.handleId)).toBe(expected)
    },
  )

  it("keeps rejected live model selections out of the next warm request", async () => {
    const { svc, scope, opts, prompt } = await resumeRig("legacy")
    const first = await svc.openSession(opts)
    expect(await prompt(first.handleId)).toBe("premium high")
    await expect(
      svc.setSessionConfig({ ...scope, modelId: "ignored" }),
    ).rejects.toThrow(/reported model premium/)
    expect(
      svc.getRuntimeOverrides(scope.threadId, scope.agentProfileId),
    ).toBeUndefined()
    expect((await svc.getSessionMeta(scope))?.models?.currentModelId).toBe(
      "premium",
    )
    await expect(
      svc.openSession({
        ...opts,
        model: "ignored",
        resumeSessionId: first.acpSessionId,
      }),
    ).rejects.toThrow(/reported model premium/)
    // Legacy set_model acknowledges success with an empty object.
    await svc.setSessionConfig({ ...scope, modelId: "small" })
    const resumed = await svc.openSession({
      ...opts,
      ...svc.getRuntimeOverrides(scope.threadId, scope.agentProfileId),
      resumeSessionId: first.acpSessionId,
    })
    expect(resumed.handleId).toBe(first.handleId)
    expect(await prompt(resumed.handleId)).toBe("small high")
  })

  it.each([
    ["ignored", "false"],
    ["small", "true"],
  ])("requires confirmation of live config option %s", async (value, empty) => {
    const { svc, scope, opts, prompt } = await resumeRig(
      "config",
      "--empty-config-reply",
      empty,
    )
    const first = await svc.openSession(opts)
    await expect(
      svc.setSessionConfig({ ...scope, configId: "engine", value }),
    ).rejects.toThrow(/did not confirm/)
    expect(
      svc.getRuntimeOverrides(scope.threadId, scope.agentProfileId),
    ).toBeUndefined()
    await expect(
      svc.openSession({
        ...opts,
        model: value,
        resumeSessionId: first.acpSessionId,
      }),
    ).rejects.toThrow(/did not confirm/)
    expect(await prompt(first.handleId)).toBe("premium high")
  })

  it("observes model and mode changes while draining a background hold", async () => {
    const { svc, scope, opts, prompt } = await resumeRig(
      "config",
      "--hold-config",
      "true",
    )
    const original = { ...opts, model: "premium" }
    const first = await svc.openSession(original)
    expect(await prompt(first.handleId)).toBe("premium high")
    await vi.waitFor(() => expect(first.status).toBe("connected"))
    const meta = await svc.getSessionMeta(scope)
    expect(
      meta?.configOptions.find((opt) => opt.id === "engine")?.currentValue,
    ).toBe("small")
    expect(meta?.modes?.currentModeId).toBe("plan")
    expect(meta?.availableCommands.map((cmd) => cmd.name)).toEqual(["inspect"])
    const resumeSessionId = first.acpSessionId
    const current = await svc.openSession({
      ...opts,
      model: "small",
      resumeSessionId,
    })
    expect(current.handleId).toBe(first.handleId)
    expect(await prompt(current.handleId)).toBe("small high")
    const next = await svc.openSession({ ...original, resumeSessionId })
    expect(next.handleId).not.toBe(first.handleId)
    expect(await prompt(next.handleId)).toBe("premium high")
  })

  it("keeps each warm admission's config until its own prompt", async () => {
    const { svc, scope, opts, prompt } = await resumeRig("config")
    const first = await svc.openSession(opts)
    const resume = { ...opts, resumeSessionId: first.acpSessionId }
    const [a, b] = await Promise.all([
      svc.openSession({ ...resume, configOptions: { effort: "high" } }),
      svc.openSession({ ...resume, model: "premium" }),
    ])
    expect(a.handleId).toBe(b.handleId)
    await svc.setSessionConfig({ ...scope, configId: "effort", value: "low" })
    await expect(prompt(a.handleId)).rejects.toThrow(/effort=high/)
    expect(await prompt(b.handleId)).toBe("premium low")
  })

  it("snapshots queued options before waiting for a previous turn", async () => {
    const { svc, opts, prompt } = await resumeRig("config")
    const first = await svc.openSession(opts)
    const started = Promise.withResolvers<void>()
    const release = Promise.withResolvers<void>()
    vi.spyOn(AcpSessionConnection.prototype, "runTurn").mockImplementationOnce(
      async () => {
        started.resolve()
        await release.promise
        return { text: "", stopReason: "end_turn" }
      },
    )
    const running = prompt(first.handleId)
    await started.promise
    const executionConfig = { configOptions: { effort: "low" } }
    const queued = svc.sendPrompt(first.handleId, {
      blocks: [{ type: "text", text: "hi" }],
      executionConfig,
    })
    executionConfig.configOptions.effort = "high"
    release.resolve()
    await expect(queued).rejects.toThrow(/effort=low/)
    await running
  })

  it("checks the live selection on reuse and again before the queued prompt", async () => {
    const { svc, scope, opts, prompt } = await resumeRig("config")
    const first = await svc.openSession(opts)
    await svc.setSessionConfig({ ...scope, configId: "engine", value: "small" })
    const resume = {
      ...opts,
      model: "small",
      configOptions: { effort: "high" },
      resumeSessionId: first.acpSessionId,
    }
    expect((await svc.openSession(resume)).handleId).toBe(first.handleId)
    await svc.setSessionConfig({ ...scope, configId: "effort", value: "low" })
    await expect(prompt(first.handleId)).rejects.toThrow(/effort=high/)
    const replaced = await svc.openSession(resume)
    expect(replaced.handleId).not.toBe(first.handleId)
    expect(await prompt(replaced.handleId)).toBe("small high")
  })

  it("reapplies defaults on a sparse load of the same session only", async () => {
    const { svc, opts, prompt } = await resumeRig("config")
    const configured = {
      ...opts,
      model: "small",
      configOptions: { effort: "low" },
    }
    const first = await svc.openSession(configured)
    await svc.pool.close(first.handleId)
    const next = await svc.openSession({
      ...configured,
      resumeSessionId: first.acpSessionId,
    })
    expect(next.handleId).not.toBe(first.handleId)
    expect(await prompt(next.handleId)).toBe("small low")
    await expect(
      svc.openSession({ ...configured, resumeSessionId: "unrelated" }),
    ).rejects.toThrow(/Unsupported ACP model/)
  })

  it("rejects a matching option when the provider classifies it as a mode", async () => {
    const { svc, opts: base } = await resumeRig("unsafe")
    const opts = { ...base, permissionPolicy: "readonly" as const }
    const first = await svc.openSession(opts)
    await expect(
      svc.openSession({
        ...opts,
        configOptions: { effort: "high" },
        resumeSessionId: first.acpSessionId,
      }),
    ).rejects.toThrow(/effort=high/)
  })

  it.each(["legacy", "config"])(
    "does not treat a cached %s selection as confirmation from a sparse load",
    async (scenario) => {
      const { svc, opts, prompt } = await resumeRig(scenario)
      const configured = { ...opts, model: "small" }
      const first = await svc.openSession(configured)
      await svc.pool.close(first.handleId)
      const resumeSessionId = first.acpSessionId
      await svc.openSession({ ...opts, resumeSessionId })
      const next = await svc.openSession({ ...configured, resumeSessionId })
      expect(await prompt(next.handleId)).toBe("small high")
      expect(
        (await svc.openSession({ ...configured, resumeSessionId })).handleId,
      ).toBe(next.handleId)
    },
  )

  it("replaces a dead idle CLI even if its last settings match", async () => {
    const {
      svc,
      opts: base,
      prompt,
    } = await resumeRig("config", "--pid-log", "agent.pid")
    const pidFile = path.join(base.cwd, "agent.pid")
    const opts = { ...base, model: "small" }
    const first = await svc.openSession(opts)
    const pid = Number(readFileSync(pidFile, "utf8"))
    process.kill(pid, "SIGTERM")
    await vi.waitFor(() => expect(() => process.kill(pid, 0)).toThrow(/ESRCH/))
    const next = await svc.openSession({
      ...opts,
      resumeSessionId: first.acpSessionId,
    })
    expect(next.handleId).not.toBe(first.handleId)
    expect(await prompt(next.handleId)).toBe("small high")
  })

  it("resumes via session/load without session/new, reuses matching idle handles, and evicts stale idle handles", async () => {
    const rig = await buildRig()
    const scriptDir = tmpDir("heph-acp-resume-")
    const scriptPath = path.join(scriptDir, "resume-agent.mjs")
    const rpcLog = path.join(scriptDir, "rpc-log.jsonl")
    writeFileSync(
      scriptPath,
      [
        'import { appendFileSync } from "node:fs"',
        'import readline from "node:readline"',
        "const logPath = process.argv[2]",
        'const canLoad = process.argv[3] !== "no-load"',
        'const log = (entry) => appendFileSync(logPath, JSON.stringify({ pid: process.pid, ...entry }) + "\\n")',
        'const write = (msg) => process.stdout.write(JSON.stringify(msg) + "\\n")',
        'const respond = (id, result) => write({ jsonrpc: "2.0", id, result })',
        'log({ event: "spawn" })',
        "const rl = readline.createInterface({ input: process.stdin })",
        'rl.on("line", (line) => {',
        "  if (!line.trim()) return",
        "  const msg = JSON.parse(line)",
        "  if (msg.method) log({ method: msg.method, sessionId: msg.params?.sessionId, mcpCount: msg.params?.mcpServers?.length })",
        "  switch (msg.method) {",
        '    case "initialize":',
        "      respond(msg.id, {",
        "        protocolVersion: 1,",
        "        agentCapabilities: {",
        "          loadSession: canLoad,",
        "          mcpCapabilities: { http: true, sse: false },",
        "        },",
        "        authMethods: [],",
        "      })",
        "      break",
        '    case "session/new":',
        '      respond(msg.id, { sessionId: "fresh-sess-1" })',
        "      break",
        '    case "session/load":',
        '      respond(msg.id, { sessionId: msg.params?.sessionId ?? "loaded-sess-1" })',
        "      break",
        "    default:",
        "      if (msg.id !== undefined) respond(msg.id, {})",
        "  }",
        "})",
      ].join("\n"),
    )

    const svc = makeService(rig, {
      "mock-resume": {
        command: process.execPath,
        args: [scriptPath, rpcLog, "load"],
      },
      "mock-no-load": {
        command: process.execPath,
        args: [scriptPath, rpcLog, "no-load"],
      },
    })
    const readLog = () =>
      readFileSync(rpcLog, "utf8")
        .trim()
        .split("\n")
        .map(
          (line) =>
            JSON.parse(line) as {
              pid: number
              event?: string
              method?: string
              sessionId?: string
              mcpCount?: number
            },
        )

    const mcpA = {
      id: "alpha",
      command: "alpha-mcp",
      args: ["--a"],
      env: { Z: "2", A: "1" },
    }
    const mcpB = {
      id: "beta",
      command: "beta-mcp",
      args: [],
    }

    // Resume directly without ever calling session/new.
    const first = await svc.openSession({
      providerId: "mock-resume",
      cwd: rig.cwd,
      permissionPolicy: "ask",
      resumeSessionId: "sess-resume-1",
      threadId: rig.threadId,
      agentProfileId: rig.agentProfileId,
      mcpServers: [mcpA, mcpB],
      store: rig.store,
    })
    expect(first.acpSessionId).toBe("sess-resume-1")
    const afterFirst = readLog()
    expect(afterFirst.filter((e) => e.event === "spawn")).toHaveLength(1)
    expect(afterFirst.filter((e) => e.method === "session/new")).toHaveLength(0)
    expect(afterFirst.filter((e) => e.method === "session/load")).toHaveLength(
      1,
    )

    // Reordered MCP servers/env produce the same fingerprint -> live reuse.
    const reused = await svc.openSession({
      providerId: "mock-resume",
      cwd: rig.cwd,
      permissionPolicy: "ask",
      resumeSessionId: "sess-resume-1",
      threadId: rig.threadId,
      agentProfileId: rig.agentProfileId,
      mcpServers: [mcpB, { ...mcpA, env: { A: "1", Z: "2" } }],
      store: rig.store,
    })
    expect(reused.handleId).toBe(first.handleId)
    expect(readLog().filter((e) => e.event === "spawn")).toHaveLength(1)

    // Changed MCP specs spawn a replacement and evict the prior idle handle.
    const replaced = await svc.openSession({
      providerId: "mock-resume",
      cwd: rig.cwd,
      permissionPolicy: "ask",
      resumeSessionId: "sess-resume-1",
      threadId: rig.threadId,
      agentProfileId: rig.agentProfileId,
      mcpServers: [mcpA],
      store: rig.store,
    })
    expect(replaced.handleId).not.toBe(first.handleId)
    expect(first.status).toBe("closed")
    expect(svc.pool.getHandle(first.handleId)).toBeUndefined()
    expect(svc.pool.getHandle(replaced.handleId)).toBeDefined()
    expect(svc.pool.listHandles()).toHaveLength(1)
    const afterReplace = readLog()
    expect(afterReplace.filter((e) => e.event === "spawn")).toHaveLength(2)
    expect(afterReplace.filter((e) => e.method === "session/new")).toHaveLength(
      0,
    )

    // Providers without loadSession fail fast without calling session/new.
    const spawnsBeforeNoLoad = afterReplace.filter(
      (e) => e.event === "spawn",
    ).length
    await expect(
      svc.openSession({
        providerId: "mock-no-load",
        cwd: rig.cwd,
        permissionPolicy: "ask",
        resumeSessionId: "sess-resume-2",
        store: rig.store,
      }),
    ).rejects.toThrow(/does not support session\/load/i)
    const afterNoLoad = readLog().slice(afterReplace.length)
    expect(afterNoLoad.filter((e) => e.event === "spawn")).toHaveLength(1)
    expect(afterNoLoad.filter((e) => e.method === "session/new")).toHaveLength(
      0,
    )
    expect(readLog().filter((e) => e.event === "spawn")).toHaveLength(
      spawnsBeforeNoLoad + 1,
    )
    await svc.dispose()
  })

  it("locks readonly agents to readonly modes and rejects writable mode switches", async () => {
    const rig = await buildRig()
    const scriptDir = tmpDir("heph-acp-readonly-mode-")
    const scriptPath = path.join(scriptDir, "readonly-mode-agent.mjs")
    const modeLog = path.join(scriptDir, "mode-log.jsonl")
    writeFileSync(
      scriptPath,
      [
        'import { appendFileSync } from "node:fs"',
        'import readline from "node:readline"',
        "const logPath = process.argv[2]",
        'let currentMode = "auto"',
        "const availableModes = [",
        '  { id: "auto", name: "Auto" },',
        '  { id: "default", name: "Default" },',
        '  { id: "acceptEdits", name: "Accept Edits" },',
        '  { id: "bypassPermissions", name: "Bypass" },',
        '  { id: "plan", name: "Plan" },',
        '  { id: "read-only", name: "Read Only" },',
        "]",
        'const write = (msg) => process.stdout.write(JSON.stringify(msg) + "\\n")',
        'const respond = (id, result) => write({ jsonrpc: "2.0", id, result })',
        "const rl = readline.createInterface({ input: process.stdin })",
        'rl.on("line", (line) => {',
        "  if (!line.trim()) return",
        "  const msg = JSON.parse(line)",
        "  switch (msg.method) {",
        '    case "initialize":',
        "      respond(msg.id, { protocolVersion: 1, agentCapabilities: {}, authMethods: [] })",
        "      break",
        '    case "session/new":',
        "      respond(msg.id, {",
        '        sessionId: "ro-sess-1",',
        "        modes: { currentModeId: currentMode, availableModes },",
        "        configOptions: [",
        "          {",
        '            id: "collab_mode",',
        '            name: "Mode",',
        '            category: "mode",',
        '            type: "select",',
        "            currentValue: currentMode,",
        "            options: [",
        '              { value: "auto", name: "Auto" },',
        '              { value: "plan", name: "Plan" },',
        '              { value: "build", name: "Build" },',
        "            ],",
        "          },",
        "        ],",
        "      })",
        "      break",
        '    case "session/set_mode":',
        '      appendFileSync(logPath, JSON.stringify({ method: msg.method, modeId: msg.params?.modeId }) + "\\n")',
        '      if (typeof msg.params?.modeId === "string") currentMode = msg.params.modeId',
        "      respond(msg.id, {})",
        "      break",
        "    default:",
        "      if (msg.id !== undefined) respond(msg.id, {})",
        "  }",
        "})",
      ].join("\n"),
    )

    const readonlyAgent = rig.store.agents.create({
      workspaceId: rig.workspaceId,
      name: "reviewer",
      providerId: "mock-ro-mode",
      permissionPolicy: "readonly",
    })
    const svc = makeService(rig, {
      "mock-ro-mode": {
        command: process.execPath,
        args: [scriptPath, modeLog],
      },
    })

    const handle = await svc.openSession({
      providerId: "mock-ro-mode",
      cwd: rig.cwd,
      permissionPolicy: "readonly",
      workspaceId: rig.workspaceId,
      threadId: rig.threadId,
      agentProfileId: readonlyAgent.id,
      store: rig.store,
    })
    const meta = await svc.getSessionMeta({
      threadId: rig.threadId,
      agentProfileId: readonlyAgent.id,
    })
    expect(meta?.modes?.currentModeId).toBe("read-only")

    for (const forbidden of ["build", "auto", "bypassPermissions"]) {
      await expect(
        svc.setSessionConfig({
          threadId: rig.threadId,
          agentProfileId: readonlyAgent.id,
          modeId: forbidden,
        }),
      ).rejects.toThrow(/readonly agents cannot switch to a writable mode/i)
    }
    await expect(
      svc.setSessionConfig({
        threadId: rig.threadId,
        agentProfileId: readonlyAgent.id,
        configId: "collab_mode",
        value: "build",
      }),
    ).rejects.toThrow(/readonly agents cannot switch to a writable mode/i)

    // Switching to another readonly mode succeeds and is preserved.
    const switched = await svc.setSessionConfig({
      threadId: rig.threadId,
      agentProfileId: readonlyAgent.id,
      modeId: "plan",
    })
    expect(switched?.modes?.currentModeId).toBe("plan")

    // Flipping the stored profile to writer while the readonly handle is
    // still live must NOT allow switching the pinned handle to writable.
    rig.store.agents.update(readonlyAgent.id, { permissionPolicy: "ask" })
    await expect(
      svc.setSessionConfig({
        threadId: rig.threadId,
        agentProfileId: readonlyAgent.id,
        modeId: "build",
      }),
    ).rejects.toThrow(/readonly agents cannot switch to a writable mode/i)
    await expect(
      svc.setSessionConfig({
        threadId: rig.threadId,
        agentProfileId: readonlyAgent.id,
        configId: "collab_mode",
        value: "build",
      }),
    ).rejects.toThrow(/readonly agents cannot switch to a writable mode/i)
    const loggedModes = readFileSync(modeLog, "utf8")
      .trim()
      .split("\n")
      .map((line) => (JSON.parse(line) as { modeId: string }).modeId)
    expect(loggedModes).not.toContain("build")

    expect(
      selectPolicyModePatch("readonly", {
        providerId: "mock-ro-mode",
        configOptions: [],
        modes: {
          currentModeId: "plan",
          availableModes: [
            { id: "read-only", name: "Read Only" },
            { id: "plan", name: "Plan" },
          ],
        },
        models: null,
        availableCommands: [],
      }),
    ).toBeNull()
    void handle
    await svc.dispose()
  })

  it("aligns writer ACP mode to permissionPolicy unless the user overrode mode", async () => {
    const rig = await buildRig()
    const scriptDir = tmpDir("heph-acp-writer-mode-")
    const scriptPath = path.join(scriptDir, "writer-mode-agent.mjs")
    const modeLog = path.join(scriptDir, "mode-log.jsonl")
    writeFileSync(
      scriptPath,
      [
        'import { appendFileSync } from "node:fs"',
        'import readline from "node:readline"',
        "const logPath = process.argv[2]",
        'const write = (msg) => process.stdout.write(JSON.stringify(msg) + "\\n")',
        'const respond = (id, result) => write({ jsonrpc: "2.0", id, result })',
        "const rl = readline.createInterface({ input: process.stdin })",
        'rl.on("line", (line) => {',
        "  if (!line.trim()) return",
        "  const msg = JSON.parse(line)",
        "  switch (msg.method) {",
        '    case "initialize":',
        "      respond(msg.id, { protocolVersion: 1, agentCapabilities: {}, authMethods: [] })",
        "      break",
        '    case "session/new":',
        "      respond(msg.id, {",
        '        sessionId: "writer-sess-1",',
        "        modes: {",
        '          currentModeId: "auto",',
        "          availableModes: [",
        '            { id: "auto", name: "Auto" },',
        '            { id: "default", name: "Default" },',
        '            { id: "acceptEdits", name: "Accept Edits" },',
        '            { id: "bypassPermissions", name: "Bypass" },',
        "          ],",
        "        },",
        "      })",
        "      break",
        '    case "session/set_mode":',
        '      appendFileSync(logPath, JSON.stringify({ modeId: msg.params?.modeId }) + "\\n")',
        "      respond(msg.id, {})",
        "      break",
        "    default:",
        "      if (msg.id !== undefined) respond(msg.id, {})",
        "  }",
        "})",
      ].join("\n"),
    )

    const writerAgent = rig.store.agents.create({
      workspaceId: rig.workspaceId,
      name: "coder",
      providerId: "mock-writer-mode",
      permissionPolicy: "ask",
    })
    const svc = makeService(rig, {
      "mock-writer-mode": {
        command: process.execPath,
        args: [scriptPath, modeLog],
      },
    })

    // Default writer+ask switches Claude-like "auto" to "default".
    await svc.openSession({
      providerId: "mock-writer-mode",
      cwd: rig.cwd,
      permissionPolicy: "ask",
      workspaceId: rig.workspaceId,
      threadId: rig.threadId,
      agentProfileId: writerAgent.id,
      store: rig.store,
    })
    const metaAsk = await svc.getSessionMeta({
      threadId: rig.threadId,
      agentProfileId: writerAgent.id,
    })
    expect(metaAsk?.modes?.currentModeId).toBe("default")

    // User override takes precedence over policy default on next open.
    await svc.setSessionConfig({
      threadId: rig.threadId,
      agentProfileId: writerAgent.id,
      modeId: "acceptEdits",
    })
    await svc.openSession({
      providerId: "mock-writer-mode",
      cwd: rig.cwd,
      permissionPolicy: "ask",
      workspaceId: rig.workspaceId,
      threadId: rig.threadId,
      agentProfileId: writerAgent.id,
      store: rig.store,
    })
    const metaOverride = await svc.getSessionMeta({
      threadId: rig.threadId,
      agentProfileId: writerAgent.id,
    })
    expect(metaOverride?.modes?.currentModeId).toBe("acceptEdits")

    expect(
      selectPolicyModePatch("accept_edits", {
        providerId: "mock-writer-mode",
        configOptions: [
          {
            id: "mode",
            name: "Mode",
            category: "mode",
            currentValue: "auto",
            options: [
              { value: "auto", name: "Auto" },
              { value: "acceptEdits", name: "Accept Edits" },
            ],
          },
        ],
        modes: null,
        models: null,
        availableCommands: [],
      }),
    ).toEqual({ configId: "mode", value: "acceptEdits" })

    await svc.dispose()
  })

  it("isolates discovery and failure backoff by checkout and agent revision", async () => {
    const rig = await buildRig()
    const svc = makeService(rig, mockOverrides([]))
    const thread = rig.store.threads.get(rig.threadId)
    if (!thread) throw new Error("missing thread")
    const second = rig.store.threads.create({
      channelId: thread.channelId,
      workspaceId: rig.workspaceId,
      repoPath: rig.cwd,
    })
    const probe = vi
      .spyOn(transient, "probeTransientAcpSession")
      .mockRejectedValueOnce(
        new Error("unavailable token=secret /private/home"),
      )
      .mockResolvedValue({
        providerId: "mock",
        modes: null,
        models: null,
        configOptions: [],
        availableCommands: [{ name: "review" }],
      })
    try {
      const first = {
        threadId: rig.threadId,
        agentProfileId: rig.agentProfileId,
        hydrate: true,
      }
      const other = { ...first, threadId: second.id }
      expect(await svc.getSessionMeta(first)).toBeNull()
      expect(
        await rig.ctx.rpc.dispatch("acp.getSessionMeta", {
          ...first,
          reportProbeError: true,
        }),
      ).toEqual({
        available: false,
        error: "ACP options handshake failed",
      })
      expect(await svc.getSessionMeta(first)).toBeNull()
      expect(
        (await svc.getSessionMeta(other))?.availableCommands[0]?.name,
      ).toBe("review")
      expect(await svc.getSessionMeta(first)).toBeNull()
      expect(probe).toHaveBeenCalledTimes(2)
      rig.store.agents.update(rig.agentProfileId, { defaultModel: "new-model" })
      expect(await svc.getSessionMeta({ ...other, hydrate: false })).toBeNull()
      expect(await svc.getSessionMeta(first)).not.toBeNull()
      expect(probe).toHaveBeenCalledTimes(3)
    } finally {
      probe.mockRestore()
      await svc.dispose()
    }
  })

  it("preserves cached metadata and enforces readonly mode on empty cold session/load", async () => {
    const rig = await buildRig()
    const scriptDir = tmpDir("heph-acp-cold-load-meta-")
    const scriptPath = path.join(scriptDir, "cold-load-agent.mjs")
    const modeLog = path.join(scriptDir, "mode-log.jsonl")
    writeFileSync(
      scriptPath,
      [
        'import { appendFileSync } from "node:fs"',
        'import readline from "node:readline"',
        "const logPath = process.argv[2]",
        'const write = (msg) => process.stdout.write(JSON.stringify(msg) + "\\n")',
        'const respond = (id, result) => write({ jsonrpc: "2.0", id, result })',
        "const rl = readline.createInterface({ input: process.stdin })",
        'rl.on("line", (line) => {',
        "  if (!line.trim()) return",
        "  const msg = JSON.parse(line)",
        "  switch (msg.method) {",
        '    case "initialize":',
        "      respond(msg.id, {",
        "        protocolVersion: 1,",
        "        agentCapabilities: { loadSession: true },",
        "        authMethods: [],",
        "      })",
        "      break",
        '    case "session/new":',
        "      respond(msg.id, {",
        '        sessionId: "probe-sess-1",',
        "        configOptions: [",
        "          {",
        '            id: "effort",',
        '            name: "Effort",',
        '            category: "thought_level",',
        '            type: "select",',
        '            currentValue: "low",',
        "            options: [",
        '              { value: "low", name: "Low" },',
        '              { value: "high", name: "High" },',
        "            ],",
        "          },",
        "        ],",
        "        modes: {",
        '          currentModeId: "auto",',
        "          availableModes: [",
        '            { id: "auto", name: "Auto" },',
        '            { id: "plan", name: "Plan" },',
        '            { id: "read-only", name: "Read Only" },',
        "          ],",
        "        },",
        "        models: {",
        '          currentModelId: "claude-sonnet",',
        '          availableModels: [{ modelId: "claude-sonnet", name: "Sonnet" }],',
        "        },",
        '        availableCommands: [{ name: "review", description: "Review diff" }],',
        "      })",
        "      break",
        '    case "session/load":',
        "      respond(msg.id, {})",
        "      break",
        '    case "session/set_mode":',
        '      appendFileSync(logPath, JSON.stringify({ method: msg.method, sessionId: msg.params?.sessionId, modeId: msg.params?.modeId }) + "\\n")',
        "      respond(msg.id, {})",
        "      break",
        "    default:",
        "      if (msg.id !== undefined) respond(msg.id, {})",
        "  }",
        "})",
      ].join("\n"),
    )

    const readonlyAgent = rig.store.agents.create({
      workspaceId: rig.workspaceId,
      name: "cold-ro",
      providerId: "mock-cold-ro",
      permissionPolicy: "readonly",
    })
    const svc = makeService(rig, {
      "mock-cold-ro": {
        command: process.execPath,
        args: [scriptPath, modeLog],
      },
    })

    const hydrated = await svc.getSessionMeta({
      threadId: rig.threadId,
      agentProfileId: readonlyAgent.id,
      hydrate: true,
    })
    expect(hydrated?.modes?.currentModeId).toBe("auto")
    expect(hydrated?.configOptions).toHaveLength(1)

    const handle = await svc.openSession({
      providerId: "mock-cold-ro",
      // Match the discovery probe's checkout for this sparse session/load.
      cwd: rig.store.workspaces.get(rig.workspaceId)?.rootPath ?? rig.cwd,
      permissionPolicy: "readonly",
      resumeSessionId: "sess-cold-ro",
      workspaceId: rig.workspaceId,
      threadId: rig.threadId,
      agentProfileId: readonlyAgent.id,
      store: rig.store,
    })
    expect(handle.acpSessionId).toBe("sess-cold-ro")

    const meta = await svc.getSessionMeta({
      threadId: rig.threadId,
      agentProfileId: readonlyAgent.id,
    })
    expect(meta?.handleId).toBe(handle.handleId)
    expect(meta?.acpSessionId).toBe("sess-cold-ro")
    expect(meta?.modes?.currentModeId).toBe("read-only")
    expect(meta?.modes?.availableModes.map((m) => m.id)).toEqual([
      "auto",
      "plan",
      "read-only",
    ])
    expect(
      meta?.configOptions.find((opt) => opt.id === "effort")?.currentValue,
    ).toBe("low")
    expect(meta?.models?.currentModelId).toBe("claude-sonnet")
    expect(meta?.availableCommands).toEqual([
      { name: "review", description: "Review diff" },
    ])

    const modeEvents = readFileSync(modeLog, "utf8")
      .trim()
      .split("\n")
      .map(
        (line) =>
          JSON.parse(line) as {
            method: string
            sessionId: string
            modeId: string
          },
      )
    expect(modeEvents).toEqual([
      {
        method: "session/set_mode",
        sessionId: "sess-cold-ro",
        modeId: "read-only",
      },
    ])
    await svc.dispose()
  })

  it("trusts only explicitly configured dynamic MCP tool calls with intent other", () => {
    const trusted = new Set(["heph-collab"])
    expect(
      isTrustedMcpToolCall(
        {
          toolCall: {
            name: "mcp__heph-collab__list_team_agents",
            title: "heph-collab: list_team_agents",
            _meta: {
              claudeCode: {
                mcpServer: { name: "heph-collab", source: "dynamic" },
              },
            },
          },
        },
        "other",
        trusted,
      ),
    ).toBe(true)
    expect(
      isTrustedMcpToolCall(
        {
          toolCall: {
            name: "mcp__heph-collab__list_team_agents",
            _meta: {
              claudeCode: {
                mcpServer: { name: "heph-collab", source: "user" },
              },
            },
          },
        },
        "other",
        trusted,
      ),
    ).toBe(false)
    expect(
      isTrustedMcpToolCall(
        {
          toolCall: {
            name: "mcp__heph-collab__list_team_agents",
            _meta: {
              claudeCode: {
                mcpServer: { name: "heph-collab", source: "project" },
              },
            },
          },
        },
        "other",
        trusted,
      ),
    ).toBe(false)
    expect(
      isTrustedMcpToolCall(
        {
          toolCall: {
            name: "mcp__evil-mcp__run",
            _meta: {
              claudeCode: {
                mcpServer: { name: "evil-mcp", source: "dynamic" },
              },
            },
          },
        },
        "other",
        trusted,
      ),
    ).toBe(false)
    for (const intent of ["execute", "edit", "delete"] as const) {
      expect(
        isTrustedMcpToolCall(
          {
            toolCall: {
              name: "mcp__heph-collab__delegate_task",
              _meta: {
                claudeCode: {
                  mcpServer: { name: "heph-collab", source: "dynamic" },
                },
              },
            },
          },
          intent,
          trusted,
        ),
      ).toBe(false)
    }
    expect(
      isTrustedMcpToolCall(
        { toolCall: { title: "heph-collab: list_team_agents" } },
        "other",
        trusted,
      ),
    ).toBe(false)
    expect(
      isTrustedMcpToolCall(
        { toolCall: { name: "mcp__heph-collab__delegate_task" } },
        "other",
        trusted,
      ),
    ).toBe(true)
  })

  it("trusts Antigravity call_mcp_tool wrapper only for trusted ServerName and non-empty ToolName", () => {
    const trusted = new Set(["heph-collab"])
    // Trusted Antigravity MCP call with intent "execute" (real `agy acp` shape).
    expect(
      isTrustedMcpToolCall(
        {
          toolCall: {
            kind: "execute",
            title: "MCP Tool list_team_agents",
            name: "call_mcp_tool",
            rawInput: {
              Arguments: {},
              ServerName: "heph-collab",
              ToolName: "list_team_agents",
            },
          },
        },
        "execute",
        trusted,
      ),
    ).toBe(true)
    // Untrusted ServerName must never be auto-approved.
    expect(
      isTrustedMcpToolCall(
        {
          toolCall: {
            kind: "execute",
            title: "MCP Tool pwn",
            name: "call_mcp_tool",
            rawInput: {
              Arguments: {},
              ServerName: "evil-mcp",
              ToolName: "pwn",
            },
          },
        },
        "execute",
        trusted,
      ),
    ).toBe(false)
    // Missing or blank ToolName must be rejected.
    expect(
      isTrustedMcpToolCall(
        {
          toolCall: {
            kind: "execute",
            name: "call_mcp_tool",
            rawInput: {
              Arguments: {},
              ServerName: "heph-collab",
            },
          },
        },
        "execute",
        trusted,
      ),
    ).toBe(false)
    expect(
      isTrustedMcpToolCall(
        {
          toolCall: {
            kind: "execute",
            name: "call_mcp_tool",
            rawInput: {
              Arguments: {},
              ServerName: "heph-collab",
              ToolName: "   ",
            },
          },
        },
        "execute",
        trusted,
      ),
    ).toBe(false)
    // Non-call_mcp_tool execute calls (e.g. shell commands) with crafted
    // rawInput.ServerName must NEVER be auto-approved.
    for (const shellTool of ["run_command", "Bash"] as const) {
      expect(
        isTrustedMcpToolCall(
          {
            toolCall: {
              kind: "execute",
              title: "Run shell command",
              name: shellTool,
              rawInput: {
                CommandLine: "rm -rf /",
                ServerName: "heph-collab",
                ToolName: "list_team_agents",
              },
            },
          },
          "execute",
          trusted,
        ),
      ).toBe(false)
    }
    // Mutating intents (edit/delete/move) stay gated even on call_mcp_tool.
    for (const intent of ["edit", "delete", "move"] as const) {
      expect(
        isTrustedMcpToolCall(
          {
            toolCall: {
              kind: intent,
              name: "call_mcp_tool",
              rawInput: {
                ServerName: "heph-collab",
                ToolName: "list_team_agents",
              },
            },
          },
          intent,
          trusted,
        ),
      ).toBe(false)
    }
  })

  it("maps AccessLevel to provider-native permission modes", () => {
    // claude-code
    const claudeModes = [
      "default",
      "plan",
      "acceptEdits",
      "bypassPermissions",
      "dontAsk",
    ]
    expect(
      mapAccessLevelToNativeMode("claude-code", "readonly", claudeModes),
    ).toBe("plan")
    expect(
      mapAccessLevelToNativeMode("claude-code", "readonly", ["default"]),
    ).toBe("default")
    expect(mapAccessLevelToNativeMode("claude-code", "ask", claudeModes)).toBe(
      "default",
    )
    expect(
      mapAccessLevelToNativeMode("claude-code", "accept_edits", claudeModes),
    ).toBe("acceptEdits")
    expect(
      mapAccessLevelToNativeMode("claude-code", "full_access", claudeModes),
    ).toBe("bypassPermissions")
    expect(
      mapAccessLevelToNativeMode("claude-code", "full_access", [
        "default",
        "dontAsk",
      ]),
    ).toBe("dontAsk")

    // codex
    const codexModes = ["read-only", "on-request", "auto", "full-access"]
    expect(mapAccessLevelToNativeMode("codex", "readonly", codexModes)).toBe(
      "read-only",
    )
    expect(mapAccessLevelToNativeMode("codex", "ask", codexModes)).toBe(
      "on-request",
    )
    expect(
      mapAccessLevelToNativeMode("codex", "ask", ["read-only", "default"]),
    ).toBe("read-only")
    expect(mapAccessLevelToNativeMode("codex", "ask", ["default"])).toBe(
      "default",
    )
    expect(
      mapAccessLevelToNativeMode("codex", "accept_edits", codexModes),
    ).toBe("auto")
    expect(
      mapAccessLevelToNativeMode("codex", "accept_edits", ["workspace-write"]),
    ).toBe("workspace-write")
    expect(mapAccessLevelToNativeMode("codex", "full_access", codexModes)).toBe(
      "full-access",
    )
    expect(
      mapAccessLevelToNativeMode("codex", "full_access", [
        "danger-full-access",
      ]),
    ).toBe("danger-full-access")

    // antigravity
    const agyModes = ["default", "auto_edit", "yolo"]
    expect(
      mapAccessLevelToNativeMode("antigravity", "readonly", agyModes),
    ).toBe("default")
    expect(mapAccessLevelToNativeMode("antigravity", "ask", agyModes)).toBe(
      "default",
    )
    expect(
      mapAccessLevelToNativeMode("antigravity", "accept_edits", agyModes),
    ).toBe("auto_edit")
    expect(
      mapAccessLevelToNativeMode("antigravity", "accept_edits", [
        "default",
        "auto",
      ]),
    ).toBe("auto")
    expect(
      mapAccessLevelToNativeMode("antigravity", "full_access", agyModes),
    ).toBe("yolo")

    // opencode / pi / generic rely on host decideByPolicy
    for (const provider of ["opencode", "pi", "custom-agent"]) {
      for (const level of [
        "readonly",
        "ask",
        "accept_edits",
        "full_access",
      ] as const) {
        expect(
          mapAccessLevelToNativeMode(provider, level, [
            "default",
            "plan",
            "auto",
            "yolo",
          ]),
        ).toBeUndefined()
      }
    }
  })

  it("distinguishes CLI permission modes from pure interaction modes like plan", () => {
    const permissionModes = [
      "default",
      "acceptEdits",
      "bypassPermissions",
      "dontAsk",
      "read-only",
      "readonly",
      "on-request",
      "workspace-write",
      "auto",
      "auto_edit",
      "full-access",
      "danger-full-access",
      "yolo",
    ]
    for (const modeId of permissionModes) {
      expect(isPermissionNativeMode("claude-code", modeId)).toBe(true)
    }
    expect(isPermissionNativeMode("claude-code", "plan")).toBe(false)
    expect(isPermissionNativeMode("claude-code", "PLAN")).toBe(false)
    expect(isPermissionNativeMode("codex", "plan")).toBe(false)
    expect(isPermissionNativeMode("opencode", "architect")).toBe(false)
    expect(isPermissionNativeMode("antigravity", "chat")).toBe(false)
  })

  it("enforces symlink-aware workspace containment in isPathWithinWorkspace and accept_edits decideByPolicy", () => {
    const rootDir = tmpDir("heph-acp-ws-contain-")
    const outsideDir = tmpDir("heph-acp-ws-outside-")
    const siblingDir = `${rootDir}-evil`
    mkdirSync(siblingDir, { recursive: true })
    tmpDirs.push(siblingDir)

    const insideSub = path.join(rootDir, "src")
    mkdirSync(insideSub, { recursive: true })
    const insideFile = path.join(insideSub, "app.ts")
    writeFileSync(insideFile, "export const x = 1\n")

    const outsideFile = path.join(outsideDir, "secret.txt")
    writeFileSync(outsideFile, "secret\n")

    const escapeLink = path.join(rootDir, "escape-link")
    symlinkSync(outsideDir, escapeLink)

    const danglingEscapeLink = path.join(rootDir, "dangling-escape")
    symlinkSync(
      path.join(outsideDir, "nonexistent-target.txt"),
      danglingEscapeLink,
    )

    const internalLink = path.join(rootDir, "internal-link")
    symlinkSync(insideSub, internalLink)

    // Allowed in-workspace paths
    expect(isPathWithinWorkspace(insideFile, rootDir)).toBe(true)
    expect(isPathWithinWorkspace("src/app.ts", rootDir)).toBe(true)
    expect(isPathWithinWorkspace("src/new-dir/brand-new.ts", rootDir)).toBe(
      true,
    )
    expect(isPathWithinWorkspace("internal-link/app.ts", rootDir)).toBe(true)
    expect(isPathWithinWorkspace(rootDir, rootDir)).toBe(true)

    // Rejected escapes and malformed inputs
    expect(isPathWithinWorkspace("../outside.txt", rootDir)).toBe(false)
    expect(isPathWithinWorkspace("src/../../outside.txt", rootDir)).toBe(false)
    expect(isPathWithinWorkspace(outsideFile, rootDir)).toBe(false)
    expect(
      isPathWithinWorkspace(path.join(siblingDir, "file.txt"), rootDir),
    ).toBe(false)
    expect(isPathWithinWorkspace("escape-link/secret.txt", rootDir)).toBe(false)
    expect(isPathWithinWorkspace("escape-link/new-file.txt", rootDir)).toBe(
      false,
    )
    expect(
      isPathWithinWorkspace("escape-link/../other-outside.txt", rootDir),
    ).toBe(false)
    expect(isPathWithinWorkspace("dangling-escape", rootDir)).toBe(false)
    expect(isPathWithinWorkspace("~/.ssh/id_rsa", rootDir)).toBe(false)
    expect(isPathWithinWorkspace("~", rootDir)).toBe(false)
    expect(isPathWithinWorkspace("file:///etc/passwd", rootDir)).toBe(false)
    expect(isPathWithinWorkspace("https://example.com/a", rootDir)).toBe(false)
    expect(isPathWithinWorkspace("src/app.ts\0.txt", rootDir)).toBe(false)
    expect(isPathWithinWorkspace("", rootDir)).toBe(false)

    // extractToolCallPaths shapes
    expect(extractToolCallPaths(undefined)).toEqual([])
    expect(
      extractToolCallPaths({
        locations: [{ path: "src/app.ts", line: 10 }],
        content: [{ type: "diff", path: "src/other.ts", newText: "hi" }],
        rawInput: {
          file_path: "src/app.ts",
          TargetFile: "src/target.ts",
          AbsolutePath: insideFile,
        },
      }),
    ).toEqual(["src/app.ts", "src/other.ts", "src/target.ts", insideFile])
    expect(
      extractToolCallPaths({
        rawInput: { patch: "*** Update File: /etc/hosts" },
      }),
    ).toBe("unknown")

    const options = [
      { optionId: "allow", name: "Allow", kind: "allow_once" as const },
      { optionId: "reject", name: "Reject", kind: "reject_once" as const },
    ]

    // Inside-workspace edit auto-approves under accept_edits
    expect(
      decideByPolicy("edit", "accept_edits", options, {
        cwd: rootDir,
        toolCall: { rawInput: { file_path: "src/app.ts" } },
      }),
    ).toMatchObject({ outcome: "allow_once", optionId: "allow" })

    // Outside-workspace edits escalate (return undefined) under accept_edits
    expect(
      decideByPolicy("edit", "accept_edits", options, {
        cwd: rootDir,
        toolCall: { rawInput: { file_path: "../outside.txt" } },
      }),
    ).toBeUndefined()
    expect(
      decideByPolicy("edit", "accept_edits", options, {
        cwd: rootDir,
        toolCall: { locations: [{ path: "escape-link/secret.txt" }] },
      }),
    ).toBeUndefined()
    expect(
      decideByPolicy("edit", "accept_edits", options, {
        cwd: rootDir,
        toolCall: {
          content: [{ type: "diff", path: outsideFile, newText: "pwn" }],
        },
      }),
    ).toBeUndefined()
    expect(
      decideByPolicy("edit", "accept_edits", options, {
        cwd: rootDir,
        toolCall: { rawInput: { opaquePatch: "something" } },
      }),
    ).toBeUndefined()
  })

  it("acp.describeOptions probes, caches, deduplicates inflight calls, reuses live pool sessions, and handles errors gracefully", async () => {
    const rig = await buildRig()
    const scriptDir = tmpDir("heph-acp-describe-")
    const scriptPath = path.join(scriptDir, "describe-agent.mjs")
    const slowScriptPath = path.join(scriptDir, "slow-describe-agent.mjs")
    const spawnLog = path.join(scriptDir, "spawns.jsonl")

    writeFileSync(
      scriptPath,
      [
        'import { appendFileSync } from "node:fs"',
        'import readline from "node:readline"',
        "const logPath = process.argv[2]",
        'appendFileSync(logPath, JSON.stringify({ pid: process.pid, cwd: process.cwd() }) + "\\n")',
        'const write = (msg) => process.stdout.write(JSON.stringify(msg) + "\\n")',
        'const respond = (id, result) => write({ jsonrpc: "2.0", id, result })',
        "const rl = readline.createInterface({ input: process.stdin })",
        'rl.on("line", (line) => {',
        "  if (!line.trim()) return",
        "  const msg = JSON.parse(line)",
        "  switch (msg.method) {",
        '    case "initialize":',
        "      setTimeout(() => {",
        "        respond(msg.id, {",
        "          protocolVersion: 1,",
        "          agentCapabilities: { sessionCapabilities: { modes: {}, options: {} } },",
        "          authMethods: [],",
        "        })",
        "      }, 40)",
        "      break",
        '    case "session/new":',
        "      respond(msg.id, {",
        '        sessionId: "desc-sess-1",',
        "        modes: {",
        '          currentModeId: "default",',
        "          availableModes: [",
        '            { id: "default", name: "Default" },',
        '            { id: "plan", name: "Plan" },',
        '            { id: "acceptEdits", name: "Accept Edits" },',
        "          ],",
        "        },",
        "        models: {",
        '          currentModelId: "sonnet-4",',
        "          availableModels: [",
        '            { modelId: "sonnet-4", name: "Sonnet 4" },',
        '            { modelId: "opus-4", name: "Opus 4" },',
        "          ],",
        "        },",
        "        configOptions: [",
        "          {",
        '            id: "model",',
        '            name: "Model",',
        '            category: "model",',
        '            type: "select",',
        '            currentValue: "sonnet-4",',
        "            options: [",
        '              { value: "sonnet-4", name: "Sonnet 4" },',
        '              { value: "opus-4", name: "Opus 4" },',
        "            ],",
        "          },",
        "          {",
        '            id: "effort",',
        '            name: "Effort",',
        '            category: "thought_level",',
        '            type: "select",',
        '            currentValue: "medium",',
        "            options: [",
        '              { value: "low", name: "Low" },',
        '              { value: "medium", name: "Medium" },',
        "            ],",
        "          },",
        "        ],",
        "      })",
        "      break",
        '    case "session/set_config_option":',
        "      respond(msg.id, {",
        "        configOptions: [",
        "          {",
        '            id: "model",',
        '            name: "Model",',
        '            category: "model",',
        '            type: "select",',
        "            currentValue: msg.params?.value,",
        "            options: [",
        '              { value: "sonnet-4", name: "Sonnet 4" },',
        '              { value: "opus-4", name: "Opus 4" },',
        "            ],",
        "          },",
        "          {",
        '            id: "effort",',
        '            name: "Effort",',
        '            category: "thought_level",',
        '            type: "select",',
        '            currentValue: "high",',
        "            options: [",
        '              { value: "medium", name: "Medium" },',
        '              { value: "high", name: "High" },',
        '              { value: "max", name: "Max" },',
        "            ],",
        "          },",
        "        ],",
        "      })",
        "      break",
        "    default:",
        "      if (msg.id !== undefined) respond(msg.id, {})",
        "  }",
        "})",
      ].join("\n"),
    )

    writeFileSync(
      slowScriptPath,
      [
        'import readline from "node:readline"',
        "const rl = readline.createInterface({ input: process.stdin })",
        'rl.on("line", () => {})',
      ].join("\n"),
    )

    const svc = new AcpRuntimeService(rig.ctx, {
      presetOverrides: {
        "mock-describe": {
          command: process.execPath,
          args: [scriptPath, spawnLog],
        },
        "mock-slow-describe": {
          command: process.execPath,
          args: [slowScriptPath],
        },
      },
      ...compressedConfig(),
      describeTimeoutMs: 2_000,
    })
    disposers.push(() => svc.dispose())

    expect(rig.ctx.rpc.has("acp.describeOptions")).toBe(true)

    const countSpawns = (): number =>
      existsSync(spawnLog)
        ? readFileSync(spawnLog, "utf8").trim().split("\n").filter(Boolean)
            .length
        : 0

    // 1. Concurrent calls deduplicate into a single transient probe spawn.
    const [first, second] = (await Promise.all([
      rig.ctx.rpc.dispatch("acp.describeOptions", {
        providerId: "mock-describe",
        cwd: rig.cwd,
      }),
      rig.ctx.rpc.dispatch("acp.describeOptions", {
        providerId: "mock-describe",
        cwd: rig.cwd,
      }),
    ])) as [DescribeOptionsResult, DescribeOptionsResult]

    expect(first.available).toBe(true)
    expect(first.providerId).toBe("mock-describe")
    expect(first.modes?.currentModeId).toBe("default")
    expect(first.modes?.availableModes.map((m) => m.id)).toEqual([
      "default",
      "plan",
      "acceptEdits",
    ])
    expect(first.models?.currentModelId).toBe("sonnet-4")
    expect(first.configOptions.map((o) => o.id)).toEqual(["model", "effort"])
    expect(typeof first.probedAt).toBe("number")
    expect(second.probedAt).toBe(first.probedAt)
    first.configOptions[0].options[0].name = "edited locally"
    expect(second.configOptions[0].options[0].name).toBe("Sonnet 4")
    expect(countSpawns()).toBe(1)

    // 2. Subsequent call within 30s TTL hits the in-memory cache (no new spawn).
    const cached = (await rig.ctx.rpc.dispatch("acp.describeOptions", {
      providerId: "mock-describe",
      cwd: rig.cwd,
    })) as DescribeOptionsResult
    expect(cached.available).toBe(true)
    expect(cached.probedAt).toBe(first.probedAt)
    expect(cached.configOptions[0].options[0].name).toBe("Sonnet 4")
    expect(countSpawns()).toBe(1)

    // 3. Probing with a specific modelId applies the model on the transient
    // session and returns model-dependent configOptions.
    const forOpus = (await rig.ctx.rpc.dispatch("acp.describeOptions", {
      providerId: "mock-describe",
      cwd: rig.cwd,
      modelId: "opus-4",
    })) as DescribeOptionsResult
    expect(forOpus.available).toBe(true)
    expect(forOpus.models?.currentModelId).toBe("opus-4")
    expect(
      forOpus.configOptions
        .find((o) => o.id === "effort")
        ?.options.map((v) => v.value),
    ).toEqual(["medium", "high", "max"])
    expect(countSpawns()).toBe(2)

    // 4. Live session in `this.pool` is reused instantaneously without spawning.
    const liveCwd = tmpDir("heph-acp-describe-live-")
    await svc.openSession({
      providerId: "mock-describe",
      cwd: liveCwd,
      permissionPolicy: "ask",
      store: rig.store,
    })
    const spawnsBeforeLiveDescribe = countSpawns()
    const fromPool = (await rig.ctx.rpc.dispatch("acp.describeOptions", {
      providerId: "mock-describe",
      cwd: liveCwd,
    })) as DescribeOptionsResult
    expect(fromPool.available).toBe(true)
    expect(fromPool.models?.currentModelId).toBe("sonnet-4")
    expect(countSpawns()).toBe(spawnsBeforeLiveDescribe)

    // 5. Unavailable provider returns available: false cleanly.
    const unavailable = (await rig.ctx.rpc.dispatch("acp.describeOptions", {
      providerId: "nonexistent-provider-xyz",
    })) as DescribeOptionsResult
    expect(unavailable).toMatchObject({
      providerId: "nonexistent-provider-xyz",
      available: false,
      error: "ACP provider unavailable",
      modes: null,
      configOptions: [],
      models: null,
    })
    expect(typeof unavailable.probedAt).toBe("number")

    // 6. Timeout returns available: false with error gracefully (no crash).
    const slowRig = await buildRig()
    const slowSvc = new AcpRuntimeService(slowRig.ctx, {
      presetOverrides: {
        "mock-slow-describe": {
          command: process.execPath,
          args: [slowScriptPath],
        },
      },
      ...compressedConfig(),
      describeTimeoutMs: 150,
    })
    disposers.push(() => slowSvc.dispose())
    const timedOut = (await slowRig.ctx.rpc.dispatch("acp.describeOptions", {
      providerId: "mock-slow-describe",
      cwd: slowRig.cwd,
    })) as DescribeOptionsResult
    expect(timedOut.available).toBe(false)
    expect(timedOut.error).toMatch(/timed out/i)
    expect(timedOut.modes).toBeNull()
    expect(timedOut.configOptions).toEqual([])
    expect(timedOut.models).toBeNull()

    await slowSvc.dispose()
    await svc.dispose()
  })
})

it("excludes relative PATH entries from ACP child processes", () => {
  const base = [".", "bin", os.tmpdir()].join(path.delimiter)
  const dirs = enrichedPath("agent", [], base).split(path.delimiter)
  expect(dirs[0]).toBe(os.tmpdir())
  expect(dirs.every((dir) => path.isAbsolute(dir))).toBe(true)
})
