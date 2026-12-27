// Type-only: loads the kernel's `declare module "cordis"` augmentation so
// `ctx.store` / `ctx.rpc` / `ctx.http` are known on the host context.

import { type ChildProcess, execFile } from "node:child_process"
import { existsSync, mkdirSync, realpathSync } from "node:fs"
import path from "node:path"
import { WorktreeService } from "@core/worktree"
import type { HostContext } from "@heph/kernel"
import { rootContext } from "@heph/kernel"
import { type Context, Service } from "cordis"
import { type WebSocket, WebSocketServer } from "ws"
import { z } from "zod"
import {
  getLiveSessionSnapshot,
  probeTransientAcpSession,
} from "./acp-client.js"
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
  PtyHandle,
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
import { PtyHost } from "./pty-host.js"
import { type PoolTimings, SessionPool } from "./session-pool.js"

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
  isPermissionNativeMode,
  mapAccessLevelToNativeMode,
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
export { PtyHost, type PtyProcess } from "./pty-host.js"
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
  hostToolsPolicy: z.enum(["auto", "cli_only", "host_tools"]).optional(),
  label: z.string().trim().min(1).optional(),
  nativeConfigPath: z.string().optional(),
})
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

function cloneDescribeResult(
  result: DescribeOptionsResult,
): DescribeOptionsResult {
  return {
    ...result,
    configOptions: result.configOptions.map((opt) => ({
      ...opt,
      options: opt.options.map((value) => ({ ...value })),
    })),
    modes: result.modes
      ? {
          ...result.modes,
          availableModes: result.modes.availableModes.map((mode) => ({
            ...mode,
          })),
        }
      : null,
    models: result.models
      ? {
          ...result.models,
          availableModels: result.models.availableModels.map((model) => ({
            ...model,
          })),
        }
      : null,
  }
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
}

/**
 * `ctx.acp` — generic ACP client + CLI presets + readonly guard +
 * production guardrails + daemon-owned Shell PTYs, backed by `ctx.store`.
 */
export class AcpRuntimeService extends Service {
  readonly pool: SessionPool
  readonly ptys: PtyHost
  readonly forks: ForkEngine
  private readonly wss: WebSocketServer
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
  private readonly activeDescribeChildren = new Set<ChildProcess>()
  private disposed = false

  constructor(ctx: Context, config: AcpRuntimeConfig = {}) {
    super(ctx, "acp")
    this.homeDir = (ctx as HostContext).homeDir
    this.agents = new AgentConfigStore(this.homeDir)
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
    this.ptys = new PtyHost()
    this.wss = new WebSocketServer({ noServer: true })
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
    this.ctx.effect(
      () => () => {
        void this.dispose()
      },
      "acp.dispose",
    )
  }

  private settings() {
    const config = this.agents.load()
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
  private probes(settings = this.settings()) {
    return probePresets(settings.overrides, {
      extraDirs: extraBinaryDirs(this.homeDir),
      customPresets: settings.customPresets,
    })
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
        hostToolsPolicy: value?.hostToolsPolicy ?? "auto",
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
      }),
      handler: (params: unknown) => {
        const input = params as {
          threadId: string
          agentProfileId: string
          hydrate?: boolean
        }
        return this.getSessionMeta(input)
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
    // Opens a daemon-owned Shell PTY (kept alive across UI reconnects,
    // with scrollback ring buffer) and returns its handle so the client
    // can attach to `/api/pty?ptyId=...` (BF-1).
    this.ctx.rpc.register({
      method: "pty.open",
      inputSchema: z.object({
        shell: z.string().optional(),
        threadId: z.string().min(1).optional(),
        cwd: z.string().min(1),
        cols: z.number().int().min(1),
        rows: z.number().int().min(1),
      }),
      handler: (params: unknown) => {
        const { threadId, cwd, cols, rows, shell } = params as {
          shell?: string
          threadId?: string
          cwd: string
          cols: number
          rows: number
        }
        return this.ptys.openShellPty({ threadId, cwd, cols, rows, shell })
      },
    })
    // Explicit client-driven teardown (e.g. the Inspector was closed):
    // kills the shell and frees the entry. Network drops do NOT call
    // this — daemon-owned PTYs survive UI reconnects by design.
    this.ctx.rpc.register({
      method: "pty.close",
      inputSchema: z.object({ ptyId: z.string().min(1) }),
      handler: (params: unknown) => {
        const { ptyId } = params as { ptyId: string }
        this.ptys.close(ptyId)
        return { ok: true }
      },
    })
    // Auxiliary Shell PTY channel. The daemon authenticates the upgrade
    // (Bearer token) before invoking this handler; `ptyId` selects the
    // PTY to attach to. Inbound text frames are JSON control frames
    // (`{"type":"resize",cols,rows}`) or raw stdin data.
    this.ctx.http.register({
      kind: "ws",
      path: "/api/pty",
      handler: (req, socket, head) => {
        const url = new URL(req.url ?? "/", "http://localhost")
        const ptyId = url.searchParams.get("ptyId") ?? ""
        this.wss.handleUpgrade(req, socket, head, (ws) => {
          this.servePtySocket(ws, ptyId)
        })
      },
    })
  }

