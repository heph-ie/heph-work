import type { ChildProcess } from "node:child_process"
import type { ActiveSession, ClientConnection } from "@agentclientprotocol/sdk"
import { KeyedSerialExecutor } from "@heph/node-kit"
import type { HostToolsPolicy, PermissionPolicy } from "@heph/protocol"
import {
  type ExecutionConfig,
  ExecutionConfigSchema,
  isAcpConnectionReapable,
  isReasoningOptionId,
  type McpServerSpec,
  McpServerSpecSchema,
  projectAcpHandleStatus,
} from "@heph/protocol"
import { EffectWorkerPool, type HephStore } from "@heph/store"
import {
  AcpSessionConnection,
  type AcpSessionSpec,
  ConnectionLifecycle,
  createAcpApp,
  extractSessionMetaFromNewSession,
  forkSessionOnConnection,
  hydratePromptBlocks,
  isReadonlyModeId,
  negotiateCapabilities,
  newHandleId,
  selectPolicyModePatch,
  spawnAcpConnection,
} from "./acp-client.js"
import type {
  AcpSessionConfigPatch,
  AcpSessionHandle,
  AcpSessionMeta,
  AcpSessionStatus,
  PromptResult,
  SendPromptOptions,
} from "./contract.js"
import { extraBinaryDirs, resolvePreset } from "./presets.js"

const PROBE_FAILURE_BACKOFF_MS = 30_000
const SIGKILL_DELAY_MS = 500

interface PreferredSessionConfig {
  configOptions: Record<string, string>
  modeId?: string
  modelId?: string
}

function threadAgentKey(threadId: string, agentProfileId: string): string {
  return `${threadId}:${agentProfileId}`
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
}

function compareCodeUnits(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0
}

function mcpFingerprint(
  mcpServers: Array<{
    name: string
    command: string
    args: string[]
    env: Array<{ name: string; value: string }>
  }>,
  autoApproveMcpServerIds: ReadonlyArray<string> = [],
): string {
  const normalized = [...mcpServers]
    .sort((a, b) => compareCodeUnits(a.name, b.name))
    .map((server) => ({
      name: server.name,
      command: server.command,
      args: server.args,
      env: [...server.env].sort((a, b) => compareCodeUnits(a.name, b.name)),
    }))
  return JSON.stringify({
    mcpServers: normalized,
    autoApproveMcpServerIds: [...autoApproveMcpServerIds].sort(
      compareCodeUnits,
    ),
  })
}

function isModeConfigOption(configId: string, meta?: AcpSessionMeta): boolean {
  if (configId === "mode") return true
  return (
    meta?.configOptions.find((opt) => opt.id === configId)?.category === "mode"
  )
}

function cloneSessionMeta(meta: AcpSessionMeta): AcpSessionMeta {
  return {
    ...meta,
    configOptions: meta.configOptions.map((opt) => ({
      ...opt,
      options: opt.options.map((value) => ({ ...value })),
    })),
    modes: meta.modes
      ? {
          ...meta.modes,
          availableModes: meta.modes.availableModes.map((mode) => ({
            ...mode,
          })),
        }
      : null,
    models: meta.models
      ? {
          ...meta.models,
          availableModels: meta.models.availableModels.map((model) => ({
            ...model,
          })),
        }
      : null,
    availableCommands: meta.availableCommands.map((cmd) => ({ ...cmd })),
  }
}

function withoutSessionIds(meta: AcpSessionMeta): AcpSessionMeta {
  const cloned = cloneSessionMeta(meta)
  delete cloned.handleId
  delete cloned.acpSessionId
  return cloned
}

function mergeMissingSessionMeta(
  current: AcpSessionMeta,
  fallback: AcpSessionMeta,
): AcpSessionMeta {
  const currentCopy = cloneSessionMeta(current)
  const fallbackCopy = cloneSessionMeta(fallback)
  return {
    ...currentCopy,
    configOptions:
      currentCopy.configOptions.length > 0
        ? currentCopy.configOptions
        : fallbackCopy.configOptions,
    modes: currentCopy.modes !== null ? currentCopy.modes : fallbackCopy.modes,
    models:
      currentCopy.models !== null ? currentCopy.models : fallbackCopy.models,
    availableCommands:
      currentCopy.availableCommands.length > 0
        ? currentCopy.availableCommands
        : fallbackCopy.availableCommands,
  }
}

export interface PoolTimings {
  /** Deadline for restoring an existing ACP session. */
  sessionLoadTimeoutMs: number
  /** Wire-idle threshold before a session is reapable. Red Line #5. */
  idleTimeoutMs: number
  /** How often the sweeper runs. */
  sweepIntervalMs: number
  /** Keepalive freshness window; a fresh keepalive protects a session. */
  keepaliveRecencyMs: number
  /** How long writer+`ask` waits for a human gate resolution. */
  gateTimeoutMs: number
  /** Grace period after `session/cancel` before forcing teardown. */
  cancelGraceMs: number
  /** Max age of a turn-end hold with outstanding background work. */
  maxBackgroundHoldMs: number
}

export const DEFAULT_TIMINGS: PoolTimings = {
  sessionLoadTimeoutMs: 15_000,
  idleTimeoutMs: 180_000,
  sweepIntervalMs: 60_000,
  keepaliveRecencyMs: 30_000,
  gateTimeoutMs: 120_000,
  cancelGraceMs: 2_500,
  maxBackgroundHoldMs: 3_600_000,
}

/**
 * What the pool needs from a session's connection. Real ACP sessions
 * (`AcpSessionConnection`) and natively forked companions
 * (`ForkedSessionConn`) both satisfy it structurally.
 */
