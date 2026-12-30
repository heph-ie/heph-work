import type { IncomingMessage } from "node:http"
import type { Duplex } from "node:stream"
import type {
  AgentToolSpec,
  ClientPluginEntry,
  GitCredentialMatch,
  GitCredentialProvider,
  GitCredentialRegistry,
  GitCredentialRequest,
  GitTransport,
  HttpRouteResponse,
  PluginStorage,
  RegisteredAgentTool,
} from "@heph/plugin-sdk/host"
import type {
  ArtifactRef,
  PluginRuntimeHealth,
  StoreDomainEvent,
} from "@heph/protocol"
import type { HephStore, OutboxRecord } from "@heph/store"
import { Context, Service } from "cordis"
import { type ZodType, z } from "zod"
import type { PathWriteLock } from "./write-lock.js"

export type Logger = (message: string, error?: unknown) => void

export const defaultLogger: Logger = (message, error) => {
  const detail =
    error instanceof Error
      ? error.message
      : error === undefined
        ? ""
        : String(error)
  console.error(`[heph-work] ${message}${detail ? `: ${detail}` : ""}`)
}

export type { ClientPluginEntry, HttpRouteResponse }

export type HttpRequestHandler = (
  req: IncomingMessage,
) => HttpRouteResponse | Promise<HttpRouteResponse>

/** Invoked strictly after Bearer auth verification of the upgrade request. */
export type WsUpgradeHandler = (
  req: IncomingMessage,
  socket: Duplex,
  head: Buffer,
) => void

export interface HttpRouteSpec {
  /** Defaults to `"http"`. */
  kind?: "http" | "ws"
  /**
   * Route matching: `"exact"` (default) or `"prefix"`. Prefix routes match
   * the path itself and everything under it (`/p` matches `/p` and `/p/x`,
   * never `/p-x`). Only meaningful for `kind: "http"`.
   */
  match?: "exact" | "prefix"
  /**
   * Verb, uppercased. Required for exact http routes; prefix http routes
   * default to the wildcard `"*"`. Ignored for `"ws"`.
   */
  method?: string
  path: string
  handler: HttpRequestHandler | WsUpgradeHandler
}

interface PrefixRoute {
  method: string
  path: string
  handler: HttpRequestHandler
}

/** `Q` matches prefix `P` iff `Q === P` or `Q` lives strictly under `P`. */
function prefixMatches(prefix: string, path: string): boolean {
  return (
    path === prefix ||
    path.startsWith(prefix.endsWith("/") ? prefix : `${prefix}/`)
  )
}

export class HttpRouteRegistryService extends Service {
  private readonly httpRoutes = new Map<string, HttpRequestHandler>()
  private readonly prefixRoutes: PrefixRoute[] = []
  private readonly wsRoutes = new Map<string, WsUpgradeHandler>()

  constructor(ctx: Context) {
    super(ctx, "http")
  }

  register(spec: HttpRouteSpec): void {
    const kind = spec.kind ?? "http"
    if (kind === "http") {
      const match = spec.match ?? "exact"
      const handler = spec.handler as HttpRequestHandler
      if (match === "prefix") {
        const method = spec.method?.toUpperCase() ?? "*"
        if (
          this.prefixRoutes.some(
            (route) => route.method === method && route.path === spec.path,
          )
        ) {
          throw new Error(
            `duplicate http route "prefix ${method} ${spec.path}"`,
          )
        }
        const route: PrefixRoute = { method, path: spec.path, handler }
        this.prefixRoutes.push(route)
        this.ctx.effect(
          () => () => {
            const index = this.prefixRoutes.indexOf(route)
            if (index >= 0) this.prefixRoutes.splice(index, 1)
          },
          `http.register(prefix ${method} ${spec.path})`,
        )
        return
      }
      const method = spec.method?.toUpperCase()
      if (!method) {
        throw new Error(`http route "${spec.path}" requires a method`)
      }
      const key = `${method} ${spec.path}`
      if (this.httpRoutes.has(key)) {
        throw new Error(`duplicate http route "${key}"`)
      }
      this.httpRoutes.set(key, handler)
      this.ctx.effect(
        () => () => {
          this.httpRoutes.delete(key)
        },
        `http.register(${key})`,
      )
      return
    }
    if (this.wsRoutes.has(spec.path)) {
      throw new Error(`duplicate ws route "${spec.path}"`)
    }
    const handler = spec.handler as WsUpgradeHandler
    this.wsRoutes.set(spec.path, handler)
    this.ctx.effect(
      () => () => {
        this.wsRoutes.delete(spec.path)
      },
      `ws.register(${spec.path})`,
    )
  }

