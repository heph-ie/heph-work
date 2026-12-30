import type { ActiveSession } from "@agentclientprotocol/sdk"
import {
  canonicalizeExistingAncestor,
  KeyedSerialExecutor,
} from "@heph/node-kit"
import type {
  AgentProfile,
  HostToolsPolicy,
  PermissionPolicy,
} from "@heph/protocol"
import {
  type ExecutionConfig,
  ExecutionConfigSchema,
  isAcpConnectionReapable,
  isReadonlyNativeMode,
  isReasoningOptionId,
  type McpServerSpec,
  McpServerSpecSchema,
  projectAcpHandleStatus,
} from "@heph/protocol"
import { EffectWorkerPool, type HephStore } from "@heph/store"
import {
  AcpSessionConnection,
  ConnectionLifecycle,
  cloneSessionMeta,
  closeAcpTransport,
  createAcpApp,
  forkSessionOnConnection,
  hydratePromptBlocks,
  isRecord,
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
  ForkSessionReference,
  OwnedSessionHandle,
  PromptResult,
  SendPromptOptions,
} from "./contract.js"
import { extraBinaryDirs, resolvePreset } from "./presets.js"
import { probeFailure, probeTransientAcpSession } from "./transient-session.js"

type ProbeFailure = ReturnType<typeof probeFailure>
type ProbeResult = AcpSessionMeta | ProbeFailure | null
interface SessionMetaRequest {
  threadId: string
  agentProfileId: string
  hydrate?: boolean
  retryProbe?: boolean
}

const PROBE_FAILURE_BACKOFF_MS = 30_000

interface PreferredSessionConfig {
  configOptions: Record<string, string>
  modeId?: string
  modelId?: string
}

