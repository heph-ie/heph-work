import type { Readable } from "node:stream"
import type {
  ArtifactRef,
  PluginRuntimeHealth,
  StoreDomainEvent,
} from "@heph/protocol"

export interface PluginStorage {
  readonly dataDir: string
  resolvePath(...segments: string[]): string
  readJson<T>(key: string): T | undefined
  writeJson(key: string, value: unknown): void
  delete(key: string): void
}

export interface HttpRequest extends AsyncIterable<Uint8Array> {
  readonly method?: string
  readonly url?: string
  readonly headers: Readonly<Record<string, string | string[] | undefined>>
}
export interface StreamableFileHandle {
  stat(): Promise<{ isFile(): boolean; size: number }>
  createReadStream(options?: { start?: number; end?: number }): Readable
  close(): Promise<void>
}

export interface HttpRouteResponse {
  status: number
  headers?: Record<string, string>
  body?: string | Uint8Array
  stream?: AsyncIterable<Uint8Array>
  filePath?: string
  /** Transfers ownership to the daemon. Takes precedence over filePath. */
  fileHandle?: StreamableFileHandle
}
// Only depend on the Zod methods used by hosts across plugin versions.
interface RpcInputSchema<T> {
  parse(params: unknown): T
  safeParse(
    params: unknown,
  ): { success: true; data: T } | { success: false; error: Error }
}

export interface RpcMethodSpec {
  method: string
  /** Optional zod schema validated against `params` at dispatch time. */
  inputSchema?: RpcInputSchema<unknown>
  handler: (params: unknown) => unknown | Promise<unknown>
}

