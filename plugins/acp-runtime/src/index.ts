import { EngineDefaultsSchema } from "@heph/protocol"
import { TextGenerationService } from "./text-generation.js"
import { probeFailure, probeTransientAcpSession } from "./transient-session.js"
// Type-only: loads the kernel's `declare module "cordis"` augmentation so
// `ctx.store` / `ctx.rpc` / `ctx.http` are known on the host context.

import { execFile } from "node:child_process"
import { existsSync, mkdirSync, realpathSync } from "node:fs"
import path from "node:path"
import { WorktreeService } from "@core/worktree"
import type { HostContext } from "@heph/kernel"
import { rootContext } from "@heph/kernel"
import { type Context, Service } from "cordis"
import { z } from "zod"
import { getLiveSessionSnapshot } from "./acp-client.js"
import {
  AgentConfigStore,
  type AgentPresetOverride,
  NATIVE_CONFIG_SPECS,
  nativeLocation,
  readNativeConfig,
  writeNativeConfig,
} from "./agent-config-store.js"
import type {
  AcpConfigOption,
  AcpSessionConfigPatch,
  AcpSessionHandle,
  AcpSessionMeta,
  OwnedSessionHandle,
} from "./contract.js"
import { ForkEngine, type ForkThreadResult } from "./logical-fork.js"
import { probePresets, type ResolvedPreset, resolvePreset } from "./presets.js"

export * from "./agent-config-store.js"

import {
  type AcpPreset,
  BUILT_IN_PRESETS,
  enrichedPath,
  extraBinaryDirs,
  managedToolsDir,
  resolveExecutablePath,
} from "./presets.js"
import { type PoolTimings, SessionPool } from "./session-pool.js"

export {
  isPermissionNativeMode,
  mapAccessLevelToNativeMode,
} from "@heph/protocol"
export {
  decideByPolicy,
  extractSessionMetaFromNewSession,
  forkSessionOnConnection,
  hydratePromptBlocks,
  isTrustedMcpToolCall,
  mapGateResolution,
  negotiateCapabilities,
  type PermissionPolicyScope,
  toPermissionRequest,
} from "./acp-client.js"
export * from "./contract.js"
export {
  buildForkPrefixContext,
  ForkEngine,
  type ForkThreadResult,
} from "./logical-fork.js"
export {
  type AccessLevel,
  extractToolCallPaths,
  isPathWithinWorkspace,
  type PermissionPolicy,
  type ToolCallPathInspectable,
} from "./permission-mapping.js"
export type {
  AcpPreset,
  PresetChannel,
  PresetProbeResult,
  ResolvedPreset,
} from "./presets.js"
export {
  BUILT_IN_PRESETS,
  extraBinaryDirs,
  managedToolsBinDir,
  managedToolsDir,
  probePresets,
  resolveExecutablePath,
  resolvePreset,
} from "./presets.js"
export {
  DEFAULT_TIMINGS,
  type OpenSessionOptions,
  type PoolTimings,
  SessionPool,
} from "./session-pool.js"

const DESCRIBE_OPTIONS_TTL_MS = 30_000
const DESCRIBE_OPTIONS_MAX_CACHE = 32
const DESCRIBE_OPTIONS_TIMEOUT_MS = 8_000

export interface DescribeOptionsInput {
  retryProbe?: boolean
  providerId: string
  cwd?: string
  modelId?: string
}

const agentId = z.object({ id: z.string().min(1) })
const commandSchema = z
  .string()
  .trim()
  .refine((v) => !v.includes("\0"))
const agentFields = z.object({
  command: commandSchema.optional(),
  args: z.array(z.string()).optional(),
  env: z
    .record(
      z.string().regex(/^[A-Za-z_][A-Za-z0-9_]*$/),
      z.string().refine((v) => !v.includes("\0")),
    )
    .optional(),
  ...EngineDefaultsSchema.shape,
  label: z.string().trim().min(1).optional(),
  nativeConfigPath: z.string().optional(),
})
function engineDefaults(config?: AgentPresetOverride) {
  return {
    defaultModel: config?.defaultModel ?? null,
    defaultConfigOptions: config?.defaultConfigOptions ?? {},
    permissionPolicy: config?.permissionPolicy ?? "ask",
    hostToolsPolicy: config?.hostToolsPolicy ?? "agent",
  }
}