  has(method: string, path: string): boolean {
    return this.lookup(method, path) !== undefined
  }

  hasWs(path: string): boolean {
    return this.wsRoutes.has(path)
  }

  /**
   * Exact-over-prefix and method-over-wildcard precedence:
   * `METHOD path` → `"* path"` → longest matching `METHOD` prefix →
   * longest matching `"*"` prefix.
   */
  lookup(method: string, path: string): HttpRequestHandler | undefined {
    const verb = method.toUpperCase()
    const exact = this.httpRoutes.get(`${verb} ${path}`)
    if (exact !== undefined) return exact
    const exactStar = this.httpRoutes.get(`* ${path}`)
    if (exactStar !== undefined) return exactStar
    let matched: PrefixRoute | undefined
    for (const route of this.prefixRoutes) {
      if (!prefixMatches(route.path, path)) continue
      if (route.method !== verb && route.method !== "*") continue
      if (matched === undefined) {
        matched = route
        continue
      }
      // A concrete-verb route beats a `"*"` route; then longer path wins.
      const routeConcrete = route.method === verb ? 1 : 0
      const matchedConcrete = matched.method === verb ? 1 : 0
      if (routeConcrete !== matchedConcrete) {
        if (routeConcrete > matchedConcrete) matched = route
        continue
      }
      if (route.path.length > matched.path.length) matched = route
    }
    return matched?.handler
  }

  lookupWs(path: string): WsUpgradeHandler | undefined {
    return this.wsRoutes.get(path)
  }
}

export interface RpcMethodSpec {
  /** Only available via host dispatch, never via the external transport. */
  internal?: boolean
  method: string
  /** Optional zod schema validated against `params` at dispatch time. */
  inputSchema?: ZodType
  handler: (params: unknown) => unknown | Promise<unknown>
}

export class RpcMethodNotFoundError extends Error {
  constructor(method: string) {
    super(`rpc method "${method}" is not registered`)
    this.name = "RpcMethodNotFoundError"
  }
}

export class RpcInvalidParamsError extends Error {}

type EffectHandler = (effect: OutboxRecord) => void | Promise<void>
export class EffectRegistryService extends Service {
  private readonly handlers = new Map<string, EffectHandler>()
  constructor(ctx: Context) {
    super(ctx, "effects")
  }
  register(kind: string, handler: EffectHandler): void {
    if (!kind || this.handlers.has(kind))
      throw new Error(`Invalid or duplicate effect kind "${kind}"`)
    this.handlers.set(kind, handler)
    this.ctx.effect(
      () => () => {
        this.handlers.delete(kind)
      },
      `effects.register(${kind})`,
    )
  }
  async dispatch(effect: OutboxRecord): Promise<void> {
    await this.handlers.get(effect.kind)?.(effect)
  }
}

export class RpcRegistryService extends Service {
  private readonly methods = new Map<string, RpcMethodSpec>()

  constructor(ctx: Context) {
    super(ctx, "rpc")
  }

  register(spec: RpcMethodSpec): void {
    if (!spec.method) {
      throw new Error("rpc method spec requires a method name")
    }
    if (this.methods.has(spec.method)) {
      throw new Error(`duplicate rpc method "${spec.method}"`)
    }
    this.methods.set(spec.method, spec)
    this.ctx.effect(
      () => () => {
        this.methods.delete(spec.method)
      },
      `rpc.register(${spec.method})`,
    )
  }

  isInternal(method: string): boolean {
    return this.methods.get(method)?.internal === true
  }

  has(method: string): boolean {
    return this.methods.has(method)
  }

  list(): string[] {
    return [...this.methods.keys()].sort()
  }

  async dispatch(method: string, params: unknown): Promise<unknown> {
    const spec = this.methods.get(method)
    if (!spec) {
      throw new RpcMethodNotFoundError(method)
    }
    const input = spec.inputSchema?.safeParse(params)
    if (input && !input.success)
      throw new RpcInvalidParamsError(input.error.message, {
        cause: input.error,
      })
    return await spec.handler(input ? input.data : params)
  }
}