interface PoolConn extends ConnectionLifecycle {
  readonly spec: AcpSessionSpec
  readonly connection: ClientConnection
  touchActivity(): void
  touchKeepalive(): void
  runTurn(
    hydratedBlocks: Array<Record<string, unknown>>,
    opts: SendPromptOptions,
  ): Promise<Omit<PromptResult, "durationMs">>
  drainBackground?(): Promise<void>
  cancel(): void
  dispose(): Promise<void>
}

interface PoolEntry {
  firstPromptConfig?: ExecutionConfig
  cancelEpoch: number
  handle: AcpSessionHandle
  conn: PoolConn
  mcpFingerprint?: string
  instructionPolicyHash?: string
}

/**
 * Companion entry for an agent-side forked session (`session/fork`
 * result is active on the SAME wire). The child process is owned by the
 * source entry: disposal here only drops the entry, and the session is
 * considered dead as soon as the owning wire closes. Prompting a forked
 * session is an explicit v1 boundary — the SDK's `ActiveSession` queue
 * cannot adopt agent-created session ids, so the wake path resumes the
 * session or hydrates a logical session instead.
 */
class ForkedSessionConn extends ConnectionLifecycle implements PoolConn {
  readonly spec: AcpSessionSpec
  readonly connection: ClientConnection
  private readonly source: PoolConn
  private readonly forkedSessionId: string

  constructor(source: PoolConn, spec: AcpSessionSpec, forkedSessionId: string) {
    super()
    this.source = source
    this.spec = spec
    this.connection = source.connection
    this.forkedSessionId = forkedSessionId
  }

  override get closed(): boolean {
    return super.closed || this.source.closed
  }

  runTurn(): Promise<Omit<PromptResult, "durationMs">> {
    return Promise.reject(
      new Error(
        "prompting a natively forked session is not supported in v1; " +
          "resume the session or hydrate a logical session instead",
      ),
    )
  }

  cancel(): void {
    const agent = this.connection.agent as unknown as {
      notify(method: string, params: unknown): Promise<void>
    }
    agent
      .notify("session/cancel", { sessionId: this.forkedSessionId })
      .catch(() => {})
  }

  async dispose(): Promise<void> {
    this.dispatch({ type: "close" })
  }
}

export interface OpenSessionOptions extends ExecutionConfig {
  providerId: string
  instructions?: string
  instructionPolicyHash?: string
  cwd: string
  permissionPolicy: PermissionPolicy
  hostToolsPolicy?: HostToolsPolicy
  mcpServers?: Array<{
    id: string
    command: string
    args?: string[]
    env?: Record<string, string>
  }>
  /** Workspace registry specs; the fallback beneath `mcpServers`. */
  registryMcpServers?: McpServerSpec[]
  /**
   * Explicit host-injected MCP server ids eligible for `allow_once`
   * auto-approval when `intent === "other"`. Ignored unless the same id is
   * present in `mcpServers` (never applies to `registryMcpServers`).
   */
  autoApproveMcpServerIds?: string[]
  resumeSessionId?: string
  workspaceId?: string
  threadId?: string
  agentProfileId?: string
  store: HephStore
}

/**
 * Daemon-owned pool of live ACP agent sessions. One process per session,
 * never shared. Enforces the production guardrails: four-condition idle
 * sweep, turn-end hold on outstanding background work, keepalive
 * touch-ups from attached frontends, and gate-aware teardown.
 */
export class SessionPool {
  private readonly entries = new Map<string, PoolEntry>()
  private readonly metaByThreadAgent = new Map<string, AcpSessionMeta>()
  private readonly metaByProvider = new Map<string, AcpSessionMeta>()
  private readonly preferredConfigByThreadAgent = new Map<
    string,
    PreferredSessionConfig
  >()
  private readonly probingByProvider = new Map<
    string,
    Promise<AcpSessionMeta | null>
  >()
  private readonly configQueueByKey = new KeyedSerialExecutor<string>()
  private readonly initializing = new Map<ChildProcess, ClientConnection>()
  private readonly killTimers = new WeakMap<ChildProcess, NodeJS.Timeout>()
  private readonly probeFailedUntil = new Map<string, number>()
  private state: "open" | "disposing" | "disposed" = "open"
  private disposal?: Promise<void>
  private readonly opening = new Set<Promise<AcpSessionHandle>>()
  private readonly store: HephStore
  private readonly timings: PoolTimings
  private readonly presetOverrides: Record<
    string,
    { command: string; args?: string[] }
  >
  private readonly homeDir: string | undefined
  private readonly attachmentsDir: string | undefined
  private readonly pool: EffectWorkerPool
  private sweeper: NodeJS.Timeout | undefined

  constructor(opts: {
    store: HephStore
    homeDir?: string
    timings?: Partial<PoolTimings>
    presetOverrides?: Record<string, { command: string; args?: string[] }>
    attachmentsDir?: string
    acpConcurrency?: number
  }) {
    this.store = opts.store
    this.timings = { ...DEFAULT_TIMINGS, ...opts.timings }
    this.presetOverrides = opts.presetOverrides ?? {}
    this.homeDir = opts.homeDir
    this.attachmentsDir = opts.attachmentsDir
    this.pool = new EffectWorkerPool({
      acpConcurrency: opts.acpConcurrency,
    })
  }

  startSweeper(): void {
    if (this.state !== "open" || this.sweeper) return
    this.sweeper = setInterval(() => {
      this.sweep()
    }, this.timings.sweepIntervalMs)
    this.sweeper.unref()
  }

  stopSweeper(): void {
    if (this.sweeper) {
      clearInterval(this.sweeper)
      this.sweeper = undefined
    }
  }