function runCommand(
  command: string,
  args: string[],
  timeout: number,
  homeDir: string | undefined,
  cwd?: string,
) {
  return new Promise<{ ok: boolean; exitCode: number | null; output: string }>(
    (resolve) => {
      const child = execFile(
        command,
        args,
        {
          timeout,
          cwd,
          env: {
            ...process.env,
            PATH: enrichedPath(command, extraBinaryDirs(homeDir)),
          },
          killSignal: "SIGKILL",
          maxBuffer: 1024 * 1024,
        },
        (error, out, err) => {
          const output = Buffer.from(out + err || error?.message || "")
            .subarray(0, 16384)
            .toString()
          resolve({
            ok: !error,
            exitCode: error
              ? typeof error.code === "number"
                ? error.code
                : null
              : 0,
            output,
          })
        },
      )
      child.stdin?.end()
    },
  )
}
export interface DescribeOptionsResult {
  providerId: string
  available: boolean
  modes: AcpSessionMeta["modes"]
  configOptions: AcpConfigOption[]
  models: AcpSessionMeta["models"]
  probedAt: number
  error?: string
}

function sameDirectory(a: string, b: string): boolean {
  const resolvedA = path.resolve(a)
  const resolvedB = path.resolve(b)
  if (resolvedA === resolvedB) return true
  try {
    return realpathSync.native(resolvedA) === realpathSync.native(resolvedB)
  } catch {
    return false
  }
}

/** Plugin configuration (patch entry / constructor). */
export interface AcpRuntimeConfig extends Partial<PoolTimings> {
  /**
   * Attachments root for `file://` prompt hydration. Defaults to
   * `<homeDir>/attachments` when the host context exposes `homeDir`.
   */
  attachmentsDir?: string
  /** Launch-command overrides (tests, deployments, registry channels). */
  presetOverrides?: Record<string, AgentPresetOverride>
  acpConcurrency?: number
  /** Probe timeout for `acp.describeOptions` (defaults to 8000ms). */
  describeTimeoutMs?: number
  /** Host-verified tool-restricted launchers. Never merged with user agent overrides. */
  verifiedDraftingPresets?: ResolvedPreset[]
}

/**
 * `ctx.acp` — generic ACP client + CLI presets + readonly guard +
 * production guardrails, backed by `ctx.store`.
 */
export class AcpRuntimeService extends Service {
  readonly textGeneration: TextGenerationService
  readonly pool: SessionPool
  readonly forks: ForkEngine
  private readonly homeDir: string | undefined
  private readonly agents: AgentConfigStore
  private readonly defaults: Record<string, AgentPresetOverride>
  private readonly presetOverrides: Record<
    string,
    { command: string; args?: string[] }
  >
  private readonly describeTimeoutMs: number
  private readonly describeCache = new Map<
    string,
    { value: DescribeOptionsResult; expiresAt: number }
  >()
  private readonly describeInflight = new Map<
    string,
    Promise<DescribeOptionsResult>
  >()
  private readonly activeProbes = new Set<() => Promise<void>>()
  private disposal?: Promise<void>