function threadAgentKey(threadId: string, agentProfileId: string): string {
  return `${threadId}:${agentProfileId}`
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
  return {
    ...current,
    configOptions:
      current.configOptions.length > 0
        ? current.configOptions
        : fallback.configOptions,
    modes: current.modes ?? fallback.modes,
    models: current.models ?? fallback.models,
    availableCommands:
      current.availableCommands.length > 0
        ? current.availableCommands
        : fallback.availableCommands,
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

interface OwnedEntry {
  kind: "owned"
  handle: OwnedSessionHandle
  conn: AcpSessionConnection
  cachedMeta?: AcpSessionMeta
  pendingConfigs: ExecutionConfig[]
  nextOperation: number
  queued: Map<number, { config?: ExecutionConfig; cancel(): void }>
  mcpFingerprint: string
  instructionPolicyHash?: string
}

// A fork is a session id on another wire. Only the owner can run turns.
// Track independent keepalive and expiry without creating a second transport.
interface ForkReference {
  kind: "fork_reference"
  handle: ForkSessionReference
  source: Pick<AcpSessionConnection, "closed">
  conn: ConnectionLifecycle
}

type PoolEntry = OwnedEntry | ForkReference

function cancelQueued(entry: OwnedEntry): void {
  for (const operation of entry.queued.values()) operation.cancel()
  entry.queued.clear()
}

function isLive(conn: AcpSessionConnection): boolean {
  return (
    !conn.closed &&
    !conn.connection.signal.aborted &&
    conn.child.exitCode === null &&
    conn.child.signalCode === null
  )
}

function idleWithConfig(entry: OwnedEntry, config: ExecutionConfig): boolean {
  const { conn } = entry
  if (
    !isLive(conn) ||
    conn.turnActive ||
    conn.backgroundTasks ||
    conn.pendingGateIds.size ||
    entry.queued.size
  )
    return false
  try {
    conn.verifyExecutionConfig(config, entry.cachedMeta)
    return true
  } catch {
    // Changed or missing values must take the normal strict open path.
    return false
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
    /** Host-only credentials are bound after warm admission and never
     * included in the stable server fingerprint. */
    bindEnv?: (handleId: string) => Record<string, string>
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
  private readonly metaByThreadAgent = new Map<
    string,
    { scope: string; meta: AcpSessionMeta }
  >()
  private readonly discovery = new Map<string, AcpSessionMeta>()
  private readonly preferredConfigByThreadAgent = new Map<
    string,
    PreferredSessionConfig
  >()
  private readonly probing = new Map<string, Promise<ProbeResult>>()
  private readonly sourceQueue = new KeyedSerialExecutor<string>()
  private readonly configQueueByKey = new KeyedSerialExecutor<string>()
  private readonly activeProbes = new Set<() => Promise<void>>()
  private readonly probeFailures = new Map<
    string,
    { until: number; failure: ProbeFailure }
  >()
  private state: "open" | "disposing" | "disposed" = "open"
  private disposal?: Promise<void>
  private readonly opening = new Map<
    Promise<OwnedSessionHandle>,
    { threadId?: string; controller: AbortController }
  >()
  private readonly closing = new Map<
    string,
    { threadId?: string; done: Promise<void> }
  >()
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
  private observeHold(conn: AcpSessionConnection) {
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

  private assertOpen(signal?: AbortSignal): void {
    if (this.state !== "open") throw new Error("ACP session pool is disposed")
    signal?.throwIfAborted()
  }

  /**
   * Spawns the agent CLI, negotiates capabilities and creates the ACP
   * session. MCP specs are normalized then merged (explicit ids win,
   * ids stay unique), and forwarded only when the agent supports
   * attaching them.
   */
  async openSession(opts: OpenSessionOptions): Promise<OwnedSessionHandle> {
    this.assertOpen()
    if (opts.threadId)
      this.store.orchestrator.assertThreadAcceptingWork(opts.threadId)
    const controller = new AbortController()
    const opening = this.openSessionInternal(opts, controller.signal)
    this.opening.set(opening, { threadId: opts.threadId, controller })
    try {
      const handle = await opening
      this.assertOpen(controller.signal)
      return handle
    } finally {
      this.opening.delete(opening)
    }
  }

  private async openSessionInternal(
    opts: OpenSessionOptions,
    signal: AbortSignal,
  ): Promise<OwnedSessionHandle> {
    const scope = this.discoveryKey(
      opts.providerId,
      opts.cwd,
      opts.agentProfileId
        ? this.store.agents.get(opts.agentProfileId)
        : undefined,
    )
    // The ONE merge+validate site for MCP specs: registry fallback first,
    // explicit specs win by id, ids stay unique, every spec is validated
    // through the canonical `McpServerSpecSchema`, then mapped to the ACP v1
    // untagged `McpServerStdio` wire shape (`{ name, command, args, env }`).
    const merged = new Map<string, McpServerSpec>()
    const explicitServers = new Map(
      (opts.mcpServers ?? []).map((s) => [s.id, s]),
    )
    for (const spec of [
      ...(opts.registryMcpServers ?? []),
      ...(opts.mcpServers ?? []),
    ]) {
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
    const autoApproveMcpServerIds = [
      ...new Set(
        (opts.autoApproveMcpServerIds ?? []).filter((id) =>
          explicitServers.has(id),
        ),
      ),
    ].sort(compareCodeUnits)
    const fingerprint = mcpFingerprint(mcpServers, autoApproveMcpServerIds)
    const config = ExecutionConfigSchema.parse({
      model: opts.model,
      configOptions: opts.configOptions,
    })
    const explicit =
      config.model !== undefined ||
      Object.keys(config.configOptions ?? {}).length > 0
    let { resumeSessionId } = opts
    if (resumeSessionId !== undefined) {
      for (const entry of this.entries.values()) {
        if (
          entry.kind !== "owned" ||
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
          entry.conn.spec.cwd === opts.cwd &&
          entry.handle.permissionPolicy === opts.permissionPolicy &&
          (entry.conn.spec.hostToolsPolicy ?? "agent") ===
            (opts.hostToolsPolicy ?? "agent") &&
          entry.mcpFingerprint === fingerprint &&
          idleWithConfig(entry, config)
        ) {
          entry.conn.touchActivity()
          if (opts.permissionPolicy === "readonly") {
            const abort = () => void this.disposeHandle(entry.handle.handleId)
            signal.addEventListener("abort", abort, { once: true })
            try {
              await this.enforcePolicyMode(
                entry.conn,
                opts.permissionPolicy,
                false,
              )
            } finally {
              signal.removeEventListener("abort", abort)
            }
            this.assertOpen(signal)
            if (!idleWithConfig(entry, config)) continue
          }
          if (explicit) entry.pendingConfigs.push(config)
          return entry.handle
        }
      }
    }
    const preset = await resolvePreset(opts.providerId, this.presetOverrides, {
      extraDirs: extraBinaryDirs(this.homeDir),
    })
    this.assertOpen(signal)
    const handleId = newHandleId()
    for (const server of mcpServers) {
      const bind = explicitServers.get(server.name)?.bindEnv
      if (!bind) continue
      const extra = McpServerSpecSchema.shape.env.unwrap().parse(bind(handleId))
      for (const [name, value] of Object.entries(extra))
        server.env.push({ name, value })
    }
    const target: { current?: AcpSessionConnection } = {}
    // Commands may arrive while idle or even before session/new resolves.
    // Observe them here so a first slash command need not wait for a prompt.
    let pendingCommands:
      | { sessionId: string; update: Record<string, unknown> }
      | undefined
    const app = createAcpApp(target).onNotification(
      "session/update",
      ({ params }) => {
        const { sessionId, update } = params
        if (update.sessionUpdate !== "available_commands_update") return
        if (!target.current) pendingCommands = { sessionId, update }
        else if (target.current.acpSessionId === sessionId)
          target.current.mapUpdate(update)
      },
    )
    const { child, connection } = spawnAcpConnection(app, preset, opts.cwd)
    const abort = () => void closeAcpTransport(child, connection)
    signal.addEventListener("abort", abort, { once: true })
    let authHints: string[] = []
    try {
      const agent = connection.agent
      const hostTools = opts.hostToolsPolicy === "host"
      const init = await agent.request("initialize", {
        protocolVersion: 1,
        clientCapabilities: {
          session: { compaction: {} },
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
      this.assertOpen(signal)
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
      this.assertOpen(signal)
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
      let lastCommands = "[]"
      const publishCommands = (meta: AcpSessionMeta) => {
        const { threadId, agentProfileId } = opts
        if (!threadId || !agentProfileId || !this.entries.has(handleId)) return
        const commands = JSON.stringify(meta.availableCommands)
        if (commands === lastCommands || !this.store.threads.get(threadId))
          return
        lastCommands = commands
        this.store.orchestrator.dispatch({
          type: "acp.commands_changed",
          threadId,
          agentProfileId,
        })
      }
      const onMetaChange = (meta: AcpSessionMeta) => {
        if (this.state !== "open") return
        if (key) {
          this.metaByThreadAgent.set(key, {
            scope,
            meta: cloneSessionMeta(meta),
          })
          publishCommands(meta)
        }
      }
      const conn = new AcpSessionConnection(
        child,
        connection,
        session,
        spec,
        this.store,
        onMetaChange,
        (usage) => {
          const { threadId, agentProfileId } = opts
          if (!threadId || !agentProfileId || !this.entries.has(handleId))
            return
          const member = this.store.memberSessions.getByThreadAgent(
            threadId,
            agentProfileId,
          )
          if (member?.acpSessionId === session.sessionId)
            this.store.memberSessions.updateContextUsage(member.id, usage)
        },
      )
      let cachedMeta: AcpSessionMeta | undefined
      if (
        resumeSessionId !== undefined &&
        session.sessionId === resumeSessionId
      ) {
        const cached = key
          ? this.cachedSession(key, scope, resumeSessionId)
          : undefined
        // A sparse load can omit the catalog needed to reapply defaults.
        // Never use another session's choices to admit an explicit request.
        const fallback =
          cached ?? (explicit ? undefined : this.discovery.get(scope))
        if (fallback) {
          // Keep the cached objects identifiable until live updates replace
          // them. A displayed selection alone cannot verify a future request.
          cachedMeta = cloneSessionMeta(fallback)
          conn.sessionMeta = mergeMissingSessionMeta(
            conn.sessionMeta,
            cachedMeta,
          )
        }
      }
      target.current = conn
      if (pendingCommands?.sessionId === session.sessionId)
        conn.mapUpdate(pendingCommands.update)
      else onMetaChange(conn.sessionMeta)
      pendingCommands = undefined
      let userOverrodeMode = false
      if (key) {
        const prefs = this.preferredConfigByThreadAgent.get(key)
        if (prefs) {
          if (
            prefs.modeId !== undefined &&
            (opts.permissionPolicy !== "readonly" ||
              isReadonlyNativeMode(prefs.modeId))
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
              !isReadonlyNativeMode(value)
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
      await conn.applyExecutionConfig(config, () =>
        this.enforcePolicyMode(conn, opts.permissionPolicy, userOverrodeMode),
      )
      if (explicit) conn.verifyExecutionConfig(config, cachedMeta)
      const handle: OwnedSessionHandle = {
        kind: "owned",
        handleId,
        providerId: opts.providerId,
        acpSessionId: session.sessionId,
        get availableCommands() {
          // Discovery metadata may populate the menu, but only a live
          // advertisement authorizes bypassing the normal prompt wrappers.
          const commands = conn.sessionMeta.availableCommands
          return commands === cachedMeta?.availableCommands
            ? []
            : commands.map((command) => ({ ...command }))
        },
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
        kind: "owned",
        pendingConfigs: explicit ? [config] : [],
        cachedMeta,
        nextOperation: 0,
        queued: new Map(),
        handle,
        conn,
        mcpFingerprint: fingerprint,
        instructionPolicyHash: opts.instructionPolicyHash,
      }
      this.assertOpen(signal)
      conn.registerLive()
      this.observeHold(conn)
      this.entries.set(handleId, entry)
      publishCommands(conn.sessionMeta)
      if (opts.threadId !== undefined && opts.agentProfileId !== undefined) {
        for (const [otherId, other] of this.entries) {
          if (
            other.kind === "owned" &&
            otherId !== handleId &&
            other.handle.threadId === opts.threadId &&
            other.conn.spec.agentProfileId === opts.agentProfileId &&
            !other.conn.turnActive &&
            !other.queued.size &&
            other.conn.backgroundTasks === 0 &&
            other.conn.pendingGateIds.size === 0
          ) {
            void this.disposeHandle(otherId).catch(() => {})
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
      await closeAcpTransport(child, connection)
      signal.throwIfAborted()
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
      signal.removeEventListener("abort", abort)
    }
  }

  private runOnSource<T>(handleId: string, operation: () => Promise<T>) {
    return this.sourceQueue.run(handleId, () =>
      this.pool.enqueue("acp", operation),
    )
  }

  /**
   * Native fork: `session/fork` on the source session's wire registers a
   * companion entry carrying the agent-assigned session id. Serialized
   * per source handle, since the ACP lane allows concurrent jobs.
   */
  async forkSession(
    handleId: string,
    opts: { cwd: string; sourceCurrent?: () => boolean },
  ): Promise<ForkSessionReference> {
    return await this.runOnSource(handleId, async () => {
      const entry = this.entries.get(handleId)
      if (!entry) {
        throw new Error(`unknown acp session handle "${handleId}"`)
      }
      if (entry.kind !== "owned")
        throw new Error("cannot fork a fork reference")
      if (entry.conn.closed || opts.sourceCurrent?.() === false)
        throw new Error("acp fork source changed")
      const forkedSessionId = await forkSessionOnConnection(
        entry.conn.connection,
        entry.handle.acpSessionId,
        opts.cwd,
      )
      if (this.entries.get(handleId) !== entry || entry.conn.closed)
        throw new Error("acp fork source closed")
      const handle: ForkSessionReference = {
        kind: "fork_reference",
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
      this.assertOpen()
      this.entries.set(handle.handleId, {
        kind: "fork_reference",
        source: entry.conn,
        handle,
        conn: new ConnectionLifecycle(),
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
    if (entry.kind !== "owned")
      throw new Error("resume the fork reference before prompting")
    // Bind the request before waiting on either queue. Direct callers using
    // handle ids consume explicit opens in admission order.
    const admitted = entry.pendingConfigs.shift()
    const snapshot =
      opts.executionConfig === undefined
        ? admitted
        : ExecutionConfigSchema.parse(opts.executionConfig)
    const cancelled = Promise.withResolvers<never>()
    const cancel = () => cancelled.reject(new Error("acp prompt cancelled"))
    const operationId = entry.nextOperation++
    entry.queued.set(operationId, { config: snapshot, cancel })
    const run = this.runOnSource(handleId, async () => {
      const { conn, handle } = entry
      const operation = entry.queued.get(operationId)
      entry.queued.delete(operationId)
      if (!operation || conn.closed)
        throw new Error("acp prompt cancelled or session closed")
      // Metadata can change while the turn waits in the ACP lane.
      if (operation.config)
        conn.verifyExecutionConfig(operation.config, entry.cachedMeta)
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
          void conn.drainBackground().finally(() => {
            handle.status = projectAcpHandleStatus(conn.lifecycleState)
          })
        }
      }
    })
    // A stopped queued turn must settle even if another thread holds the lane.
    try {
      return await Promise.race([run, cancelled.promise])
    } finally {
      entry.queued.delete(operationId)
    }
  }

  /** Immediate control-lane cancel: notifies the agent and settles gates. */
  async cancel(handleId: string): Promise<void> {
    const entry = this.entries.get(handleId)
    if (entry?.kind !== "owned") return
    cancelQueued(entry)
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

  cancelThread(threadId: string): Promise<void> {
    return this.stopThread(threadId, false)
  }

  disposeThread(threadId: string): Promise<void> {
    return this.stopThread(threadId, true)
  }

  private async stopThread(threadId: string, dispose: boolean): Promise<void> {
    const pending: Promise<unknown>[] = []
    for (const [opening, owner] of this.opening) {
      if (owner.threadId !== threadId) continue
      owner.controller.abort()
      pending.push(opening.catch(() => {}))
    }
    for (const closing of this.closing.values()) {
      if (closing.threadId === threadId) pending.push(closing.done)
    }
    for (const [id, entry] of this.entries) {
      if (entry.handle.threadId !== threadId) continue
      if (entry.kind === "fork_reference") {
        if (dispose) pending.push(this.disposeHandle(id))
        continue
      }
      const { conn } = entry
      const active =
        conn.turnActive || conn.backgroundTasks || conn.pendingGateIds.size
      if (!active && !entry.queued.size && !dispose) continue
      pending.push(
        this.cancel(id).then(() => {
          if (dispose || conn.backgroundTasks) return this.disposeHandle(id)
        }),
      )
    }
    await Promise.all(pending)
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
    const pendingByWorkspace = new Map<string, Set<string> | null>()
    for (const [handleId, entry] of this.entries) {
      const { conn } = entry
      if (
        conn.closed ||
        (entry.kind === "fork_reference" && entry.source.closed)
      ) {
        // Dead wire: drop from the pool and tear the remainder down.
        void this.disposeHandle(handleId).catch(() => {})
        continue
      }
      if (
        (entry.kind === "owned" && entry.queued.size) ||
        !isAcpConnectionReapable(conn.lifecycleState, {
          ...this.timings,
          now,
          hasExternalPendingGate: this.hasPendingGateForThread(
            entry.handle,
            pendingByWorkspace,
          ),
        })
      )
        continue
      // Drop synchronously so observers see the reap immediately; the
      // connection teardown itself is async best-effort.
      void this.disposeHandle(handleId).catch(() => {})
      reaped += 1
    }
    return reaped
  }

  private hasPendingGateForThread(
    { workspaceId, threadId }: AcpSessionHandle,
    pendingByWorkspace: Map<string, Set<string> | null>,
  ): boolean {
    if (!workspaceId || !threadId) return false
    let pending = pendingByWorkspace.get(workspaceId)
    if (pending === undefined) {
      try {
        pending = new Set(
          this.store.gates
            .listPending(workspaceId)
            .map((gate) => gate.threadId),
        )
      } catch {
        // A failed read protects the entire workspace for this sweep only.
        pending = null
      }
      pendingByWorkspace.set(workspaceId, pending)
    }
    return pending === null || pending.has(threadId)
  }

  /** Marks a handle closed and removes it from the pool synchronously. */
  private async disposeHandle(handleId: string): Promise<void> {
    const entry = this.entries.get(handleId)
    if (!entry) return this.closing.get(handleId)?.done
    this.entries.delete(handleId)
    entry.handle.status = "closed" satisfies AcpSessionStatus
    if (entry.kind === "fork_reference") return
    cancelQueued(entry)
    const done = entry.conn.dispose()
    this.closing.set(handleId, { threadId: entry.handle.threadId, done })
    try {
      await done
    } finally {
      this.closing.delete(handleId)
    }
  }

  disposeAll(): Promise<void> {
    this.disposal ??= this.drain()
    return this.disposal
  }

  private async drain(): Promise<void> {
    this.state = "disposing"
    this.stopSweeper()
    for (const { controller } of this.opening.values()) controller.abort()
    await Promise.allSettled([
      ...Array.from(this.activeProbes, (close) => close()),
      this.configQueueByKey.drain(),
      ...this.opening.keys(),
      ...Array.from(this.closing.values(), ({ done }) => done),
      ...[...this.entries.keys()].map((id) => this.disposeHandle(id)),
      this.pool.shutdown(),
      ...this.probing.values(),
    ])
    this.state = "disposed"
  }

  private discoveryKey(providerId: string, cwd: string, agent?: AgentProfile) {
    return JSON.stringify([
      providerId,
      canonicalizeExistingAncestor(cwd),
      this.presetOverrides[providerId],
      agent?.updatedAt,
      agent?.permissionPolicy,
      agent?.defaultModel,
      agent?.defaultConfigOptions,
    ])
  }

  private cachedSession(key: string, scope: string, sessionId?: string) {
    const cached = this.metaByThreadAgent.get(key)
    if (
      sessionId &&
      cached?.scope === scope &&
      cached.meta.acpSessionId === sessionId
    )
      return cached.meta
  }

  private discoveryContext(threadId: string, agent: AgentProfile) {
    const thread = this.store.threads.get(threadId)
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
    if (!cwd) return
    const scope = this.discoveryKey(agent.providerId, cwd, agent)
    const sessionId = this.store.memberSessions.getByThreadAgent(
      threadId,
      agent.id,
    )?.acpSessionId
    const cached =
      this.cachedSession(
        threadAgentKey(threadId, agent.id),
        scope,
        sessionId,
      ) ?? this.discovery.get(scope)
    return { cached, scope, cwd }
  }

  /**
   * Returns live session metadata directly as authoritative, or cached
   * metadata (`configOptions`, `modes`, `models`, `availableCommands`)
   * overlaid with saved thread preferences. When `hydrate: true` and nothing
   * is cached yet, runs a deduplicated short-lived probe session for the
   * provider.
   */
  async getSessionMeta(
    opts: SessionMetaRequest,
  ): Promise<AcpSessionMeta | null> {
    const result = await this.getSessionMetaResult(opts)
    return result && "error" in result ? null : result
  }

  async getSessionMetaResult(opts: SessionMetaRequest): Promise<ProbeResult> {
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
    if (!agent) return null
    const context = this.discoveryContext(opts.threadId, agent)
    if (!context) return null
    const { cached, scope, cwd } = context
    if (cached) return this.mergeMetaWithPrefs(cached, prefs)
    if (opts.hydrate !== true) return null
    const probed = await this.probeProviderMeta(
      agent.providerId,
      cwd,
      scope,
      opts.retryProbe,
    )
    if (!probed || "error" in probed) return probed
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
      (agent ? this.discoveryContext(opts.threadId, agent)?.cached : undefined)
    if (
      agent?.permissionPolicy === "readonly" ||
      live?.spec.permissionPolicy === "readonly"
    ) {
      if (opts.modeId !== undefined && !isReadonlyNativeMode(opts.modeId)) {
        throw new Error("readonly agents cannot switch to a writable mode")
      }
      if (
        opts.configId !== undefined &&
        opts.value !== undefined &&
        isModeConfigOption(opts.configId, knownMeta) &&
        !isReadonlyNativeMode(opts.value)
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
    return this.mergeMetaWithPrefs(knownMeta, nextPrefs)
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
        entry.kind === "owned" &&
        isLive(entry.conn) &&
        entry.conn.spec.threadId === threadId &&
        entry.conn.spec.agentProfileId === agentProfileId
      ) {
        matched = entry.conn
      }
    }
    return matched
  }

  private probeProviderMeta(
    providerId: string,
    cwd: string,
    scope: string,
    retry = false,
  ): Promise<ProbeResult> {
    if (this.state !== "open") return Promise.resolve(null)
    const existing = this.probing.get(scope)
    if (existing) return existing
    const cached = this.probeFailures.get(scope)
    if (!retry && cached && Date.now() < cached.until) {
      return Promise.resolve(cached.failure)
    }
    const promise = (async (): Promise<ProbeResult> => {
      let resolved = false
      try {
        const preset = await resolvePreset(providerId, this.presetOverrides, {
          extraDirs: extraBinaryDirs(this.homeDir),
        })
        if (this.state !== "open") return null
        resolved = true
        const meta = withoutSessionIds(
          await probeTransientAcpSession({
            preset,
            cwd,
            timeoutMs: 8_000,
            activeProbes: this.activeProbes,
          }),
        )
        if (this.state !== "open") return null
        this.probeFailures.delete(scope)
        this.discovery.set(scope, cloneSessionMeta(meta))
        return meta
      } catch (error) {
        if (this.state !== "open") return null
        const failure = resolved
          ? probeFailure(error)
          : { available: false as const, error: "ACP provider unavailable" }
        this.probeFailures.set(scope, {
          until: Date.now() + PROBE_FAILURE_BACKOFF_MS,
          failure,
        })
        return failure
      } finally {
        this.probing.delete(scope)
      }
    })()
    this.probing.set(scope, promise)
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