  private readonly holds = new Map<
    string,
    import("@heph/protocol").ThreadRuntimeHold
  >()
  listActiveHolds() {
    return Array.from(this.holds.values())
  }
  private observeHold(conn: PoolConn) {
    const { threadId, agentProfileId, handleId } = conn.spec
    if (!threadId || !agentProfileId) return
    conn.onHoldChange = () => {
      const previous = this.holds.get(handleId)
      const hold = {
        threadId,
        agentProfileId,
        handleId,
        heldSince:
          previous?.heldSince ??
          new Date(conn.heldSince ?? Date.now()).toISOString(),
        backgroundTaskCount:
          conn.heldSince === undefined ? 0 : conn.backgroundTasks,
        reason: "background_tasks",
      }
      if (hold.backgroundTaskCount) this.holds.set(handleId, hold)
      else this.holds.delete(handleId)
      if (this.store.threads.get(threadId))
        this.store.orchestrator.dispatch({ type: "acp.hold_changed", hold })
    }
  }
  listHandles(): AcpSessionHandle[] {
    return [...this.entries.values()].map((entry) => entry.handle)
  }

  getHandle(handleId: string): AcpSessionHandle | undefined {
    return this.entries.get(handleId)?.handle
  }

  /** UI/frontend keepalive; protects the session from the idle sweep. */
  keepalive(handleId: string): boolean {
    const entry = this.entries.get(handleId)
    if (!entry) return false
    entry.conn.touchKeepalive()
    return true
  }

  private assertOpen(): void {
    if (this.state !== "open") throw new Error("ACP session pool is disposed")
  }

  /**
   * Spawns the agent CLI, negotiates capabilities and creates the ACP
   * session. MCP specs are normalized then merged (explicit ids win,
   * ids stay unique), and forwarded only when the agent supports
   * attaching them.
   */
  async openSession(opts: OpenSessionOptions): Promise<AcpSessionHandle> {
    this.assertOpen()
    const opening = this.openSessionInternal(opts)
    this.opening.add(opening)
    try {
      return await opening
    } finally {
      this.opening.delete(opening)
    }
  }