  constructor(ctx: Context, config: AcpRuntimeConfig = {}) {
    super(ctx, "acp")
    this.homeDir = (ctx as HostContext).homeDir
    this.agents = new AgentConfigStore(this.homeDir)
    this.textGeneration = new TextGenerationService(
      config.verifiedDraftingPresets,
      (providerId, signal) => this.resolveDraftingPreset(providerId, signal),
    )
    this.defaults = config.presetOverrides ?? {}
    // SessionPool retains this map and looks up each provider at launch.
    this.presetOverrides = new Proxy(
      {},
      {
        get: (_, id) =>
          typeof id === "string" ? this.settings().overrides[id] : undefined,
      },
    )
    this.describeTimeoutMs =
      config.describeTimeoutMs ?? DESCRIBE_OPTIONS_TIMEOUT_MS
    const host = ctx as HostContext
    const attachmentsDir =
      config.attachmentsDir ??
      (typeof host.homeDir === "string" && host.homeDir.length > 0
        ? `${host.homeDir}/attachments`
        : undefined)
    // Strip unset timing keys: an explicit `undefined` in the spread
    // would clobber `DEFAULT_TIMINGS` and arm a NaN-thresholded sweeper
    // that reaps every live session.
    const timings = Object.fromEntries(
      Object.entries({
        sessionLoadTimeoutMs: config.sessionLoadTimeoutMs,
        idleTimeoutMs: config.idleTimeoutMs,
        sweepIntervalMs: config.sweepIntervalMs,
        keepaliveRecencyMs: config.keepaliveRecencyMs,
        gateTimeoutMs: config.gateTimeoutMs,
        cancelGraceMs: config.cancelGraceMs,
        maxBackgroundHoldMs: config.maxBackgroundHoldMs,
      }).filter((entry): entry is [string, number] => entry[1] !== undefined),
    ) as Partial<PoolTimings>
    this.pool = new SessionPool({
      store: ctx.store,
      timings,
      homeDir: this.homeDir,
      presetOverrides: this.presetOverrides,
      attachmentsDir,
      acpConcurrency: config.acpConcurrency,
    })
    this.forks = new ForkEngine({
      store: ctx.store,
      pool: this.pool,
      openSession: (opts) => this.openSession(opts),
      getWorktree: () => {
        try {
          // Sibling-fiber visibility: resolve through the realm root —
          // reading off this plugin's own fiber context throws because
          // `locate()` only walks parent fibers (cordis 4 rc).
          const worktree = rootContext(ctx).worktree
          return worktree instanceof WorktreeService ? worktree : undefined
        } catch {
          return undefined
        }
      },
    })
    this.registerSeams()
    // Reversible teardown: everything this service registered is
    // unwound when the owning fiber is disposed.
    this.ctx.effect(() => () => this.dispose(), "acp.dispose")
  }

  private settings(config = this.agents.load()) {
    const overrides: Record<string, AgentPresetOverride> = Object.assign(
      Object.create(null),
      this.defaults,
    )
    for (const [id, value] of Object.entries(config.overrides))
      overrides[id] = { ...overrides[id], ...value }
    const customPresets: AcpPreset[] = config.customAgents.map((agent) => {
      overrides[agent.id] = { ...overrides[agent.id], ...agent }
      return {
        id: agent.id,
        label: agent.label,
        channels: [
          { kind: "binary", command: agent.command, args: agent.args },
        ],
      }
    })
    return { ...config, overrides, customPresets }
  }
  private async probes(settings = this.settings()) {
    const probes = await probePresets(settings.overrides, {
      extraDirs: extraBinaryDirs(this.homeDir),
      customPresets: settings.customPresets,
    })
    return probes.map((probe) => ({
      ...probe,
      ...engineDefaults(settings.overrides[probe.id]),
    }))
  }

  private async resolveDraftingPreset(
    providerId: string | undefined,
    signal: AbortSignal,
  ): Promise<ResolvedPreset | undefined> {
    const settings = this.settings()
    const binary = (await this.probes(settings)).find(
      (probe) =>
        (providerId === undefined || probe.id === providerId) &&
        probe.enabled !== false &&
        probe.available &&
        probe.channel === "binary",
    )
    signal.throwIfAborted()
    if (!binary?.resolvedPath) return
    // Keep the normal launch environment and arguments, pinning the executable
    // to the installed path even when the command came from a user override.
    const preset = await resolvePreset(binary.id, settings.overrides, {
      extraDirs: extraBinaryDirs(this.homeDir),
      customPresets: settings.customPresets,
    })
    if (preset.channel !== "binary" && preset.channel !== "registry") return
    return { ...preset, channel: "binary", command: binary.resolvedPath }
  }