export interface CommandExecutionInput {
  args: string
  channelId?: string
  threadId?: string
  workspaceId?: string
}

export interface CommandExecutionResult {
  ok: boolean
  text?: string
  card?: { kind: "command"; name: string; payload: unknown }
  error?: string
}

export interface CommandSpec {
  name: string
  description: string
  usage?: string
  pluginId?: string
  handler(
    input: CommandExecutionInput,
  ): Promise<CommandExecutionResult> | CommandExecutionResult
}

function commandName(name: string): string {
  return name.trim().replace(/^[\s/]+/, "")
}

export class CommandRegistryService extends Service {
  private readonly specs = new Map<string, CommandSpec>()

  constructor(ctx: Context) {
    super(ctx, "commands")
  }

  register(spec: CommandSpec): void {
    const name = commandName(spec.name)
    if (!name || /\s/.test(name)) throw new Error("invalid command name")
    if (this.specs.has(name)) throw new Error(`duplicate command "${name}"`)
    this.ctx.effect(() => {
      this.specs.set(name, spec)
      return () => {
        this.specs.delete(name)
      }
    }, `commands.register(${name})`)
  }

  list(): Omit<CommandSpec, "handler">[] {
    return [...this.specs].map(([name, { description, usage, pluginId }]) => ({
      name,
      description,
      usage,
      pluginId,
    }))
  }

  async execute(
    name: string,
    input: CommandExecutionInput,
  ): Promise<CommandExecutionResult> {
    const spec = this.specs.get(commandName(name))
    if (!spec) return { ok: false, error: `Unknown command "${name}"` }
    return spec.handler(input)
  }
}

const toolRouting = z
  .object({
    intent: z
      .string()
      .max(64)
      .regex(/^[a-z][a-z0-9_-]*$/),
    guidance: z
      .string()
      .trim()
      .min(1)
      .max(256)
      .regex(/^[^\r\n]+$/),
  })
  .readonly()
  .optional()

const reservedAgentTools = new Set([
  "list_team_agents",
  "delegate_task",
  "task_status",
  "task_send",
  "task_cancel",
  "thread_read",
  "pending_request",
  "ask_parent",
  "ask_human_gate",
  "thread_post_artifact",
  "check_user_feedback",
  "workspace_list_threads",
  "workspace_search_messages",
])

export class AgentToolRegistryService extends Service {
  private readonly tools = new Map<string, RegisteredAgentTool>()

  constructor(ctx: Context) {
    super(ctx, "agentTools")
  }

  register(spec: AgentToolSpec, pluginId = this.ctx.pluginId): void {
    if (!pluginId)
      throw new Error("Agent tool registration requires a plugin ID")
    const tool = Object.freeze({
      ...spec,
      pluginId,
      routing: toolRouting.parse(spec.routing),
    })
    const { name } = tool
    if (typeof name !== "string" || !/^[a-z][a-z0-9_]{1,63}$/.test(name))
      throw new Error(`Invalid agent tool name "${name}"`)
    if (reservedAgentTools.has(name))
      throw new Error(`Reserved agent tool name "${name}"`)
    if (this.tools.has(name)) throw new Error(`Duplicate agent tool "${name}"`)
    if (!["read", "write", "confirm"].includes(tool.risk))
      throw new Error(`Invalid risk for agent tool "${name}"`)
    this.ctx.effect(() => {
      this.tools.set(name, tool)
      return () => {
        this.tools.delete(name)
      }
    }, `agentTools.register(${name})`)
  }

  list(): readonly RegisteredAgentTool[] {
    return [...this.tools.values()]
  }

  get(name: string): RegisteredAgentTool | undefined {
    return this.tools.get(name)
  }
}