/** Dispatch validates once and reports invalid params before invoking the handler. */
export function registerTypedRpc<T>(
  ctx: { rpc: Registry<RpcMethodSpec> },
  method: string,
  inputSchema: RpcInputSchema<T>,
  handler: (params: T) => unknown,
): void {
  ctx.rpc.register({
    method,
    inputSchema,
    handler: (params) => handler(params as T),
  })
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
export interface McpServerSpec {
  id: string
  command: string
  args?: string[]
  env?: Record<string, string>
  /** Unset means the spec applies to every workspace. */
  workspaceId?: string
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
export type GateHook = (event: StoreDomainEvent) => void | Promise<void>
export interface ClientPluginEntry {
  /** Unique entry id; duplicates throw. */
  id: string
  /** Absolute path or daemon-relative URL of the loadable ES module. */
  url: string
  styles?: string[]
  /** Set by the host from the declaring plugin manifest. */
  permissions?: readonly string[]
  /** Opaque config handed to the mounted component as plugin config. */
  config?: unknown
}

interface Registry<T> {
  register(spec: T): void
}
export interface UpgradeSocket extends AsyncIterable<Uint8Array> {
  write(data: string | Uint8Array): boolean
  end(): void
  destroy(error?: Error): void
}

export type AgentToolRisk = "read" | "write" | "confirm"
export type AgentToolRoleScope = "lead" | "subagent" | "all"
export type EffectivePermissionPolicy =
  "readonly" | "ask" | "accept_edits" | "full_access"

export interface AgentToolCallerContext {
  /** Owning workspace when the tool targets a different project. */
  readonly threadWorkspaceId?: string
  readonly workspaceId: string
  readonly channelId: string
  readonly threadId: string
  /** Present only during invocation. */
  readonly turnId?: string
  readonly agentProfileId: string
  /** Lowest policy allowed by the profile, thread and delegated task. */
  readonly permissionPolicy: EffectivePermissionPolicy
  readonly isSubagent: boolean
  readonly worktreePath?: string
  readonly signal: AbortSignal
}

export interface AgentToolConfirmPresentation {
  /** Short title shown to the reviewer in Needs you. */
  title: string
  /** Optional concise markdown/plain detail shown to the human reviewer. */
  detail?: string
}

export interface PreparedAgentAction {
  confirm?: AgentToolConfirmPresentation | null
  execute: () => unknown | Promise<unknown>
}

export type AgentToolPreparation =
  PreparedAgentAction | { ok: false; code: string; execute?: never }

export interface AgentToolSpec<Input = unknown> {
  /** Globally unique snake_case tool name, such as `todo_create`. */
  name: string
  /** Clear model-facing description including usage constraints. */
  description: string
  /** Static plugin guidance for eligible callers. One line per intent. */
  routing?: { readonly intent: string; readonly guidance: string }
  /** Plain object JSON Schema advertised to MCP without a shared validator. */
  inputJsonSchema: Record<string, unknown>
  /** Defaults to checking for a plain object. */
  parseInput?: (raw: unknown) => Input
  /** Defaults to all roles. */
  roleScope?: AgentToolRoleScope
  /** The host enforces this risk against the caller's effective policy. */
  risk: AgentToolRisk
  /** Capture the reviewed target once. Supersedes confirmSummary and handler. */
  prepare?: (
    input: Input,
    caller: AgentToolCallerContext,
  ) => AgentToolPreparation | Promise<AgentToolPreparation>
  /** Return a summary to request confirmation below full access. */
  confirmSummary?: (
    input: Input,
    caller: AgentToolCallerContext,
  ) =>
    | AgentToolConfirmPresentation
    | null
    | Promise<AgentToolConfirmPresentation | null>
  handler: (
    input: Input,
    caller: AgentToolCallerContext,
  ) => unknown | Promise<unknown>
}

type ParsedAgentTool<Input, CallbackInput = Input> = Omit<
  AgentToolSpec<CallbackInput>,
  "parseInput"
> & { parseInput: (raw: unknown) => Input }

/** MCP input schemas are embedded in the protocol envelope. */
export function mcpInputSchema(schema: Record<string, unknown>) {
  const { $schema, ...input } = schema
  return input
}

/** The host parses once before calling any callback with the same input.
 * Only the heterogeneous registry needs to erase that input type. */
export function defineAgentTool<Input>(
  spec: ParsedAgentTool<Input>,
): ParsedAgentTool<Input, unknown> {
  return {
    ...spec,
    inputJsonSchema: mcpInputSchema(spec.inputJsonSchema),
  } as ParsedAgentTool<Input, unknown>
}

export type RegisteredAgentTool = AgentToolSpec & { readonly pluginId: string }

export interface GitCredentialRequest {
  readonly operation: "clone" | "fetch" | "pull" | "push" | "ls-remote"
  readonly protocol: "https"
  readonly host: string
  readonly port?: number
  readonly path: string
  readonly workspaceId?: string
  readonly accountId?: string
  readonly signal: AbortSignal
}

export interface GitCredentialLease {
  readonly accountId: string
  readonly username: string
  readSecret(): Promise<string>
}

export type GitCredentialMatch =
  | { kind: "none" }
  | { kind: "matched"; lease: GitCredentialLease }
  | {
      kind: "error"
      code:
        | "ACCOUNT_AMBIGUOUS"
        | "ACCOUNT_MISSING"
        | "SECRET_UNAVAILABLE"
        | "AUTH_INVALID"
    }

export interface GitCredentialProvider {
  readonly id: string
  resolve(request: GitCredentialRequest): Promise<GitCredentialMatch>
}

export type GitCredentialRegistry = Registry<GitCredentialProvider>

export { type GitSyncCode, GitTransportCodeSchema } from "@heph/protocol"

export interface GitTransport {
  run(
    cwd: string,
    args: string[],
    options: Pick<
      GitCredentialRequest,
      "operation" | "workspaceId" | "accountId"
    > & {
      remote?: string
      url?: string
      signal?: AbortSignal
      timeoutMs?: number
    },
  ): Promise<{ stdout: string; stderr: string }>
}

export interface TextGenerationRequest {
  providerId?: string
  modelId?: string
  purpose: "git-commit" | "change-request"
  locale: "en" | "zh-CN"
  diffExcerpt: string
  signal: AbortSignal
}

export type GeneratedText =
  | { kind: "git-commit"; message: string }
  | { kind: "change-request"; title: string; body: string }

export interface HephHostContext {
  /** Thread invalidations for trusted execution plugins only. */
  subscribeExecutionChanges?(listener: (threadId: string) => void): () => void
  /** Only supplied to the bundled Git plugin. */
  textGeneration?: {
    generate(input: TextGenerationRequest): Promise<GeneratedText>
  }
  gitCredentials: GitCredentialRegistry
  /** Only the bundled Git consumer receives this capability. */
  gitTransport?: GitTransport
  /** Sandboxed plugins can inspect only their own registered handlers. */
  agentTools: Registry<AgentToolSpec> & {
    list(): readonly RegisteredAgentTool[]
    get(name: string): RegisteredAgentTool | undefined
  }
  http: Registry<
    | {
        path: string
        method: string
        kind?: "http"
        match?: "exact" | "prefix"
        handler(
          req: HttpRequest,
        ): HttpRouteResponse | Promise<HttpRouteResponse>
      }
    | {
        kind: "ws"
        path: string
        handler(req: HttpRequest, socket: UpgradeSocket, head: Uint8Array): void
      }
  >
  rpc: Registry<RpcMethodSpec> & {
    dispatch(method: string, params: unknown): Promise<unknown>
  }
  commands: Registry<CommandSpec> & {
    execute(
      name: string,
      input: CommandExecutionInput,
    ): Promise<CommandExecutionResult>
  }
  mcpRegistry: Registry<McpServerSpec> & {
    upsert(spec: McpServerSpec): void
    remove(id: string): boolean
    listAll(): McpServerSpec[]
    listForWorkspace(workspaceId: string): McpServerSpec[]
  }
  artifacts: {
    attach(input: ArtifactAttachInput): ArtifactRef
    listByThread(threadId: string): ArtifactRef[]
  }
  gates: { registerHook(hook: GateHook): () => void }
  clientPlugins: Registry<ClientPluginEntry>
  locks: {
    isLocked(targetPath: string): boolean
    withWriteLocks<T>(
      targetPaths: readonly string[],
      ownerId: string,
      fn: () => Promise<T> | T,
    ): Promise<T>
    withWriteLock<T>(
      targetPath: string,
      ownerId: string,
      fn: () => Promise<T> | T,
    ): Promise<T>
  }
  storage: PluginStorage
  logger(message: string, error?: unknown): void
  reportHealth(update: Partial<PluginRuntimeHealth>): void
}
type HostCleanup = () => void | Promise<void>
type HostApply = (
  ctx: HephHostContext,
  config?: unknown,
) => void | HostCleanup | Promise<void> | Promise<HostCleanup | undefined>
export type HephHostPlugin = HostApply | { name?: string; apply: HostApply }
export function defineHostPlugin<T extends HephHostPlugin>(plugin: T): T {
  return plugin
}
export * from "./attempt.js"
export * from "./execution.js"