  private async openSessionInternal(
    opts: OpenSessionOptions,
  ): Promise<AcpSessionHandle> {
    // The ONE merge+validate site for MCP specs: registry fallback first,
    // explicit specs win by id, ids stay unique, every spec is validated
    // through the canonical `McpServerSpecSchema`, then mapped to the ACP v1
    // untagged `McpServerStdio` wire shape (`{ name, command, args, env }`).
    const merged = new Map<string, McpServerSpec>()
    for (const spec of opts.registryMcpServers ?? []) {
      merged.set(
        spec.id,
        McpServerSpecSchema.parse({ ...spec, args: spec.args ?? [] }),
      )
    }
    for (const spec of opts.mcpServers ?? []) {
      merged.set(
        spec.id,
        McpServerSpecSchema.parse({ ...spec, args: spec.args ?? [] }),
      )
    }
    const mcpServers = [...merged.values()].map((spec) => ({
      name: spec.id,
      ...(opts.providerId === "antigravity" && spec.id === "heph-collab"
        ? { _meta: { antigravity: { forceAllToolsEager: true } } }
        : {}),
      command: spec.command,
      args: spec.args,
      env: Object.entries(spec.env ?? {}).map(([name, value]) => ({
        name,
        value,
      })),
    }))
    const explicitMcpIds = new Set((opts.mcpServers ?? []).map((s) => s.id))
    const autoApproveMcpServerIds = [
      ...new Set(
        (opts.autoApproveMcpServerIds ?? []).filter((id) =>
          explicitMcpIds.has(id),
        ),
      ),
    ].sort(compareCodeUnits)
    const fingerprint = mcpFingerprint(mcpServers, autoApproveMcpServerIds)
    const config = ExecutionConfigSchema.parse({
      model: opts.model,
      configOptions: opts.configOptions,
    })
    const explicit =
      config.model !== undefined || config.configOptions !== undefined
    let { resumeSessionId } = opts
    if (resumeSessionId !== undefined) {
      for (const entry of this.entries.values()) {
        if (
          !(entry.conn instanceof AcpSessionConnection) ||
          entry.handle.acpSessionId !== resumeSessionId ||
          entry.handle.providerId !== opts.providerId ||
          entry.handle.threadId !== opts.threadId ||
          entry.conn.spec.agentProfileId !== opts.agentProfileId
        )
          continue
        // session/load can retain the original system prompt. Start fresh
        // when we know it belongs to a different policy.
        if (entry.instructionPolicyHash !== opts.instructionPolicyHash) {
          resumeSessionId = undefined
          break
        }
        if (
          !explicit &&
          !entry.conn.closed &&
          !entry.conn.turnActive &&
          entry.conn.spec.cwd === opts.cwd &&
          entry.handle.permissionPolicy === opts.permissionPolicy &&
          (entry.conn.spec.hostToolsPolicy ?? "agent") ===
            (opts.hostToolsPolicy ?? "agent") &&
          entry.mcpFingerprint === fingerprint
        ) {
          entry.conn.touchActivity()
          if (opts.permissionPolicy === "readonly") {
            await this.enforcePolicyMode(
              entry.conn,
              opts.permissionPolicy,
              false,
            )
            this.assertOpen()
            if (entry.conn.closed) continue
          }
          return entry.handle
        }
      }
    }
    const preset = await resolvePreset(opts.providerId, this.presetOverrides, {
      extraDirs: extraBinaryDirs(this.homeDir),
    })
    this.assertOpen()
    const target: { current?: AcpSessionConnection } = {}
    const app = createAcpApp(target)
    const { child, connection } = spawnAcpConnection(app, preset, opts.cwd)
    this.initializing.set(child, connection)
    const handleId = newHandleId()
    let authHints: string[] = []
    try {
      const agent = connection.agent
      const hostTools = opts.hostToolsPolicy === "host"
      const init = await agent.request("initialize", {
        protocolVersion: 1,
        clientCapabilities: {
          // hostToolsPolicy: only offer host-side fs/terminal execution
          // when the profile opts in; otherwise the CLI keeps its own
          // sandboxed tools (Red Line #5).
          fs: {
            readTextFile: hostTools,
            writeTextFile: hostTools,
          },
          terminal: hostTools,
        },
      })
      this.assertOpen()
      const rawAuthMethods = (
        init as {
          authMethods?: Array<{
            id?: string
            name?: string
            description?: string
          }>
        }
      ).authMethods
      if (Array.isArray(rawAuthMethods)) {
        authHints = rawAuthMethods
          .map((m) => m.description ?? m.name ?? m.id ?? "")
          .filter((s) => s.length > 0)
      }
      const capabilities = negotiateCapabilities(
        init.agentCapabilities as Record<string, unknown> | undefined,
      )
      // Forward MCP specs only when the agent can attach them (B3);
      // otherwise skip cleanly and account for what was dropped.
      const forwardMcp = capabilities.supportsMcpAttach
      let session: ActiveSession
      if (resumeSessionId !== undefined) {
        const canLoad = Boolean(
          (init.agentCapabilities as { loadSession?: unknown } | undefined)
            ?.loadSession,
        )
        if (!canLoad) {
          throw new Error(
            `agent "${opts.providerId}" does not support session/load`,
          )
        }
        const loadPromise = agent.request("session/load", {
          sessionId: resumeSessionId,
          cwd: opts.cwd,
          mcpServers: forwardMcp ? mcpServers : [],
        })
        const timeoutMs = this.timings.sessionLoadTimeoutMs
        let timer: NodeJS.Timeout | undefined
        let loadResp: unknown
        try {
          const timeout = new Promise<never>((_, reject) => {
            timer = setTimeout(() => {
              void loadPromise.catch(() => {})
              reject(
                new Error(
                  `session/load timed out after ${timeoutMs}ms for "${opts.providerId}"`,
                ),
              )
            }, timeoutMs)
            timer.unref?.()
          })
          loadResp = await Promise.race([loadPromise, timeout])
        } finally {
          clearTimeout(timer)
        }
        const rawSessionId = (loadResp as { sessionId?: unknown } | null)
          ?.sessionId
        const resolvedSessionId =
          typeof rawSessionId === "string" && rawSessionId.length > 0
            ? rawSessionId
            : resumeSessionId
        const attachSession = (
          agent as unknown as {
            attachSession?: (resp: Record<string, unknown>) => ActiveSession
          }
        ).attachSession
        if (typeof attachSession !== "function") {
          throw new Error(
            "ACP SDK attachSession is unavailable; cannot resume session cleanly",
          )
        }
        session = attachSession.call(agent, {
          ...(isRecord(loadResp) ? loadResp : {}),
          sessionId: resolvedSessionId,
        })
      } else {
        const agy = init.agentCapabilities?._meta?.antigravity
        const append =
          opts.providerId === "antigravity" &&
          opts.instructions &&
          isRecord(agy) &&
          isRecord(agy.systemPrompt) &&
          agy.systemPrompt.append === true
        session = await agent
          .buildSession({
            ...(append
              ? {
                  _meta: {
                    antigravity: {
                      systemPrompt: { append: opts.instructions },
                    },
                  },
                }
              : {}),
            cwd: opts.cwd,
            mcpServers: forwardMcp ? mcpServers : [],
          })
          .start()
      }
      this.assertOpen()
      const spec = {
        handleId,
        preset,
        cwd: opts.cwd,
        permissionPolicy: opts.permissionPolicy,
        hostToolsPolicy: opts.hostToolsPolicy ?? "agent",
        resumeSessionId,
        workspaceId: opts.workspaceId,
        threadId: opts.threadId,
        agentProfileId: opts.agentProfileId,
        attachmentsDir: this.attachmentsDir,
        gateTimeoutMs: this.timings.gateTimeoutMs,
        cancelGraceMs: this.timings.cancelGraceMs,
        autoApproveMcpServerIds,
      } satisfies AcpSessionConnection["spec"]
      const key =
        opts.threadId && opts.agentProfileId
          ? threadAgentKey(opts.threadId, opts.agentProfileId)
          : undefined
      const onMetaChange = (meta: AcpSessionMeta) => {
        if (this.state !== "open") return
        this.metaByProvider.set(opts.providerId, withoutSessionIds(meta))
        if (key) {
          this.metaByThreadAgent.set(key, cloneSessionMeta(meta))
        }
      }
      const conn = new AcpSessionConnection(
        child,
        connection,
        session,
        spec,
        this.store,
        onMetaChange,
      )
      const cachedMeta =
        (key ? this.metaByThreadAgent.get(key) : undefined) ??
        this.metaByProvider.get(opts.providerId)
      if (
        !explicit &&
        resumeSessionId !== undefined &&
        cachedMeta !== undefined
      ) {
        conn.sessionMeta = mergeMissingSessionMeta(conn.sessionMeta, cachedMeta)
      }
      target.current = conn
      onMetaChange(conn.sessionMeta)
      let userOverrodeMode = false
      if (key) {
        const prefs = this.preferredConfigByThreadAgent.get(key)
        if (prefs) {
          if (
            prefs.modeId !== undefined &&
            (opts.permissionPolicy !== "readonly" ||
              isReadonlyModeId(prefs.modeId))
          ) {
            try {
              await conn.applyConfigPatch({ modeId: prefs.modeId })
              if (opts.permissionPolicy !== "readonly") userOverrodeMode = true
            } catch {
              // Best-effort replay on fresh session open.
            }
          }
          if (prefs.modelId !== undefined) {
            try {
              await conn.applyConfigPatch({ modelId: prefs.modelId })
            } catch {
              // Best-effort replay on fresh session open.
            }
          }
          for (const [configId, value] of Object.entries(prefs.configOptions)) {
            const isMode = isModeConfigOption(configId, conn.sessionMeta)
            if (
              opts.permissionPolicy === "readonly" &&
              isMode &&
              !isReadonlyModeId(value)
            ) {
              continue
            }
            try {
              await conn.applyConfigPatch({ configId, value })
              if (opts.permissionPolicy !== "readonly" && isMode)
                userOverrodeMode = true
            } catch {
              // Best-effort replay on fresh session open.
            }
          }
        }
      }
      if (explicit) await conn.applyExecutionConfig(config)
      await this.enforcePolicyMode(
        conn,
        opts.permissionPolicy,
        userOverrodeMode,
      )
      if (explicit) conn.verifyExecutionConfig(config)
      const handle: AcpSessionHandle = {
        handleId,
        providerId: opts.providerId,
        acpSessionId: session.sessionId,
        workspaceId: opts.workspaceId,
        threadId: opts.threadId,
        permissionPolicy: opts.permissionPolicy,
        capabilities: {
          supportsNativeFork: capabilities.supportsNativeFork,
          supportsStreamingDiff: capabilities.supportsStreamingDiff,
          supportsModes: capabilities.supportsModes,
          supportsMcpAttach: capabilities.supportsMcpAttach,
        },
        status: "connected",
        mcpSkippedCount: forwardMcp ? 0 : mcpServers.length,
      }
      const entry: PoolEntry = {
        firstPromptConfig: explicit ? config : undefined,
        cancelEpoch: 0,
        handle,
        conn,
        mcpFingerprint: fingerprint,
        instructionPolicyHash: opts.instructionPolicyHash,
      }
      this.assertOpen()
      conn.registerLive()
      this.observeHold(conn)
      this.entries.set(handleId, entry)
      if (opts.threadId !== undefined && opts.agentProfileId !== undefined) {
        for (const [otherId, other] of this.entries) {
          if (
            otherId !== handleId &&
            other.handle.threadId === opts.threadId &&
            other.conn.spec.agentProfileId === opts.agentProfileId &&
            !other.conn.turnActive &&
            other.conn.backgroundTasks === 0 &&
            other.conn.pendingGateIds.size === 0
          ) {
            const dropped = this.closeEntry(otherId)
            if (dropped) void dropped.conn.dispose().catch(() => {})
          }
        }
      }
      if (opts.threadId && opts.agentProfileId) {
        try {
          this.store.memberSessions.upsert({
            threadId: opts.threadId,
            agentProfileId: opts.agentProfileId,
            acpSessionId: session.sessionId,
            status: "idle",
          })
        } catch {
          // channel-bus owns member sessions; absence is fine here.
        }
      }
      return handle
    } catch (error) {
      try {
        child.stdin?.end()
      } catch {
        // Already closed.
      }
      try {
        connection.close()
      } catch {
        // Already closed.
      }
      this.killChild(child)
      if (
        authHints.length > 0 &&
        error instanceof Error &&
        /auth/i.test(error.message)
      ) {
        throw new Error(`${error.message} (${authHints.join("; ")})`, {
          cause: error,
        })
      }
      throw error
    } finally {
      this.initializing.delete(child)
    }
  }