  private async listAgents() {
    const settings = this.settings()
    return (await this.probes(settings)).map((probe) => {
      const value = settings.overrides[probe.id]
      const native = nativeLocation(probe.id, settings.customAgents)
      const install = NATIVE_CONFIG_SPECS[probe.id]?.install
      return {
        ...probe,
        command:
          probe.command ??
          (value?.command ||
            BUILT_IN_PRESETS.find((p) => p.id === probe.id)?.channels[0]
              ?.command),
        overrideCommand: value?.command,
        overrideArgs: value?.args,
        env: value?.env ?? {},
        nativeConfigPath: native?.path,
        nativeConfigExists: native ? existsSync(native.path) : undefined,
        nativeConfigFormat: native?.format,
        installHint: install?.commandHint,
        canInstall: install?.kind === "npm",
      }
    })
  }
  private invalidate(id: string) {
    for (const cache of [this.describeCache, this.describeInflight]) {
      for (const key of cache.keys())
        if (JSON.parse(key)[0] === id) cache.delete(key)
    }
  }
  private async updated(id: string) {
    this.invalidate(id)
    return (await this.listAgents()).find((a) => a.id === id)
  }
  private registerAgents() {
    const register = <T>(
      name: string,
      inputSchema: z.ZodType<T>,
      handler: (input: T) => unknown,
    ) => {
      this.ctx.rpc.register({
        method: `acp.${name}`,
        inputSchema,
        handler: (input: unknown) => handler(inputSchema.parse(input)),
      })
    }
    this.ctx.rpc.register({
      method: "acp.listAgentsConfig",
      handler: () => this.listAgents(),
    })
    register(
      "updateAgentConfig",
      agentFields.extend({ id: z.string(), enabled: z.boolean().optional() }),
      ({ id, label, nativeConfigPath, ...fields }) => {
        const config = this.agents.load()
        const agent = config.customAgents.find((a) => a.id === id)
        if (agent) {
          if (fields.command === "") throw new Error("Custom command required")
          Object.assign(agent, fields)
          if (label) agent.label = label
          if (nativeConfigPath !== undefined)
            agent.nativeConfigPath = nativeConfigPath
          nativeLocation(id, config.customAgents)
        } else {
          if (!BUILT_IN_PRESETS.some((p) => p.id === id))
            throw new Error("Unknown agent")
          config.overrides[id] = { ...config.overrides[id], ...fields }
        }
        this.agents.save(config)
        if (this.ctx.store.agents.get(`engine:${id}`)) {
          this.ctx.store.agents.ensureEngine({
            providerId: id,
            displayName: agent?.label,
            ...engineDefaults(this.settings(config).overrides[id]),
          })
        }
        return this.updated(id)
      },
    )
    register(
      "addCustomAgent",
      agentFields.extend({
        id: z.string().optional(),
        label: z.string().trim().min(1),
        command: commandSchema.min(1),
      }),
      (input) => {
        const slug = input.label
          .toLowerCase()
          .replace(/[^a-z0-9]+/g, "-")
          .replace(/^-|-$/g, "")
        const id = input.id ?? `custom-${slug || Date.now()}`
        const agent = { ...input, id, args: input.args ?? [], enabled: true }
        nativeLocation(id, [agent])
        this.agents.add(agent)
        return this.updated(id)
      },
    )
    register("deleteCustomAgent", agentId, ({ id }) => {
      this.agents.delete(id)
      this.invalidate(id)
      return { deleted: true }
    })
    register("readNativeConfig", agentId, ({ id }) =>
      readNativeConfig(id, this.agents.load().customAgents),
    )
    register(
      "writeNativeConfig",
      agentId.extend({ content: z.string() }),
      ({ id, content }) => {
        const result = writeNativeConfig(
          id,
          content,
          this.agents.load().customAgents,
        )
        this.invalidate(id)
        return result
      },
    )
    register(
      "installAgent",
      agentId.extend({
        method: z.enum(["npm_managed", "npx_prewarm"]).optional(),
      }),
      async ({ id, method }) => {
        const install = NATIVE_CONFIG_SPECS[id]?.install
        if (install?.kind !== "npm")
          throw new Error("Automatic install unavailable")
        if (!this.homeDir)
          throw new Error("Agent installation requires a home directory")
        const dirs = extraBinaryDirs(this.homeDir)
        const npm =
          method === "npx_prewarm"
            ? null
            : await resolveExecutablePath("npm", dirs)
        const bin = npm ?? (await resolveExecutablePath("npx", dirs))
        if (!bin) throw new Error("Install tool unavailable")
        const toolsDir = managedToolsDir(this.homeDir)
        if (npm) mkdirSync(toolsDir, { recursive: true })
        const args = npm
          ? [
              "install",
              "--prefix",
              toolsDir,
              "--no-audit",
              "--no-fund",
              install.packageSpec,
            ]
          : ["-y", install.packageSpec, "--help"]
        const result = await runCommand(bin, args, 120_000, this.homeDir)
        this.invalidate(id)
        return {
          ...result,
          installDir: npm ? toolsDir : undefined,
          command: [bin, ...args].join(" "),
          probe: (await this.probes()).find((p) => p.id === id),
        }
      },
    )
    register(
      "diagnoseAgent",
      agentId.extend({ cwd: z.string().optional() }),
      async ({ id, cwd }) => {
        const probe = (await this.probes()).find((p) => p.id === id)
        if (!probe) throw new Error("Unknown agent")
        const version = probe.resolvedPath
          ? await runCommand(
              probe.resolvedPath,
              ["--version"],
              3000,
              this.homeDir,
              cwd,
            )
          : undefined
        const meta = await this.describeOptions({ providerId: id, cwd }, true)
        const modelsCount = meta.models?.availableModels.length ?? 0
        const modesCount = meta.modes?.availableModes.length ?? 0
        return {
          id,
          ok: probe.available && meta.available,
          modelsCount,
          modesCount,
          probedAt: meta.probedAt,
          checks: [
            {
              id: "binary",
              label: "Executable",
              status: probe.available ? "pass" : "fail",
              detail: `${probe.channel} ${probe.resolvedPath ?? ""}`,
            },
            {
              id: "version",
              label: "Version",
              status: version?.ok ? "pass" : "warn",
              detail: version?.output ?? "Unavailable",
            },
            {
              id: "acp",
              label: "ACP handshake",
              status: meta.available ? "pass" : "fail",
              detail:
                meta.error ?? (meta.available ? "Connected" : "Unavailable"),
            },
          ],
        }
      },
    )
  }
  private registerSeams(): void {
    this.registerAgents()
    this.ctx.rpc.register({
      method: "acp.probePresets",
      handler: () => this.probes(),
    })
    this.ctx.rpc.register({
      method: "acp.describeOptions",
      inputSchema: z.object({
        retryProbe: z.boolean().optional(),
        providerId: z.string().min(1),
        cwd: z.string().optional(),
        modelId: z.string().optional(),
      }),
      handler: (params: unknown) => {
        const input = params as DescribeOptionsInput
        return this.describeOptions(input)
      },
    })
    this.ctx.rpc.register({
      method: "acp.getSessionMeta",
      inputSchema: z.object({
        threadId: z.string().min(1),
        agentProfileId: z.string().min(1),
        hydrate: z.boolean().optional(),
        reportProbeError: z.boolean().optional(),
        retryProbe: z.boolean().optional(),
      }),
      handler: (params: unknown) => {
        const input = params as {
          threadId: string
          agentProfileId: string
          hydrate?: boolean
          reportProbeError?: boolean
          retryProbe?: boolean
        }
        return input.reportProbeError
          ? this.pool.getSessionMetaResult(input)
          : this.getSessionMeta(input)
      },
    })
    this.ctx.rpc.register({
      method: "acp.setSessionConfig",
      inputSchema: z
        .object({
          threadId: z.string().min(1),
          agentProfileId: z.string().min(1),
          configId: z.string().min(1).optional(),
          value: z.string().min(1).optional(),
          modeId: z.string().min(1).optional(),
          modelId: z.string().min(1).optional(),
        })
        .refine((v) => (v.configId === undefined) === (v.value === undefined), {
          message: "configId and value must be provided together",
        }),
      handler: (params: unknown) => {
        const input = params as {
          threadId: string
          agentProfileId: string
        } & AcpSessionConfigPatch
        return this.setSessionConfig(input)
      },
    })
    this.ctx.rpc.register({
      method: "acp.listActiveHolds",
      handler: () => this.listActiveHolds(),
    })
    // Frontend keepalive: refreshes the sweep protection window.
    this.ctx.rpc.register({
      method: "acp.session.keepalive",
      inputSchema: z.object({ handleId: z.string().min(1) }),
      handler: (params: unknown) => {
        const { handleId } = params as { handleId: string }
        return { ok: this.pool.keepalive(handleId) }
      },
    })
    // Unified Logical Fork (Review Focus #5): native fork when the agent
    // advertises `sessionCapabilities.fork` at the latest turn, lazy
    // multi-agent Logical Fork otherwise.
    this.ctx.rpc.register({
      method: "thread.fork",
      inputSchema: z.object({
        threadId: z.string().min(1),
        forkFromTurnId: z.string().min(1),
        title: z.string().optional(),
      }),
      handler: (params: unknown) => {
        const { threadId, forkFromTurnId, title } = params as {
          threadId: string
          forkFromTurnId: string
          title?: string
        }
        return this.forks.forkThread({ threadId, forkFromTurnId, title })
      },
    })
    this.ctx.rpc.register({
      method: "thread.hydrateForkSession",
      inputSchema: z.object({
        threadId: z.string().min(1),
        agentProfileId: z.string().min(1),
      }),
      handler: (params: unknown) => {
        const { threadId, agentProfileId } = params as {
          threadId: string
          agentProfileId: string
        }
        return this.forks.hydrateLazyForkSession(threadId, agentProfileId)
      },
    })
  }