export class GitCredentialRegistryService
  extends Service
  implements GitCredentialRegistry
{
  private readonly providers = new Map<string, GitCredentialProvider>()

  constructor(ctx: Context) {
    super(ctx, "gitCredentials")
  }

  register(provider: GitCredentialProvider): void {
    const { id } = provider
    if (!id?.trim() || this.providers.has(id))
      throw new Error("Invalid or duplicate Git credential provider")
    this.ctx.effect(() => {
      this.providers.set(id, provider)
      return () => {
        this.providers.delete(id)
      }
    }, `gitCredentials.register(${id})`)
  }

  /** Host only. Never read a secret until account selection is unambiguous. */
  async resolve(request: GitCredentialRequest): Promise<GitCredentialMatch> {
    let match: GitCredentialMatch = { kind: "none" }
    for (const provider of this.providers.values()) {
      request.signal.throwIfAborted()
      try {
        const result = await provider.resolve(Object.freeze({ ...request }))
        if (result.kind === "none") continue
        if (result.kind === "error") {
          const code = result.code
          // A JavaScript plugin can return arbitrary text despite the SDK type.
          switch (code) {
            case "ACCOUNT_MISSING":
            case "ACCOUNT_AMBIGUOUS":
            case "AUTH_INVALID":
              return { kind: "error", code }
            default:
              return { kind: "error", code: "SECRET_UNAVAILABLE" }
          }
        }
        if (result.kind !== "matched")
          return { kind: "error", code: "SECRET_UNAVAILABLE" }
        const { lease } = result
        if (!lease) return { kind: "error", code: "SECRET_UNAVAILABLE" }
        if (request.accountId && request.accountId !== lease.accountId)
          return { kind: "error", code: "ACCOUNT_MISSING" }
        if (match.kind === "matched")
          return { kind: "error", code: "ACCOUNT_AMBIGUOUS" }
        match = { kind: "matched", lease }
      } catch {
        // A provider exception can contain secret material.
        request.signal.throwIfAborted()
        return { kind: "error", code: "SECRET_UNAVAILABLE" }
      }
    }
    request.signal.throwIfAborted()
    return match
  }
}

export interface McpServerSpec {
  id: string
  command: string
  args?: string[]
  env?: Record<string, string>
  /** Unset means the spec applies to every workspace. */
  workspaceId?: string
}

interface McpLayers {
  user?: McpServerSpec
  fallback?: McpServerSpec
  plugins: { owner: string | Context; spec: McpServerSpec }[]
}

type McpLayer = { layer: "user_override" } | { scoped: true; owner?: string }

export class McpRegistryService extends Service {
  private readonly specs = new Map<string, McpLayers>()

  constructor(ctx: Context) {
    super(ctx, "mcpRegistry")
  }

  register(spec: McpServerSpec, owner?: string): void {
    const current = this.specs.get(spec.id)
    if (current?.fallback || current?.plugins.length) {
      throw new Error(`duplicate mcp server "${spec.id}"`)
    }
    this.upsert(spec, { scoped: true, owner })
  }

  upsert(spec: McpServerSpec, options?: McpLayer): void {
    const { id } = spec
    const layers: McpLayers = this.specs.get(id) ?? { plugins: [] }
    this.specs.set(id, layers)
    if (!options) {
      layers.fallback = spec
    } else if ("layer" in options) {
      layers.user = spec
    } else {
      this.ctx.effect(() => {
        const entry = { owner: options.owner ?? this.ctx, spec }
        layers.plugins.push(entry)
        return () => {
          const index = layers.plugins.indexOf(entry)
          if (index !== -1) layers.plugins.splice(index, 1)
          this.prune(id, layers)
        }
      }, `mcpRegistry.upsert(${id})`)
    }
  }

  private prune(id: string, layers: McpLayers) {
    if (
      !layers.user &&
      !layers.fallback &&
      !layers.plugins.length &&
      this.specs.get(id) === layers
    ) {
      this.specs.delete(id)
    }
  }

  remove(id: string, options?: McpLayer): boolean {
    const layers = this.specs.get(id)
    if (!layers) return false
    if (options && "layer" in options) {
      if (!layers.user) return false
      delete layers.user
    } else if (options) {
      const owner = options.owner ?? this.ctx
      const remaining = layers.plugins.filter((entry) => entry.owner !== owner)
      if (remaining.length === layers.plugins.length) return false
      layers.plugins = remaining
    } else {
      if (!layers.fallback) return false
      delete layers.fallback
    }
    this.prune(id, layers)
    return true
  }

  listAll(): McpServerSpec[] {
    return [...this.specs.values()].flatMap(
      (layers) =>
        layers.user ?? layers.plugins.at(-1)?.spec ?? layers.fallback ?? [],
    )
  }

  /** Global specs plus the specs scoped to `workspaceId`. */
  listForWorkspace(workspaceId: string): McpServerSpec[] {
    return this.listAll().filter(
      (spec) =>
        spec.workspaceId === undefined || spec.workspaceId === workspaceId,
    )
  }
}