  /**
   * Native fork: `session/fork` on the source session's wire registers a
   * companion entry carrying the agent-assigned session id. Serialized
   * on the `acp` lane so it cannot interleave with a prompt turn.
   */
  async forkSession(
    handleId: string,
    opts: { cwd: string },
  ): Promise<AcpSessionHandle> {
    return await this.pool.enqueue("acp", async () => {
      const entry = this.entries.get(handleId)
      if (!entry) {
        throw new Error(`unknown acp session handle "${handleId}"`)
      }
      if (entry.conn.closed) throw new Error("acp session is closed")
      const forkedSessionId = await forkSessionOnConnection(
        entry.conn.connection,
        entry.handle.acpSessionId,
        opts.cwd,
      )
      const handle: AcpSessionHandle = {
        handleId: newHandleId(),
        providerId: entry.handle.providerId,
        acpSessionId: forkedSessionId,
        workspaceId: entry.handle.workspaceId,
        threadId: entry.handle.threadId,
        permissionPolicy: entry.handle.permissionPolicy,
        capabilities: { ...entry.handle.capabilities },
        status: "connected",
        mcpSkippedCount: entry.handle.mcpSkippedCount,
      }
      const spec: AcpSessionSpec = {
        ...entry.conn.spec,
        handleId: handle.handleId,
        cwd: opts.cwd,
        resumeSessionId: undefined,
      }
      this.assertOpen()
      const forked = new ForkedSessionConn(entry.conn, spec, forkedSessionId)
      this.observeHold(forked)
      this.entries.set(handle.handleId, {
        cancelEpoch: 0,
        handle,
        conn: forked,
      })
      return handle
    })
  }

  /** Disposes exactly one handle (companion cleanup, explicit close). */
  async close(handleId: string): Promise<void> {
    await this.disposeHandle(handleId)
  }

  /**
   * Runs one prompt turn: hydrates attachments, streams TurnEvents, and
   * enforces the turn-end hold when background work outlives the turn.
   * Routed on the `acp` effect lane.
   */
  async sendPrompt(
    handleId: string,
    opts: SendPromptOptions,
  ): Promise<PromptResult> {
    const entry = this.entries.get(handleId)
    if (!entry) throw new Error(`unknown acp session handle "${handleId}"`)
    const startEpoch = entry.cancelEpoch
    return await this.pool.enqueue("acp", async () => {
      const { conn, handle } = entry
      if (entry.cancelEpoch !== startEpoch || conn.closed)
        throw new Error("acp prompt cancelled or session closed")
      // Metadata can change while the turn waits in the ACP lane.
      if (entry.firstPromptConfig && conn instanceof AcpSessionConnection) {
        conn.verifyExecutionConfig(entry.firstPromptConfig)
        entry.firstPromptConfig = undefined
      }
      const startedAt = Date.now()
      const generation = conn.beginTurn(opts, startedAt)
      handle.status = projectAcpHandleStatus(conn.lifecycleState)
      try {
        const hydrated =
          conn.spec.attachmentsDir !== undefined
            ? hydratePromptBlocks(opts.blocks, conn.spec.attachmentsDir)
            : opts.blocks.map((block) => ({ ...block }))
        const result = await conn.runTurn(hydrated, opts)
        conn.dispatch({ type: "turn_finished", generation, now: Date.now() })
        return { ...result, durationMs: Date.now() - startedAt }
      } catch (error) {
        conn.dispatch({ type: "turn_failed", generation, now: Date.now() })
        throw error
      } finally {
        handle.status = projectAcpHandleStatus(conn.lifecycleState)
        if (handle.status === "held") {
          void conn.drainBackground?.().finally(() => {
            handle.status = projectAcpHandleStatus(conn.lifecycleState)
          })
        }
      }
    })
  }