  openSession(
    opts: Parameters<SessionPool["openSession"]>[0],
  ): Promise<OwnedSessionHandle> {
    const setting = this.settings().overrides[opts.providerId]
    if (setting?.enabled === false)
      return Promise.reject(new Error("Agent disabled"))
    this.pool.startSweeper()
    return this.pool.openSession({
      ...opts,
      hostToolsPolicy:
        opts.hostToolsPolicy ?? setting?.hostToolsPolicy ?? "agent",
      registryMcpServers: (opts.workspaceId !== undefined
        ? this.ctx.mcpRegistry.listForWorkspace(opts.workspaceId)
        : []
      ).map((spec) => ({
        id: spec.id,
        command: spec.command,
        args: spec.args ?? [],
        env: spec.env,
      })),
    })
  }

  sendPrompt: SessionPool["sendPrompt"] = (handleId, opts) =>
    this.pool.sendPrompt(handleId, opts)

  forkThread(opts: {
    threadId: string
    forkFromTurnId: string
    title?: string
  }): Promise<ForkThreadResult> {
    return this.forks.forkThread(opts)
  }

  hydrateLazyForkSession(
    threadId: string,
    agentProfileId: string,
  ): Promise<AcpSessionHandle> {
    return this.forks.hydrateLazyForkSession(threadId, agentProfileId)
  }