export interface ArtifactAttachInput {
  workspaceId: string
  threadId: string
  turnId?: string
  kind: string
  label: string
  uri: string
  metadata?: unknown
}

/** Thin seam over the persisted artifact repository. */
export class ArtifactService extends Service {
  private readonly store: HephStore

  constructor(ctx: Context, store: HephStore) {
    super(ctx, "artifacts")
    this.store = store
  }

  attach(input: ArtifactAttachInput): ArtifactRef {
    return this.store.artifacts.attach(input)
  }

  listByThread(threadId: string): ArtifactRef[] {
    return this.store.artifacts.listByThread(threadId)
  }
}

export type GateHook = (event: StoreDomainEvent) => void | Promise<void>

/**
 * Observers-only gate seam. Hooks fire on gate lifecycle domain events;
 * there is deliberately NO resolve surface — `gate.resolve` is
 * human-only at the store layer (Red Line #4).
 */
export class GateRegistryService extends Service {
  private readonly store: HephStore
  private readonly logger: Logger

  constructor(ctx: Context, store: HephStore, logger: Logger = defaultLogger) {
    super(ctx, "gates")
    this.store = store
    this.logger = logger
  }

  registerHook(hook: GateHook): () => void {
    const unsubscribe = this.store.events.subscribe((event) => {
      if (
        event.type !== "gate.raised" &&
        event.type !== "gate.resolved" &&
        event.type !== "gate.cancelled"
      ) {
        return
      }
      try {
        const result = hook(event)
        if (result instanceof Promise) {
          result.catch((error) => {
            this.logger(`gate hook rejected for ${event.type}`, error)
          })
        }
      } catch (error) {
        this.logger(`gate hook threw for ${event.type}`, error)
      }
    })
    this.ctx.effect(() => unsubscribe, "gates.registerHook")
    return unsubscribe
  }
}

/**
 * Registry of browser client plugin entries (extension seam 6). Host
 * plugins register the entry URLs the workbench should load after it
 * connects; entries are read by the daemon over a read-only RPC and
 * mounted on the client Cordis kernel. Registrations are reversible
 * `ctx.effect`s, mirroring `HttpRouteRegistryService`.
 */
export class ClientPluginRegistryService extends Service {
  private readonly entries = new Map<string, ClientPluginEntry>()

  constructor(ctx: Context) {
    super(ctx, "clientPlugins")
  }

  register(entry: ClientPluginEntry): void {
    if (this.entries.has(entry.id)) {
      throw new Error(`duplicate client plugin entry "${entry.id}"`)
    }
    this.entries.set(entry.id, entry)
    this.ctx.effect(
      () => () => {
        this.entries.delete(entry.id)
      },
      `clientPlugins.register(${entry.id})`,
    )
  }

  /** Frozen snapshot in registration order (stable for RPC responses). */
  list(): ClientPluginEntry[] {
    return [...this.entries.values()]
  }
}

/**
 * The realm-root context. Cordis 4 rc scopes service provisions to the
 * providing plugin's own fiber, and `locate()` walks parent fibers only
 * — a sibling plugin reading `ctx.acp` throws. `Service.provide()`
 * allocates each service's isolation key on the realm root with a
 * realm-wide store, so reading through the ROOT context resolves
 * sibling-provided services without `inject` declarations and without
 * throwing (`_getImpl(prop, false)` on the root fiber). Falls back to
 * the given context when it is already the root.
 */
export function rootContext(ctx: Context): Context {
  const root = (ctx as unknown as Record<PropertyKey, unknown>)[
    (Context as unknown as { root: PropertyKey }).root
  ]
  return typeof root === "object" && root !== null ? (root as Context) : ctx
}

declare module "cordis" {
  interface Context {
    readonly pluginId?: string
    agentTools: AgentToolRegistryService
    gitCredentials: GitCredentialRegistryService
    gitTransport: GitTransport
    readonly storage: PluginStorage
    reportHealth(update: Partial<PluginRuntimeHealth>): void
    locks: PathWriteLock
    store: HephStore
    logger: Logger
    http: HttpRouteRegistryService
    effects: EffectRegistryService
    rpc: RpcRegistryService
    commands: CommandRegistryService
    mcpRegistry: McpRegistryService
    artifacts: ArtifactService
    gates: GateRegistryService
    clientPlugins: ClientPluginRegistryService
  }
}