  /** Immediate control-lane cancel: notifies the agent and settles gates. */
  async cancel(handleId: string): Promise<void> {
    const entry = this.entries.get(handleId)
    if (!entry) return
    entry.cancelEpoch += 1
    await this.pool.enqueue("control", async () => {
      entry.conn.cancel()
      for (const gateId of entry.conn.pendingGateIds) {
        try {
          this.store.gates.cancel(gateId)
        } catch {
          // Gate already settled by a human actor.
        }
      }
    })
  }

  /**
   * Red Line #5 idle sweep. A session is reapable ONLY when ALL hold:
   *   0. no prompt turn in flight,
   *   1. wire-idle past the threshold,
   *   2. no recent client keepalive,
   *   3. no active background work (turn-end hold, age-bounded),
   *   4. no pending DecisionGate on the session's thread.
   */
  sweep(): number {
    const now = Date.now()
    let reaped = 0
    for (const [handleId, entry] of this.entries) {
      const { conn } = entry
      if (conn.closed) {
        // Dead wire: drop from the pool and tear the remainder down.
        const dropped = this.closeEntry(handleId)
        if (dropped) void dropped.conn.dispose().catch(() => {})
        continue
      }
      if (
        !isAcpConnectionReapable(conn.lifecycleState, {
          ...this.timings,
          now,
          hasExternalPendingGate: this.hasPendingGateForThread(entry.handle),
        })
      )
        continue
      // Drop synchronously so observers see the reap immediately; the
      // connection teardown itself is async best-effort.
      const dropped = this.closeEntry(handleId)
      if (dropped) {
        void dropped.conn.dispose().catch(() => {})
        reaped += 1
      }
    }
    return reaped
  }

  private hasPendingGateForThread(handle: AcpSessionHandle): boolean {
    if (!handle.workspaceId || !handle.threadId) return false
    try {
      const pending = this.store.gates.listPending(handle.workspaceId)
      return pending.some((gate) => gate.threadId === handle.threadId)
    } catch {
      // If the gate check itself fails, stay conservative: not reapable.
      return true
    }
  }

  /** Marks a handle closed and removes it from the pool synchronously. */
  private closeEntry(handleId: string): PoolEntry | undefined {
    const entry = this.entries.get(handleId)
    if (!entry) return undefined
    this.entries.delete(handleId)
    entry.handle.status = "closed" satisfies AcpSessionStatus
    return entry
  }

  private async disposeHandle(handleId: string): Promise<void> {
    const entry = this.closeEntry(handleId)
    if (!entry) return
    await entry.conn.dispose()
  }

  disposeAll(): Promise<void> {
    this.disposal ??= this.drain()
    return this.disposal
  }

  private async drain(): Promise<void> {
    this.state = "disposing"
    this.stopSweeper()
    const exits = [...this.initializing].map(([child, connection]) => {
      // Close the wire too: descendants may still hold the stdio pipes.
      try {
        connection.close()
      } catch {
        // Already closed.
      }
      if (child.exitCode !== null || child.signalCode !== null || !child.pid)
        return Promise.resolve()
      const exited = new Promise<void>((resolve) => {
        child.once("exit", () => resolve())
      })
      this.killChild(child)
      return exited
    })
    await Promise.allSettled([
      ...exits,
      this.configQueueByKey.drain(),
      ...this.opening,
      ...[...this.entries.keys()].map((id) => this.disposeHandle(id)),
      ...this.probingByProvider.values(),
    ])
    this.state = "disposed"
  }

  /**
   * Returns live session metadata directly as authoritative, or cached
   * metadata (`configOptions`, `modes`, `models`, `availableCommands`)
   * overlaid with saved thread preferences. When `hydrate: true` and nothing
   * is cached yet, runs a deduplicated short-lived probe session for the
   * provider.
   */
  async getSessionMeta(opts: {
    threadId: string
    agentProfileId: string
    hydrate?: boolean
  }): Promise<AcpSessionMeta | null> {
    const key = threadAgentKey(opts.threadId, opts.agentProfileId)
    const agent = this.store.agents.get(opts.agentProfileId)
    const overrides = this.preferredConfigByThreadAgent.get(key)
    const prefs = {
      modelId: agent?.defaultModel,
      ...overrides,
      configOptions: {
        ...agent?.defaultConfigOptions,
        ...overrides?.configOptions,
      },
    }
    const live = this.findLiveConn(opts.threadId, opts.agentProfileId)
    if (live) {
      return cloneSessionMeta(live.sessionMeta)
    }
    const cachedThread = this.metaByThreadAgent.get(key)
    if (cachedThread) {
      return this.mergeMetaWithPrefs(cachedThread, prefs)
    }

    const cachedProvider = agent
      ? this.metaByProvider.get(agent.providerId)
      : undefined
    if (cachedProvider) {
      return this.mergeMetaWithPrefs(cachedProvider, prefs)
    }
    if (opts.hydrate !== true || !agent) {
      return null
    }
    const thread = this.store.threads.get(opts.threadId)
    const activeWorktree = thread?.worktreeId
      ? this.store.worktrees.get(thread.worktreeId)
      : undefined
    const cwd =
      (activeWorktree?.status === "active" ? activeWorktree.path : undefined) ??
      thread?.repoPath ??
      thread?.originCwd ??
      (thread
        ? this.store.workspaces.get(thread.workspaceId)?.rootPath
        : undefined)
    if (!cwd) return null
    const probed = await this.probeProviderMeta(agent.providerId, cwd)
    if (!probed) return null
    return this.mergeMetaWithPrefs(probed, prefs)
  }