  private servePtySocket(ws: WebSocket, ptyId: string): void {
    // Attach the error trap FIRST (NF-1): a socket that errors before or
    // during attach — including the unknown-pty path below — must never
    // let a late 'error' event crash the daemon.
    ws.on("error", () => {})
    let detach: (() => void) | undefined
    try {
      detach = this.ptys.attach(ptyId, (chunk) => {
        if (ws.readyState === ws.OPEN) ws.send(chunk)
      })
    } catch (error) {
      ws.close(4404, error instanceof Error ? error.message : "unknown pty")
      return
    }
    ws.on("message", (data) => {
      const raw = String(data)
      // JSON control frames carry terminal sizing; anything that does not
      // parse into `{ type: "resize" }` is treated as raw stdin.
      if (raw.charCodeAt(0) === 0x7b) {
        try {
          const control = JSON.parse(raw) as {
            type?: string
            cols?: number
            rows?: number
          }
          if (
            control.type === "resize" &&
            typeof control.cols === "number" &&
            typeof control.rows === "number"
          ) {
            // NF-1: a resize on an exited/closed PTY must never escape
            // as an uncaught exception — close the socket cleanly.
            try {
              this.ptys.resize(ptyId, control.cols, control.rows)
            } catch {
              ws.close(4404, "pty gone")
              detach?.()
            }
            return
          }
        } catch {
          // Fall through to stdin write.
        }
      }
      // NF-1: `ws` emits 'message' synchronously and the daemon has no
      // uncaughtException handler — a write after shell exit or
      // `pty.close` would crash the whole daemon. Contain it.
      try {
        this.ptys.write(ptyId, raw)
      } catch {
        ws.close(4404, "pty gone")
        detach?.()
      }
    })
    ws.on("close", () => {
      detach?.()
    })
  }

  openSession(
    opts: Parameters<SessionPool["openSession"]>[0],
  ): Promise<AcpSessionHandle> {
    const setting = this.settings().overrides[opts.providerId]
    if (setting?.enabled === false)
      return Promise.reject(new Error("Agent disabled"))
    this.pool.startSweeper()
    return this.pool.openSession({
      ...opts,
      hostToolsPolicy:
        setting?.hostToolsPolicy === "cli_only"
          ? "agent"
          : (opts.hostToolsPolicy ??
            (setting?.hostToolsPolicy === "host_tools" ? "host" : "agent")),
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
      if (now < cached.expiresAt) {
        return cloneDescribeResult(cached.value)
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
      return cloneDescribeResult(result)
    }

    const inflight = this.describeInflight.get(cacheKey)
    if (inflight) {
      return inflight.then(cloneDescribeResult)
    }

    const task = this.runDescribeProbe(input).then((result) => {
      if (!this.disposed && this.describeInflight.get(cacheKey) === task) {
        this.setDescribeCache(cacheKey, result)
      }
      return result
    })
    this.describeInflight.set(cacheKey, task)
    try {
      return cloneDescribeResult(await task)
    } finally {
      if (this.describeInflight.get(cacheKey) === task) {
        this.describeInflight.delete(cacheKey)
      }
    }
  }

  private setDescribeCache(key: string, value: DescribeOptionsResult): void {
    this.describeCache.delete(key)
    this.describeCache.set(key, {
      value: cloneDescribeResult(value),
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
    if (this.disposed) {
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
        modes: null,
        configOptions: [],
        models: null,
        probedAt: Date.now(),
      }
    }
    if (this.disposed) {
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
        onSpawn: (child) => {
          this.activeDescribeChildren.add(child)
        },
        onCleanup: (child) => {
          this.activeDescribeChildren.delete(child)
        },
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
      const message = error instanceof Error ? error.message : String(error)
      return {
        providerId: input.providerId,
        available: false,
        error: message,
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

  setSessionConfig(
    opts: Parameters<SessionPool["setSessionConfig"]>[0],
  ): ReturnType<SessionPool["setSessionConfig"]> {
    return this.pool.setSessionConfig(opts)
  }

  sweep(): number {
    return this.pool.sweep()
  }

  openShellPty(opts: {
    shell?: string
    threadId?: string
    cwd: string
    cols: number
    rows: number
  }): PtyHandle {
    return this.ptys.openShellPty(opts)
  }

  async dispose(): Promise<void> {
    if (this.disposed) return
    this.disposed = true
    for (const child of this.activeDescribeChildren) {
      try {
        child.kill("SIGKILL")
      } catch {
        // Already exited.
      }
    }
    this.activeDescribeChildren.clear()
    this.describeCache.clear()
    this.describeInflight.clear()
    await this.pool.disposeAll()
    this.ptys.disposeAll()
    // `WebSocketServer.close()` on a noServer instance does NOT close
    // connected clients — terminate them explicitly so daemon shutdown
    // is never blocked by a still-attached PTY socket.
    for (const client of this.wss.clients) {
      client.close()
    }
    this.wss.close()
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