  cancel(handleId: string): Promise<void> {
    return this.pool.cancel(handleId)
  }

  cancelThread(threadId: string): Promise<void> {
    return this.pool.cancelThread(threadId)
  }

  disposeThread(threadId: string): Promise<void> {
    return this.pool.disposeThread(threadId)
  }

  listActiveHolds() {
    return this.pool.listActiveHolds()
  }

  keepalive(handleId: string): boolean {
    return this.pool.keepalive(handleId)
  }

  async describeOptions(
    input: DescribeOptionsInput,
    fresh = false,
  ): Promise<DescribeOptionsResult> {
    if (fresh) return this.runDescribeProbe(input)
    const config = this.agents.load()
    const persisted =
      config.overrides[input.providerId] ??
      config.customAgents.find((agent) => agent.id === input.providerId)
    const cacheKey = JSON.stringify([
      input.providerId,
      persisted,
      input.cwd ?? null,
      input.modelId ?? null,
    ])
    const now = Date.now()
    const cached = this.describeCache.get(cacheKey)
    if (cached) {
      if (
        now < cached.expiresAt &&
        (cached.value.available || !input.retryProbe)
      ) {
        return structuredClone(cached.value)
      }
      this.describeCache.delete(cacheKey)
    }

    const reused = persisted
      ? undefined
      : this.findReusablePoolMeta(input.providerId, input.cwd, input.modelId)
    if (reused) {
      const result: DescribeOptionsResult = {
        providerId: input.providerId,
        available: true,
        modes: reused.modes,
        configOptions: reused.configOptions,
        models: reused.models,
        probedAt: Date.now(),
      }
      this.setDescribeCache(cacheKey, result)
      return structuredClone(result)
    }

    const inflight = this.describeInflight.get(cacheKey)
    if (inflight) {
      return structuredClone(await inflight)
    }

    const task = this.runDescribeProbe(input).then((result) => {
      if (!this.disposal && this.describeInflight.get(cacheKey) === task) {
        this.setDescribeCache(cacheKey, result)
      }
      return result
    })
    this.describeInflight.set(cacheKey, task)
    try {
      return structuredClone(await task)
    } finally {
      if (this.describeInflight.get(cacheKey) === task) {
        this.describeInflight.delete(cacheKey)
      }
    }
  }