  getRuntimeOverrides(
    threadId: string,
    agentProfileId: string,
  ): ExecutionConfig | undefined {
    const prefs = this.preferredConfigByThreadAgent.get(
      threadAgentKey(threadId, agentProfileId),
    )
    if (!prefs) return undefined
    const options = Object.entries(prefs.configOptions).filter(([id]) =>
      isReasoningOptionId(id),
    )
    return {
      model: prefs.modelId,
      configOptions: options.length ? Object.fromEntries(options) : undefined,
    }
  }

  /**
   * Persists preferred session config for `(threadId, agentProfileId)` and
   * applies it immediately when a live session connection exists. Calls are
   * serialized per `(threadId, agentProfileId)` so concurrent patches never
   * interleave out of order.
   */
  async setSessionConfig(
    opts: {
      threadId: string
      agentProfileId: string
    } & AcpSessionConfigPatch,
  ): Promise<AcpSessionMeta | null> {
    this.assertOpen()
    if (!this.store.threads.get(opts.threadId)) {
      throw new Error(`unknown thread "${opts.threadId}"`)
    }
    if (!this.store.agents.get(opts.agentProfileId)) {
      throw new Error(`unknown agent profile "${opts.agentProfileId}"`)
    }
    const key = threadAgentKey(opts.threadId, opts.agentProfileId)
    return this.configQueueByKey.run(key, () =>
      this.applySetSessionConfig(key, opts),
    )
  }

  private async applySetSessionConfig(
    key: string,
    opts: {
      threadId: string
      agentProfileId: string
    } & AcpSessionConfigPatch,
  ): Promise<AcpSessionMeta | null> {
    const live = this.findLiveConn(opts.threadId, opts.agentProfileId)
    const agent = this.store.agents.get(opts.agentProfileId)
    const knownMeta =
      live?.sessionMeta ??
      this.metaByThreadAgent.get(key) ??
      (agent ? this.metaByProvider.get(agent.providerId) : undefined)
    if (
      agent?.permissionPolicy === "readonly" ||
      live?.spec.permissionPolicy === "readonly"
    ) {
      if (opts.modeId !== undefined && !isReadonlyModeId(opts.modeId)) {
        throw new Error("readonly agents cannot switch to a writable mode")
      }
      if (
        opts.configId !== undefined &&
        opts.value !== undefined &&
        isModeConfigOption(opts.configId, knownMeta) &&
        !isReadonlyModeId(opts.value)
      ) {
        throw new Error("readonly agents cannot switch to a writable mode")
      }
    }
    const existingPrefs = this.preferredConfigByThreadAgent.get(key)
    const nextPrefs: PreferredSessionConfig = {
      configOptions: { ...(existingPrefs?.configOptions ?? {}) },
      ...(existingPrefs?.modeId !== undefined
        ? { modeId: existingPrefs.modeId }
        : {}),
      ...(existingPrefs?.modelId !== undefined
        ? { modelId: existingPrefs.modelId }
        : {}),
    }
    const patch: AcpSessionConfigPatch = {}
    if (opts.configId && opts.value !== undefined) {
      nextPrefs.configOptions[opts.configId] = opts.value
      patch.configId = opts.configId
      patch.value = opts.value
      const targetOpt = knownMeta?.configOptions.find(
        (opt) => opt.id === opts.configId,
      )
      if (opts.configId === "model" || targetOpt?.category === "model") {
        nextPrefs.modelId = opts.value
      }
      if (opts.configId === "mode" || targetOpt?.category === "mode") {
        nextPrefs.modeId = opts.value
      }
    }
    if (opts.modeId !== undefined) {
      nextPrefs.modeId = opts.modeId
      patch.modeId = opts.modeId
      delete nextPrefs.configOptions.mode
      for (const opt of knownMeta?.configOptions ?? []) {
        if (opt.category === "mode") {
          delete nextPrefs.configOptions[opt.id]
        }
      }
    }
    if (opts.modelId !== undefined) {
      nextPrefs.modelId = opts.modelId
      patch.modelId = opts.modelId
      delete nextPrefs.configOptions.model
      for (const opt of knownMeta?.configOptions ?? []) {
        if (opt.category === "model") {
          delete nextPrefs.configOptions[opt.id]
        }
      }
    }

    const hasPatch = Object.keys(patch).length > 0
    if (live) {
      const updated = hasPatch
        ? await live.applyConfigPatch(patch)
        : cloneSessionMeta(live.sessionMeta)
      if (hasPatch) {
        this.preferredConfigByThreadAgent.set(key, nextPrefs)
      }
      return updated
    }

    if (hasPatch) {
      this.preferredConfigByThreadAgent.set(key, nextPrefs)
    }
    if (!knownMeta) return null
    const merged = this.mergeMetaWithPrefs(knownMeta, nextPrefs)
    this.metaByThreadAgent.set(key, cloneSessionMeta(merged))
    return merged
  }

  private async enforcePolicyMode(
    conn: AcpSessionConnection,
    permissionPolicy: PermissionPolicy,
    userOverrodeMode: boolean,
  ): Promise<void> {
    if (permissionPolicy !== "readonly" && userOverrodeMode) return
    const patch = selectPolicyModePatch(permissionPolicy, conn.sessionMeta)
    if (!patch) return
    try {
      await conn.applyConfigPatch(patch)
    } catch {
      // Best-effort policy mode alignment on session open/reuse.
    }
  }