  private setDescribeCache(key: string, value: DescribeOptionsResult): void {
    this.describeCache.delete(key)
    this.describeCache.set(key, {
      value: structuredClone(value),
      expiresAt: Date.now() + DESCRIBE_OPTIONS_TTL_MS,
    })
    while (this.describeCache.size > DESCRIBE_OPTIONS_MAX_CACHE) {
      const oldestKey = this.describeCache.keys().next().value
      if (oldestKey === undefined) break
      this.describeCache.delete(oldestKey)
    }
  }

  private findReusablePoolMeta(
    providerId: string,
    cwd?: string,
    modelId?: string,
  ): AcpSessionMeta | undefined {
    for (const handle of this.pool.listHandles()) {
      if (handle.providerId !== providerId || handle.status === "closed") {
        continue
      }
      const live = getLiveSessionSnapshot(handle.handleId)
      if (!live) continue
      if (cwd !== undefined && !sameDirectory(live.cwd, cwd)) {
        continue
      }
      if (modelId !== undefined) {
        const currentModelId =
          live.sessionMeta.models?.currentModelId ??
          live.sessionMeta.configOptions.find(
            (opt) => opt.category === "model" || opt.id === "model",
          )?.currentValue
        if (currentModelId !== modelId) continue
      }
      return live.sessionMeta
    }
    return undefined
  }

  private async runDescribeProbe(
    input: DescribeOptionsInput,
  ): Promise<DescribeOptionsResult> {
    if (this.disposal) {
      return {
        providerId: input.providerId,
        available: false,
        error: "acp runtime service is disposed",
        modes: null,
        configOptions: [],
        models: null,
        probedAt: Date.now(),
      }
    }
    let preset: ResolvedPreset
    try {
      preset = await resolvePreset(input.providerId, this.presetOverrides, {
        extraDirs: extraBinaryDirs(this.homeDir),
      })
    } catch {
      return {
        providerId: input.providerId,
        available: false,
        error: "ACP provider unavailable",
        modes: null,
        configOptions: [],
        models: null,
        probedAt: Date.now(),
      }
    }
    if (this.disposal) {
      return {
        providerId: input.providerId,
        available: false,
        error: "acp runtime service is disposed",
        modes: null,
        configOptions: [],
        models: null,
        probedAt: Date.now(),
      }
    }
    try {
      const meta = await probeTransientAcpSession({
        preset,
        cwd: input.cwd ?? process.cwd(),
        modelId: input.modelId,
        timeoutMs: this.describeTimeoutMs,
        activeProbes: this.activeProbes,
      })
      return {
        providerId: input.providerId,
        available: true,
        modes: meta.modes,
        configOptions: meta.configOptions,
        models: meta.models,
        probedAt: Date.now(),
      }
    } catch (error) {
      return {
        providerId: input.providerId,
        ...probeFailure(error),
        modes: null,
        configOptions: [],
        models: null,
        probedAt: Date.now(),
      }
    }
  }

  getSessionMeta(
    opts: Parameters<SessionPool["getSessionMeta"]>[0],
  ): ReturnType<SessionPool["getSessionMeta"]> {
    return this.pool.getSessionMeta(opts)
  }

  getRuntimeOverrides(threadId: string, agentProfileId: string) {
    return this.pool.getRuntimeOverrides(threadId, agentProfileId)
  }

  setSessionConfig(
    opts: Parameters<SessionPool["setSessionConfig"]>[0],
  ): ReturnType<SessionPool["setSessionConfig"]> {
    return this.pool.setSessionConfig(opts)
  }

  sweep(): number {
    return this.pool.sweep()
  }

  dispose(): Promise<void> {
    if (this.disposal) return this.disposal
    this.disposal = Promise.all([
      this.pool.disposeAll(),
      this.textGeneration.dispose(),
      ...Array.from(this.activeProbes, (close) => close()),
    ]).then(() => {})
    this.describeCache.clear()
    this.describeInflight.clear()
    return this.disposal
  }
}

/**
 * Cordis component: registers `ctx.acp`. The patch entry config
 * (`AcpRuntimeConfig` — preset overrides, timings, attachments dir)
 * flows through from the resolved plugin tree.
 */
export const AcpRuntimePlugin = (
  ctx: Context,
  config: AcpRuntimeConfig = {},
): void => {
  new AcpRuntimeService(ctx, config)
}

export default AcpRuntimePlugin

declare module "cordis" {
  interface Context {
    acp: AcpRuntimeService
  }
}

export { escapePromptTags } from "@heph/protocol"