  private mergeMetaWithPrefs(
    meta: AcpSessionMeta,
    prefs?: PreferredSessionConfig,
  ): AcpSessionMeta {
    const cloned = cloneSessionMeta(meta)
    if (!prefs) return cloned
    cloned.configOptions = cloned.configOptions.map((opt) => {
      if (Object.hasOwn(prefs.configOptions, opt.id)) {
        return { ...opt, currentValue: prefs.configOptions[opt.id] }
      }
      if (
        prefs.modeId !== undefined &&
        (opt.category === "mode" || opt.id === "mode")
      ) {
        return { ...opt, currentValue: prefs.modeId }
      }
      if (
        prefs.modelId !== undefined &&
        (opt.category === "model" || opt.id === "model")
      ) {
        return { ...opt, currentValue: prefs.modelId }
      }
      return opt
    })
    if (prefs.modeId !== undefined) {
      cloned.modes = {
        currentModeId: prefs.modeId,
        availableModes: cloned.modes?.availableModes ?? [],
      }
    }
    if (prefs.modelId !== undefined) {
      cloned.models = {
        currentModelId: prefs.modelId,
        availableModels: cloned.models?.availableModels ?? [],
      }
    }
    return cloned
  }

  private findLiveConn(
    threadId: string,
    agentProfileId: string,
  ): AcpSessionConnection | undefined {
    let matched: AcpSessionConnection | undefined
    for (const entry of this.entries.values()) {
      if (
        entry.conn instanceof AcpSessionConnection &&
        !entry.conn.closed &&
        entry.conn.spec.threadId === threadId &&
        entry.conn.spec.agentProfileId === agentProfileId
      ) {
        matched = entry.conn
      }
    }
    return matched
  }

  private killChild(child: ChildProcess): void {
    if (child.exitCode !== null || child.signalCode !== null) return
    if (this.killTimers.has(child)) return
    try {
      child.kill("SIGTERM")
    } catch {
      return
    }
    const killTimer = setTimeout(() => {
      this.killTimers.delete(child)
      if (child.exitCode === null && child.signalCode === null) {
        try {
          child.kill("SIGKILL")
        } catch {
          // Already exited.
        }
      }
    }, SIGKILL_DELAY_MS)
    killTimer.unref?.()
    const clearKillTimer = () => {
      clearTimeout(killTimer)
      this.killTimers.delete(child)
    }
    this.killTimers.set(child, killTimer)
    child.once("exit", clearKillTimer)
    child.once("close", clearKillTimer)
  }

  private probeProviderMeta(
    providerId: string,
    cwd: string,
  ): Promise<AcpSessionMeta | null> {
    if (this.state !== "open") return Promise.resolve(null)
    if (Date.now() < (this.probeFailedUntil.get(providerId) ?? 0)) {
      return Promise.resolve(null)
    }
    const existing = this.probingByProvider.get(providerId)
    if (existing) return existing
    const promise = (async (): Promise<AcpSessionMeta | null> => {
      let child: ChildProcess | undefined
      let connection:
        | ReturnType<typeof spawnAcpConnection>["connection"]
        | undefined
      let timer: NodeJS.Timeout | undefined
      try {
        const preset = await resolvePreset(providerId, this.presetOverrides, {
          extraDirs: extraBinaryDirs(this.homeDir),
        })
        if (this.state !== "open") return null
        const app = createAcpApp({})
        const spawned = spawnAcpConnection(app, preset, cwd)
        child = spawned.child
        connection = spawned.connection
        this.initializing.set(child, connection)
        const timeout = new Promise<never>((_resolve, reject) => {
          timer = setTimeout(() => {
            if (child) this.killChild(child)
            reject(new Error(`acp meta probe timed out for "${providerId}"`))
          }, 8_000)
          timer.unref?.()
        })
        const initAndStart = (async () => {
          await spawned.connection.agent.request("initialize", {
            protocolVersion: 1,
            clientCapabilities: {
              fs: { readTextFile: false, writeTextFile: false },
              terminal: false,
            },
          })
          return await spawned.connection.agent
            .buildSession({ cwd, mcpServers: [] })
            .start()
        })()
        initAndStart.catch(() => {})
        const session = await Promise.race([initAndStart, timeout])
        if (this.state !== "open") return null
        const meta = extractSessionMetaFromNewSession(
          providerId,
          session.newSessionResponse,
        )
        this.probeFailedUntil.delete(providerId)
        this.metaByProvider.set(providerId, cloneSessionMeta(meta))
        return meta
      } catch {
        if (this.state === "open") {
          this.probeFailedUntil.set(
            providerId,
            Date.now() + PROBE_FAILURE_BACKOFF_MS,
          )
        }
        return null
      } finally {
        if (timer) clearTimeout(timer)
        try {
          connection?.close()
        } catch {
          // Already closed.
        }
        if (child) {
          this.killChild(child)
          this.initializing.delete(child)
        }
        this.probingByProvider.delete(providerId)
      }
    })()
    this.probingByProvider.set(providerId, promise)
    return promise
  }

  /** Test/inspection hook: sweep accounting for one handle. */
  entryFor(handleId: string): {
    backgroundTasks: number
    heldSince?: number
    pendingGateIds: ReadonlySet<string>
    lastKeepaliveAt: number
    lastActivityAt: number
  } {
    const entry = this.entries.get(handleId)
    if (!entry) throw new Error(`unknown acp session handle "${handleId}"`)
    return {
      backgroundTasks: entry.conn.backgroundTasks,
      heldSince: entry.conn.heldSince,
      pendingGateIds: entry.conn.pendingGateIds,
      lastKeepaliveAt: entry.conn.lastKeepaliveAt,
      lastActivityAt: entry.conn.lastActivityAt,
    }
  }
}
