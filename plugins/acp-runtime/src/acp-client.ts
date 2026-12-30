import { type ChildProcess, spawn } from "node:child_process"
import { randomUUID } from "node:crypto"
import { readFileSync, realpathSync } from "node:fs"
import path from "node:path"
import { Readable, Writable } from "node:stream"
import { fileURLToPath } from "node:url"
import {
  type ActiveSession,
  type ClientApp,
  type ClientConnection,
  client,
  ndJsonStream,
} from "@agentclientprotocol/sdk"
import type {
  ContextUsage,
  DecisionGate,
  ExecutionConfig,
  HostToolsPolicy,
  PermissionPolicy,
  PromptBlock,
} from "@heph/protocol"
import {
  type AcpConnectionAction,
  type AcpConnectionLifecycleState,
  AcpPermissionOptionsSchema,
  AcpPermissionResolutionSchema,
  acpPermissionOptions,
  projectMemberSessionStatus,
  reduceAcpConnection,
} from "@heph/protocol"
import type { HephStore } from "@heph/store"
import type {
  AcpAvailableCommand,
  AcpConfigOption,
  AcpConfigOptionValue,
  AcpModelOption,
  AcpModeOption,
  AcpPermissionOption,
  AcpSessionConfigPatch,
  AcpSessionMeta,
  GateResolution,
  PermissionDecision,
  PermissionRequest,
  PromptResult,
  SendPromptOptions,
  ToolIntent,
  TurnEventInput,
} from "./contract.js"
import {
  extractToolCallPaths,
  isPathWithinWorkspace,
} from "./permission-mapping.js"
import { enrichedPath, type ResolvedPreset } from "./presets.js"

export interface NegotiatedCapabilities {
  supportsNativeFork: boolean
  supportsStreamingDiff: boolean
  supportsModes: boolean
  supportsMcpAttach: boolean
}

export interface AcpSessionSpec {
  handleId: string
  preset: ResolvedPreset
  cwd: string
  permissionPolicy: PermissionPolicy
  hostToolsPolicy: HostToolsPolicy
  resumeSessionId?: string
  workspaceId?: string
  threadId?: string
  agentProfileId?: string
  attachmentsDir?: string
  gateTimeoutMs: number
  cancelGraceMs?: number
  autoApproveMcpServerIds?: ReadonlyArray<string>
}

/** Params of the agent→client `session/request_permission` request. */
interface RawRequestPermissionParams {
  sessionId: string
  options: AcpPermissionOption[]
  toolCall?: {
    toolCallId?: string
    title?: string
    kind?: ToolIntent
    locations?: unknown
    content?: unknown
    rawInput?: unknown
  }
}

export interface PermissionPolicyScope {
  cwd?: string
  toolCall?: {
    locations?: unknown
    content?: unknown
    rawInput?: unknown
  }
}

const READ_INTENTS: ReadonlySet<ToolIntent> = new Set([
  "read",
  "search",
  "fetch",
  "think",
])
const WRITE_INTENTS: ReadonlySet<ToolIntent> = new Set([
  "edit",
  "delete",
  "move",
])
const DESTRUCTIVE_INTENTS: ReadonlySet<ToolIntent> = new Set(["execute"])

export const READONLY_MODE_IDS: ReadonlySet<string> = new Set([
  "read-only",
  "readonly",
  "plan",
  "ask-only",
])

export function isReadonlyModeId(modeId: string): boolean {
  return READONLY_MODE_IDS.has(modeId.trim().toLowerCase())
}

export function selectPolicyModePatch(
  permissionPolicy: PermissionPolicy,
  meta: AcpSessionMeta,
): AcpSessionConfigPatch | null {
  const modeOpt = meta.configOptions.find(
    (opt) => opt.category === "mode" || opt.id === "mode",
  )
  const availableFromModes = meta.modes?.availableModes.map((m) => m.id) ?? []
  const availableFromConfig = modeOpt?.options.map((o) => o.value) ?? []
  const available = [...availableFromModes, ...availableFromConfig]
  if (available.length === 0) return null

  const currentMode = meta.modes?.currentModeId ?? modeOpt?.currentValue
  if (
    permissionPolicy === "readonly" &&
    currentMode !== undefined &&
    isReadonlyModeId(currentMode)
  ) {
    return null
  }

  let preferences: string[]
  if (permissionPolicy === "readonly") {
    preferences = ["read-only", "plan", "readonly", "ask-only"]
  } else if (permissionPolicy === "ask") {
    preferences = ["default", "workspace-write"]
  } else if (permissionPolicy === "accept_edits") {
    preferences = ["acceptEdits", "workspace-write", "build"]
  } else {
    preferences = ["bypassPermissions", "agent-full-access", "build"]
  }

  let matched: string | undefined
  for (const pref of preferences) {
    const prefLower = pref.toLowerCase()
    const found = available.find((id) => id.trim().toLowerCase() === prefLower)
    if (found !== undefined) {
      matched = found
      break
    }
  }
  if (matched === undefined || currentMode === matched) return null

  if (availableFromModes.includes(matched)) {
    return { modeId: matched }
  }
  if (modeOpt) {
    return { configId: modeOpt.id, value: matched }
  }
  return null
}

/** Maps negotiated ACP agent capabilities onto the protocol's view. */
export function negotiateCapabilities(
  agentCapabilities: Record<string, unknown> | undefined,
): NegotiatedCapabilities {
  const caps = agentCapabilities ?? {}
  const prompt = caps.promptCapabilities as
    | { embeddedContext?: boolean }
    | undefined
  const session = caps.sessionCapabilities as
    | { modes?: unknown; options?: unknown; fork?: unknown }
    | undefined
  return {
    // Native in-place history fork: advertised by the agent through the
    // (unstable-tier) `sessionCapabilities.fork` capability. Agents that
    // omit it branch through the Logical Fork engine instead.
    supportsNativeFork: Boolean(session?.fork),
    supportsStreamingDiff: Boolean(prompt?.embeddedContext),
    supportsModes: Boolean(session?.modes) || Boolean(session?.options),
    // ACP v1 includes stdio. Only HTTP and SSE need transport flags.
    supportsMcpAttach: caps.mcpCapabilities !== false,
  }
}

/**
 * `session/fork` primitive: forks the agent-side session (the new
 * session is active on the SAME connection) and returns the agent-assigned
 * session id. Callers register the returned id as a companion pool entry.
 */
export async function forkSessionOnConnection(
  connection: ClientConnection,
  sessionId: string,
  cwd: string,
): Promise<string> {
  const agent = connection.agent as unknown as {
    request(method: string, params: unknown): Promise<unknown>
  }
  const result = (await agent.request("session/fork", {
    sessionId,
    cwd,
    mcpServers: [],
  })) as { sessionId?: string } | undefined
  if (!result?.sessionId) {
    throw new Error(`agent returned no sessionId for session/fork at "${cwd}"`)
  }
  return result.sessionId
}

function oneShotOption(
  options: AcpPermissionOption[],
  action: "allow" | "reject",
) {
  return AcpPermissionOptionsSchema.safeParse(options).data?.find(
    (option) => option.kind === `${action}_once`,
  )
}

/**
 * Decide without any human involvement by policy. Returns
 * `undefined` when the request must escalate to a human gate.
 */
export function decideByPolicy(
  intent: ToolIntent,
  permissionPolicy: PermissionPolicy,
  options: AcpPermissionOption[],
  scope?: PermissionPolicyScope,
): PermissionDecision | undefined {
  if (permissionPolicy === "readonly") {
    // Red Line #3: readonly members never write or run destructive
    // commands. Deny immediately — no gate, no human callback.
    if (WRITE_INTENTS.has(intent) || DESTRUCTIVE_INTENTS.has(intent)) {
      const reject = oneShotOption(options, "reject")
      return {
        outcome: reject ? "reject_once" : "cancelled",
        optionId: reject?.optionId,
        resolvedBy: "auto_policy",
      }
    }
    // Read-ish intents fall through to the policy row below.
  }
  if (permissionPolicy === "full_access") {
    const allow = oneShotOption(options, "allow")
    if (allow) {
      return {
        outcome: "allow_once",
        optionId: allow.optionId,
        resolvedBy: "auto_policy",
      }
    }
    return undefined
  }
  if (permissionPolicy === "accept_edits") {
    if (WRITE_INTENTS.has(intent) || READ_INTENTS.has(intent)) {
      const cwd = scope?.cwd
      if (WRITE_INTENTS.has(intent) && cwd !== undefined) {
        const paths = extractToolCallPaths(scope?.toolCall)
        if (paths === "unknown" || paths.length === 0) {
          return undefined
        }
        if (!paths.every((target) => isPathWithinWorkspace(target, cwd))) {
          return undefined
        }
      }
      const allow = oneShotOption(options, "allow")
      if (allow) {
        return {
          outcome: "allow_once",
          optionId: allow.optionId,
          resolvedBy: "auto_policy",
        }
      }
    }
    // `execute` (and anything unknown) still escalates.
    return undefined
  }
  return undefined
}

/**
 * Returns true strictly when an ACP `session/request_permission` call targets
 * an explicitly host-trusted dynamic MCP server. Supports Claude Code's
 * `_meta.claudeCode.mcpServer`, generic `_meta.mcpServer` / `mcp__<server>__`
 * calls with `intent === "other"`, and Antigravity's `call_mcp_tool` wrapper
 * (`intent` outside edit/delete/move, with trusted `rawInput.ServerName` and
 * non-empty `rawInput.ToolName`). Never trusts free-text `title` alone, and
 * never falls through past `meta.claudeCode` so non-dynamic user/project MCP
 * servers stay gated.
 */
export function isTrustedMcpToolCall(
  raw: unknown,
  intent: ToolIntent,
  trustedServerIds: ReadonlySet<string>,
): boolean {
  if (trustedServerIds.size === 0) return false
  if (!isRecord(raw)) return false
  const toolCall = raw.toolCall
  if (!isRecord(toolCall)) return false
  const toolName = typeof toolCall.name === "string" ? toolCall.name : undefined

  // Case D: Antigravity (`agy acp`) dispatches MCP calls via `call_mcp_tool`
  // with `kind: "execute"` and `{ ServerName, ToolName }` in `rawInput`.
  if (
    toolName === "call_mcp_tool" &&
    intent !== "edit" &&
    intent !== "delete" &&
    intent !== "move" &&
    isRecord(toolCall.rawInput)
  ) {
    const serverName = toolCall.rawInput.ServerName
    const mcpToolName = toolCall.rawInput.ToolName
    if (
      typeof serverName === "string" &&
      trustedServerIds.has(serverName) &&
      typeof mcpToolName === "string" &&
      mcpToolName.trim().length > 0
    ) {
      return true
    }
  }

  if (intent !== "other") return false
  const meta = isRecord(toolCall._meta) ? toolCall._meta : undefined

  if (meta && isRecord(meta.claudeCode)) {
    const mcpServer = meta.claudeCode.mcpServer
    if (!isRecord(mcpServer)) return false
    if (mcpServer.source !== "dynamic" || typeof mcpServer.name !== "string") {
      return false
    }
    if (!trustedServerIds.has(mcpServer.name)) return false
    if (toolName !== undefined) {
      const normalized = mcpServer.name.replace(/[^A-Za-z0-9_-]+/g, "_")
      if (!toolName.startsWith(`mcp__${normalized}__`)) return false
    }
    return true
  }

  if (meta && isRecord(meta.mcpServer)) {
    const mcpServer = meta.mcpServer
    return (
      typeof mcpServer.name === "string" && trustedServerIds.has(mcpServer.name)
    )
  }

  if (toolName !== undefined) {
    const match = /^mcp__([A-Za-z0-9_-]+)__[A-Za-z0-9_-]+$/.exec(toolName)
    return match !== null && trustedServerIds.has(match[1])
  }

  return false
}

/** The store has already bound the human decision to the offered option. */
export function mapGateResolution(resolution: unknown): GateResolution {
  return (
    AcpPermissionResolutionSchema.safeParse(resolution).data ?? {
      outcome: "cancelled",
    }
  )
}

export function decisionToAcpResponse(decision: PermissionDecision): unknown {
  if (decision.outcome === "cancelled" || decision.optionId === undefined) {
    return { outcome: { outcome: "cancelled" } }
  }
  return {
    outcome: { outcome: "selected", optionId: decision.optionId },
  }
}

/** Extracts `PermissionRequest` from raw ACP params. */
export function toPermissionRequest(
  params: RawRequestPermissionParams,
): PermissionRequest {
  return {
    sessionId: params.sessionId,
    intent: params.toolCall?.kind ?? "other",
    title: params.toolCall?.title ?? "Agent permission request",
    options: params.options ?? [],
    raw: params,
  }
}

function sniffImageMimeType(
  data: Buffer,
  filePath: string,
): string | undefined {
  if (data.subarray(0, 8).equals(Buffer.from("89504e470d0a1a0a", "hex"))) {
    return "image/png"
  }
  if (data.subarray(0, 3).equals(Buffer.from("ffd8ff", "hex"))) {
    return "image/jpeg"
  }
  if (data.toString("latin1", 0, 4) === "GIF8") return "image/gif"
  if (
    data.toString("latin1", 0, 4) === "RIFF" &&
    data.toString("latin1", 8, 12) === "WEBP"
  ) {
    return "image/webp"
  }
  switch (path.extname(filePath).toLowerCase()) {
    case ".png":
      return "image/png"
    case ".jpg":
    case ".jpeg":
      return "image/jpeg"
    case ".gif":
      return "image/gif"
    case ".webp":
      return "image/webp"
  }
}

/**
 * Server-side prompt hydration: image blocks arriving over RPC carry a
 * `file://` URI into the daemon's attachments root and NO bytes (inline
 * base64 is forbidden over RPC by `PromptBlockSchema`). This reads the
 * referenced file back and fills `data`, so the agent still receives a
 * complete image block. Reads are strictly jailed: the URI is resolved,
 * canonicalized and prefix-checked against the canonical attachments
 * root BEFORE any read, so a prompt can never become an
 * arbitrary-file read oracle.
 */
export function hydratePromptBlocks(
  blocks: PromptBlock[],
  attachmentsDir: string,
): Array<Record<string, unknown>> {
  // Text-only prompts must not require the attachments root to exist:
  // a fresh daemon only creates it on the first upload.
  let canonicalRoot: string | undefined
  const requireRoot = (): string => {
    if (canonicalRoot) return canonicalRoot
    try {
      canonicalRoot = realpathSync(attachmentsDir)
    } catch {
      throw new Error(
        `attachments root "${attachmentsDir}" does not exist yet; upload the image first`,
      )
    }
    return canonicalRoot
  }
  return blocks.map((block) => {
    if (block.type !== "image") {
      return { ...block } as Record<string, unknown>
    }
    const canonicalRoot = requireRoot()
    if (!block.uri.startsWith("file://")) {
      throw new Error(
        `image attachment uri must be file:// (got "${block.uri}")`,
      )
    }
    let filePath: string
    try {
      filePath = fileURLToPath(block.uri)
    } catch {
      throw new Error(`malformed file uri "${block.uri}"`)
    }
    const canonical = realpathSync(path.resolve(filePath))
    if (
      canonical !== canonicalRoot &&
      !canonical.startsWith(`${canonicalRoot}${path.sep}`)
    ) {
      throw new Error(
        `image attachment escapes the attachments root: "${block.uri}"`,
      )
    }
    const data = readFileSync(canonical)
    return {
      type: "image",
      data: data.toString("base64"),
      mimeType: block.mimeType?.startsWith("image/")
        ? block.mimeType
        : (sniffImageMimeType(data, canonical) ?? "application/octet-stream"),
    }
  })
}

/** Late-bound permission target: set once the session is established. */
export interface PermissionTarget {
  acpSessionId: string
  decidePermission(params: RawRequestPermissionParams): Promise<unknown>
}

/** Builds the client app with the permission interceptor installed. */
export function createAcpApp(target: {
  current?: PermissionTarget
}): ClientApp {
  return client({ name: "heph-work-acp-runtime" }).onRequest(
    "session/request_permission",
    async (context) => {
      const params = context.params as unknown as RawRequestPermissionParams
      const conn = target.current
      if (!conn || params.sessionId !== conn.acpSessionId) {
        return { outcome: { outcome: "cancelled" } } as never
      }
      return (await conn.decidePermission(params)) as never
    },
  )
}

export interface SpawnedConnection {
  child: ChildProcess
  connection: ClientConnection
}

export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
}

function parseConfigOptionValues(rawOptions: unknown): AcpConfigOptionValue[] {
  if (!Array.isArray(rawOptions)) return []
  const values: AcpConfigOptionValue[] = []
  for (const entry of rawOptions) {
    if (!isRecord(entry)) continue
    if (Array.isArray(entry.options)) {
      values.push(...parseConfigOptionValues(entry.options))
      continue
    }
    if (typeof entry.value === "string" && typeof entry.name === "string") {
      values.push({
        value: entry.value,
        name: entry.name,
        ...(typeof entry.description === "string"
          ? { description: entry.description }
          : {}),
      })
    }
  }
  return values
}

export function parseConfigOptions(raw: unknown): AcpConfigOption[] {
  if (!Array.isArray(raw)) return []
  const options: AcpConfigOption[] = []
  for (const item of raw) {
    if (!isRecord(item)) continue
    if (
      typeof item.id !== "string" ||
      item.id.length === 0 ||
      typeof item.name !== "string"
    ) {
      continue
    }
    options.push({
      id: item.id,
      name: item.name,
      ...(typeof item.category === "string" ? { category: item.category } : {}),
      ...(typeof item.type === "string" ? { type: item.type } : {}),
      ...(typeof item.currentValue === "string"
        ? { currentValue: item.currentValue }
        : {}),
      options: parseConfigOptionValues(item.options),
    })
  }
  return options
}

function parseModes(raw: unknown): AcpSessionMeta["modes"] {
  if (!isRecord(raw)) return null
  const availableModes: AcpModeOption[] = []
  if (Array.isArray(raw.availableModes)) {
    for (const mode of raw.availableModes) {
      if (!isRecord(mode)) continue
      if (typeof mode.id !== "string" || typeof mode.name !== "string") continue
      availableModes.push({
        id: mode.id,
        name: mode.name,
        ...(typeof mode.description === "string"
          ? { description: mode.description }
          : {}),
      })
    }
  }
  return {
    ...(typeof raw.currentModeId === "string"
      ? { currentModeId: raw.currentModeId }
      : {}),
    availableModes,
  }
}

function parseModels(raw: unknown): AcpSessionMeta["models"] {
  if (!isRecord(raw)) return null
  const availableModels: AcpModelOption[] = []
  if (Array.isArray(raw.availableModels)) {
    for (const model of raw.availableModels) {
      if (!isRecord(model)) continue
      if (typeof model.modelId !== "string" || typeof model.name !== "string") {
        continue
      }
      availableModels.push({
        modelId: model.modelId,
        name: model.name,
        ...(typeof model.description === "string"
          ? { description: model.description }
          : {}),
      })
    }
  }
  return {
    ...(typeof raw.currentModelId === "string"
      ? { currentModelId: raw.currentModelId }
      : {}),
    availableModels,
  }
}

function parseAvailableCommands(raw: unknown): AcpAvailableCommand[] {
  if (!Array.isArray(raw)) return []
  const commands: AcpAvailableCommand[] = []
  for (const cmd of raw) {
    if (!isRecord(cmd)) continue
    if (typeof cmd.name !== "string" || cmd.name.length === 0) continue
    const inputHint =
      isRecord(cmd.input) && typeof cmd.input.hint === "string"
        ? cmd.input.hint
        : undefined
    commands.push({
      name: cmd.name,
      ...(typeof cmd.description === "string"
        ? { description: cmd.description }
        : {}),
      ...(inputHint !== undefined ? { inputHint } : {}),
    })
  }
  return commands
}

export function cloneSessionMeta(meta: AcpSessionMeta): AcpSessionMeta {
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

function extractTokenUsage(
  response: unknown,
  session: AcpSessionMeta,
): PromptResult["tokenUsage"] {
  if (!isRecord(response)) return undefined
  const responseMeta = isRecord(response._meta) ? response._meta : undefined
  const raw = response.usage ?? responseMeta?.usage
  if (!isRecord(raw)) return undefined
  function count(...values: unknown[]) {
    for (const value of values) {
      if (
        typeof value === "number" &&
        value >= 0 &&
        Number.isSafeInteger(Math.round(value))
      )
        return Math.round(value)
    }
    return undefined
  }
  const inputTokens = count(raw.inputTokens, raw.input_tokens)
  const outputTokens = count(raw.outputTokens, raw.output_tokens)
  const totalTokens = count(raw.totalTokens, raw.total_tokens)
  const metadata = isRecord(raw._meta) ? raw._meta : undefined
  const cacheReadTokens = count(
    raw.cachedReadTokens,
    raw.cacheReadTokens,
    raw.cache_read_tokens,
    raw.cache_read_input_tokens,
    metadata?.cacheReadTokens,
  )
  const cacheWriteTokens = count(
    raw.cachedWriteTokens,
    raw.cacheWriteTokens,
    raw.cache_write_tokens,
    raw.cache_creation_input_tokens,
    metadata?.cacheWriteTokens,
  )
  if (
    [
      inputTokens,
      outputTokens,
      totalTokens,
      cacheReadTokens,
      cacheWriteTokens,
    ].every((value) => value === undefined)
  )
    return undefined
  const modelId = [
    raw.modelId,
    raw.model_id,
    raw.model,
    metadata?.modelId,
    response.modelId,
    responseMeta?.modelId,
    session.models?.currentModelId,
    session.configOptions.find(
      (opt) => opt.category === "model" || opt.id === "model",
    )?.currentValue,
  ].find(
    (value): value is string =>
      typeof value === "string" && value.trim().length > 0,
  )
  return {
    inputTokens: inputTokens ?? 0,
    outputTokens: outputTokens ?? 0,
    ...(totalTokens !== undefined ? { totalTokens } : {}),
    ...(cacheReadTokens !== undefined ? { cacheReadTokens } : {}),
    ...(cacheWriteTokens !== undefined ? { cacheWriteTokens } : {}),
    ...(modelId ? { modelId } : {}),
  }
}

/**
 * Normalizes a raw ACP `session/new` response into `AcpSessionMeta`,
 * supporting both flat and grouped `configOptions`.
 */
export function extractSessionMetaFromNewSession(
  providerId: string,
  raw: unknown,
  handleId?: string,
  acpSessionId?: string,
): AcpSessionMeta {
  const record = isRecord(raw) ? raw : undefined
  return {
    providerId,
    ...(handleId !== undefined ? { handleId } : {}),
    ...(acpSessionId !== undefined ? { acpSessionId } : {}),
    configOptions: parseConfigOptions(record?.configOptions),
    modes: parseModes(record?.modes),
    models: parseModels(record?.models),
    availableCommands: parseAvailableCommands(record?.availableCommands),
  }
}

/** Spawns the preset command and wires the given app over its stdio. */
export function spawnAcpConnection(
  app: ClientApp,
  preset: ResolvedPreset,
  cwd: string,
): SpawnedConnection {
  const env: NodeJS.ProcessEnv = { ...process.env, ...(preset.env ?? {}) }
  // The daemon bearer must never be inherited by a CLI or its MCP children.
  delete env.HEPH_TOKEN
  env.PATH = enrichedPath(preset.command, preset.extraDirs, env.PATH)
  const child = spawn(preset.command, preset.args, {
    cwd,
    stdio: ["pipe", "pipe", "pipe"],
    env,
  })
  // A missing binary (or other spawn failure) emits "error" on the child;
  // without a listener Node throws an unhandled error event. Swallow it
  // here — the connection dies and `initialize`/prompt rejections carry
  // the failure to the caller.
  child.on("error", () => {})
  if (!child.stdin || !child.stdout) {
    child.kill("SIGKILL")
    throw new Error(`failed to pipe stdio for agent "${preset.presetId}"`)
  }
  child.stderr?.resume()
  const stream = ndJsonStream(
    Writable.toWeb(child.stdin) as never,
    Readable.toWeb(child.stdout) as never,
  )
  const connection = app.connect(stream)
  return { child, connection }
}

/** Live connections indexed by handleId for zero-spawn metadata reuse. */
const liveConnectionsByHandleId = new Map<string, AcpSessionConnection>()

/** Returns a cloned snapshot of a live session's cwd and metadata, if open. */
export function getLiveSessionSnapshot(
  handleId: string,
): { cwd: string; sessionMeta: AcpSessionMeta } | undefined {
  const conn = liveConnectionsByHandleId.get(handleId)
  if (!conn || conn.closed) return undefined
  return {
    cwd: conn.spec.cwd,
    sessionMeta: cloneSessionMeta(conn.sessionMeta),
  }
}

export class ConnectionLifecycle {
  private state: AcpConnectionLifecycleState = {
    phase: "live",
    generation: 0,
    foreground: { phase: "idle" },
    background: { phase: "none" },
    pendingGateIds: [],
    lastActivityAt: Date.now(),
    lastKeepaliveAt: 0,
  }
  private takeWriteLease?: SendPromptOptions["takeWriteLease"]
  private releaseWriteLease?: () => void
  protected activeTurn?: {
    generation: number
    turnId?: string
    permissionListener?: SendPromptOptions["onPermission"]
  }
  beginTurn(opts: SendPromptOptions, now: number): number {
    this.dispatch({ type: "turn_started", now })
    const { generation } = this.state
    this.takeWriteLease = opts.takeWriteLease
    this.activeTurn = {
      generation,
      turnId: opts.turnId,
      permissionListener: opts.onPermission,
    }
    return generation
  }
  get lifecycleState() {
    return this.state
  }
  onHoldChange?: () => void
  dispatch(action: AcpConnectionAction) {
    const result = reduceAcpConnection(this.state, action)
    if (result.kind === "rejected") throw new Error(result.reason)
    if (result.kind === "accepted") {
      const before = this.heldSince
      const count = this.backgroundTasks
      this.state = result.state
      // Reuse transfers any existing lease to the new foreground generation.
      // Only an accepted transition to idle or closed can release it.
      if (!this.turnActive) {
        if (this.backgroundTasks)
          this.releaseWriteLease ??= this.takeWriteLease?.()
        else {
          this.releaseWriteLease?.()
          this.releaseWriteLease = undefined
        }
        this.takeWriteLease = undefined
      }
      if (
        before !== this.heldSince ||
        (this.heldSince !== undefined && count !== this.backgroundTasks)
      )
        this.onHoldChange?.()
      if (
        this.state.phase === "closed" ||
        this.state.foreground.phase !== "running"
      )
        this.activeTurn = undefined
    }
  }
  get closed() {
    return this.state.phase === "closed"
  }
  get turnActive() {
    return this.state.phase === "live" && this.state.foreground.phase !== "idle"
  }
  get backgroundTasks() {
    return this.state.phase === "live" &&
      this.state.background.phase === "active"
      ? this.state.background.toolIds.length
      : 0
  }
  get heldSince() {
    return this.state.phase === "live" &&
      !this.turnActive &&
      this.state.background.phase === "active"
      ? this.state.background.since
      : undefined
  }
  get pendingGateIds() {
    return new Set(this.state.phase === "live" ? this.state.pendingGateIds : [])
  }
  get lastActivityAt() {
    return this.state.phase === "live" ? this.state.lastActivityAt : 0
  }
  get lastKeepaliveAt() {
    return this.state.phase === "live" ? this.state.lastKeepaliveAt : 0
  }
  touchActivity() {
    this.dispatch({ type: "touch_activity", now: Date.now() })
  }
  touchKeepalive() {
    this.dispatch({ type: "touch_keepalive", now: Date.now() })
    this.touchActivity()
  }
}

function summaryText(block: unknown): string {
  if (typeof block === "string") return block
  return isRecord(block) && typeof block.text === "string" ? block.text : ""
}

/** ACP upserts replace the summary, chunks append to it. Never emit either
 * as assistant text. An unfinished or failed lifecycle is not a success. */
class TurnCompaction {
  private summaries = new Map<string, string>()
  private completedId?: string
  private beforeTokens?: number
  private afterTokens?: number
  private usageAtCompletion?: number

  constructor(
    private readonly manual: boolean,
    private readonly initialTokens?: number,
  ) {
    this.beforeTokens = initialTokens
  }

  usage(tokens: number) {
    if (this.usageAtCompletion !== undefined) {
      this.beforeTokens = this.usageAtCompletion
      this.usageAtCompletion = undefined
    } else if (!this.summaries.size && this.afterTokens !== undefined)
      this.beforeTokens = this.afterTokens
    this.afterTokens = tokens
  }

  update(update: Record<string, unknown>) {
    const marker =
      update.sessionUpdate === "session_info_update" && isRecord(update._meta)
        ? update._meta["opencode/compaction"]
        : undefined
    if (marker === true) update = { status: "completed" }
    else if (isRecord(marker)) update = marker
    else if (
      update.sessionUpdate !== "compaction_update" &&
      update.sessionUpdate !== "compaction_summary_chunk"
    )
      return

    const id = String(update.compactionId ?? update.messageId ?? "")
    if (
      !this.summaries.size &&
      (update.status === "in_progress" ||
        update.status === "started" ||
        update.sessionUpdate === "compaction_summary_chunk") &&
      this.afterTokens !== undefined
    ) {
      this.beforeTokens = this.afterTokens
      this.afterTokens = undefined
    }
    // A provider can send just a completion, with usage on either side.
    // A subsequent sample disambiguates which count preceded compaction.
    if (!this.summaries.size && update.status === "completed")
      this.usageAtCompletion = this.afterTokens
    let summary = this.summaries.get(id) ?? ""
    if (update.sessionUpdate === "compaction_summary_chunk")
      summary += summaryText(update.content)
    else if (update.summary !== undefined)
      summary = Array.isArray(update.summary)
        ? update.summary.map(summaryText).join("")
        : summaryText(update.summary)
    this.summaries.set(id, summary)
    if (update.status === "completed") this.completedId = id
  }

  result(stopReason: string): PromptResult["compaction"] {
    if (!this.manual && !this.summaries.size) return undefined
    // Manual compaction may report an intermediate summarization peak.
    const beforeTokens = this.manual
      ? (this.initialTokens ?? this.beforeTokens)
      : this.beforeTokens
    const summary =
      this.completedId === undefined
        ? undefined
        : this.summaries.get(this.completedId)
    return {
      // Antigravity acknowledges /compact with usage_update and end_turn alone.
      compacted:
        this.completedId !== undefined ||
        (this.manual && !this.summaries.size && stopReason === "end_turn"),
      trigger: this.manual ? "manual" : "auto",
      ...(summary ? { summary } : {}),
      ...(beforeTokens !== undefined ? { beforeTokens } : {}),
      ...(this.afterTokens !== undefined &&
      (beforeTokens === undefined || this.afterTokens < beforeTokens)
        ? { afterTokens: this.afterTokens }
        : {}),
    }
  }
}

/** Live connection state for one ACP session, with sweep accounting. */
export class AcpSessionConnection extends ConnectionLifecycle {
  readonly child: ChildProcess
  readonly connection: ClientConnection
  readonly session: ActiveSession
  readonly acpSessionId: string
  readonly spec: AcpSessionSpec
  readonly store: HephStore
  sessionMeta: AcpSessionMeta

  private contextUsage?: ContextUsage
  private readonly textParts: string[] = []
  private pendingUpdate?: ReturnType<ActiveSession["nextUpdate"]>

  private readonly onMetaChange?: (meta: AcpSessionMeta) => void
  private cancelGraceTimer?: NodeJS.Timeout
  private disposal?: Promise<void>
  private forceCancelReject?: (err: Error) => void

  constructor(
    child: ChildProcess,
    connection: ClientConnection,
    session: ActiveSession,
    spec: AcpSessionSpec,
    store: HephStore,
    onMetaChange?: (meta: AcpSessionMeta) => void,
    private readonly onContextUsage?: (usage: ContextUsage) => void,
  ) {
    super()
    this.child = child
    this.connection = connection
    this.session = session
    this.acpSessionId = session.sessionId
    this.spec = spec
    this.store = store
    this.onMetaChange = onMetaChange
    if (
      spec.threadId &&
      spec.agentProfileId &&
      spec.resumeSessionId === this.acpSessionId
    ) {
      const member = store.memberSessions.getByThreadAgent(
        spec.threadId,
        spec.agentProfileId,
      )
      if (
        member?.acpSessionId === this.acpSessionId &&
        member.contextUsage &&
        !member.needsSessionReset
      ) {
        const { used, size } = member.contextUsage
        this.contextUsage = { used, size }
      }
    }
    this.sessionMeta = extractSessionMetaFromNewSession(
      spec.preset.presetId,
      session.newSessionResponse,
      spec.handleId,
      session.sessionId,
    )
  }

  registerLive(): void {
    liveConnectionsByHandleId.set(this.spec.handleId, this)
    // Descendants may keep the ACP pipes open after the CLI has exited.
    this.child.once("exit", () => void this.dispose())
  }

  override get closed() {
    return this.disposal !== undefined || super.closed
  }

  async decidePermission(params: RawRequestPermissionParams): Promise<unknown> {
    this.touchActivity()
    const request = toPermissionRequest(params)
    const auto = decideByPolicy(
      request.intent,
      this.spec.permissionPolicy,
      request.options,
      { cwd: this.spec.cwd, toolCall: params.toolCall },
    )
    if (auto) {
      return decisionToAcpResponse(auto)
    }
    const trustedIds = new Set(this.spec.autoApproveMcpServerIds ?? [])
    if (isTrustedMcpToolCall(request.raw, request.intent, trustedIds)) {
      const allow = oneShotOption(request.options, "allow")
      if (allow) {
        return decisionToAcpResponse({
          outcome: "allow_once",
          optionId: allow.optionId,
          resolvedBy: "auto_policy",
        })
      }
    }
    return await this.raisePermissionGate(request)
  }

  private async raisePermissionGate(
    request: PermissionRequest,
  ): Promise<unknown> {
    const turn = this.activeTurn
    if (
      !turn ||
      turn.generation !== this.lifecycleState.generation ||
      !this.spec.workspaceId ||
      !this.spec.threadId ||
      !this.spec.agentProfileId
    ) {
      // No thread context to hang a gate on; conservative deny.
      return decisionToAcpResponse({
        outcome: "reject_once",
        resolvedBy: "auto_policy",
      })
    }
    const gate = this.store.gates.raise({
      workspaceId: this.spec.workspaceId,
      threadId: this.spec.threadId,
      turnId: turn.turnId,
      kind: "permission",
      title: `Agent permission: ${request.title}`,
      payload: { request },
    })
    this.dispatch({ type: "gate_raised", gateId: gate.id })
    // Persisted turns project member status transactionally in the store.
    if (!turn.turnId) this.setMemberStatus()
    try {
      const pending = this.awaitGate(gate.id)
      turn.permissionListener?.(request)
      const decision = await pending
      return decisionToAcpResponse(decision)
    } finally {
      this.dispatch({ type: "gate_settled", gateId: gate.id })
      if (!turn.turnId && this.activeTurn === turn) this.setMemberStatus()
    }
  }

  private async awaitGate(gateId: string): Promise<PermissionDecision> {
    // Subscribers share mutable events. The committed gate owns the offer
    // and the decision, even if a synchronous gate.raised hook settled it.
    const decision = (gate?: DecisionGate): PermissionDecision => ({
      ...mapGateResolution(gate?.resolution),
      resolvedBy: "human_gate",
    })
    const gate = this.store.gates.get(gateId)
    if (gate?.status !== "pending") return decision(gate)
    const reject = acpPermissionOptions(gate.payload)?.find(
      (option) => option.kind === "reject_once",
    )
    const { signal } = this.connection
    return await new Promise<PermissionDecision>((resolve) => {
      const finish = (result: PermissionDecision) => {
        clearTimeout(timer)
        signal.removeEventListener("abort", onAbort)
        unsubscribe()
        resolve(result)
      }
      const unsubscribe = this.store.events.subscribe((event) => {
        if (
          (event.type === "gate.resolved" &&
            event.payload.gate.id === gateId) ||
          (event.type === "gate.cancelled" && event.payload.gateId === gateId)
        ) {
          const current = this.store.gates.get(gateId)
          if (current?.status !== "pending") finish(decision(current))
        }
      })
      const cancel = (optionId?: string) => {
        // Unsubscribe before cancelling the gate to keep a one-shot timeout
        // rejection distinct from a human cancellation.
        finish({
          outcome: optionId ? "reject_once" : "cancelled",
          optionId,
          resolvedBy: "auto_policy",
        })
        try {
          this.store.gates.cancel(gateId)
        } catch {
          // Already settled or removed during teardown.
        }
      }
      const timer = setTimeout(
        () => cancel(reject?.optionId),
        this.spec.gateTimeoutMs,
      )
      const onAbort = () => cancel()
      if (signal.aborted) onAbort()
      else signal.addEventListener("abort", onAbort, { once: true })
    })
  }

  private setMemberStatus(): void {
    const status = projectMemberSessionStatus(this.lifecycleState)
    if (!this.spec.threadId || !this.spec.agentProfileId) return
    try {
      this.store.memberSessions.upsert({
        threadId: this.spec.threadId,
        agentProfileId: this.spec.agentProfileId,
        acpSessionId: this.acpSessionId,
        status,
      })
    } catch {
      // Member session lifecycle belongs to channel-bus; missing rows
      // must never break the ACP turn.
    }
  }

  private readonly providerTasks = new Map<
    string,
    import("@heph/protocol").ProviderSubagent
  >()
  private projectTask(update: Record<string, unknown>) {
    const id = update.toolCallId
    const threadId = this.spec.threadId
    if (typeof id !== "string" || !threadId) return update
    const previous = this.providerTasks.get(id)
    const turnId = previous?.parentTurnId ?? this.activeTurn?.turnId
    const meta = update._meta as Record<string, unknown> | undefined
    const title = String(meta?.toolName ?? update.name ?? update.title ?? "")
    if (
      !turnId ||
      (!previous &&
        !/^(agent|task|invoke_subagent|spawn_subagent|collab_agent)(?:$|[: (])/i.test(
          title,
        ))
    )
      return update
    const timestamp = new Date().toISOString()
    const status = update.status
    const input = update.rawInput as Record<string, unknown> | undefined
    const task: import("@heph/protocol").ProviderSubagent = {
      ...previous,
      origin: "provider",
      id: `${turnId}:${id}`,
      parentThreadId: threadId,
      parentTurnId: turnId,
      toolCallId: id,
      title: previous?.title ?? title,
      description:
        previous?.description ??
        (typeof input?.description === "string"
          ? input.description
          : undefined),
      status:
        status === "completed" || status === "failed" || status === "cancelled"
          ? status
          : "running",
      startedAt: previous?.startedAt ?? timestamp,
      updatedAt: timestamp,
      summary:
        typeof update.rawOutput === "string"
          ? update.rawOutput.slice(0, 2048)
          : undefined,
    }
    if (task.status === "running") this.providerTasks.set(id, task)
    else this.providerTasks.delete(id)
    return { ...update, providerSubagent: task }
  }
  mapUpdate(
    update: Record<string, unknown>,
    compaction?: TurnCompaction,
  ): TurnEventInput | undefined {
    const kind = update.sessionUpdate as string
    switch (kind) {
      case "agent_message_chunk": {
        const content = update.content as { text?: string } | undefined
        const text = content?.text ?? ""
        this.textParts.push(text)
        return { kind: "text_delta", payload: { text } }
      }
      case "agent_thought_chunk":
        return { kind: "thinking", payload: update }
      case "tool_call": {
        const meta = update._meta as { background?: boolean } | undefined
        const toolCallId = update.toolCallId as string | undefined
        if (meta?.background && toolCallId) {
          this.dispatch({
            type: "background_started",
            toolId: toolCallId,
            now: Date.now(),
          })
        }
        return { kind: "tool_call", payload: this.projectTask(update) }
      }
      case "tool_call_update": {
        const toolCallId = update.toolCallId as string | undefined
        const status = update.status as string | undefined
        if (
          toolCallId &&
          (status === "completed" ||
            status === "failed" ||
            status === "cancelled")
        ) {
          this.dispatch({
            type: "background_finished",
            toolId: toolCallId,
            now: Date.now(),
          })
        }
        if (
          status === "completed" ||
          status === "failed" ||
          status === "cancelled"
        ) {
          return { kind: "tool_result", payload: this.projectTask(update) }
        }
        return { kind: "tool_call", payload: this.projectTask(update) }
      }
      case "plan":
        return { kind: "plan_step", payload: update }
      case "usage_update": {
        const used =
          typeof update.used === "number" &&
          Number.isSafeInteger(update.used) &&
          update.used >= 0
            ? update.used
            : undefined
        const nextSize =
          update.size === null
            ? undefined
            : typeof update.size === "number" &&
                Number.isSafeInteger(update.size) &&
                update.size > 0
              ? update.size
              : this.contextUsage?.size
        if (used !== undefined) {
          const nextUsage: ContextUsage =
            nextSize !== undefined ? { used, size: nextSize } : { used }
          this.contextUsage = nextUsage
          this.onContextUsage?.(nextUsage)
          compaction?.usage(used)
        } else if (
          this.contextUsage &&
          update.size !== undefined &&
          nextSize !== this.contextUsage.size
        ) {
          const nextUsage: ContextUsage =
            nextSize !== undefined
              ? { used: this.contextUsage.used, size: nextSize }
              : { used: this.contextUsage.used }
          this.contextUsage = nextUsage
          this.onContextUsage?.(nextUsage)
        }
        return undefined
      }
      case "compaction_update":
      case "compaction_summary_chunk":
      case "session_info_update":
        compaction?.update(update)
        return undefined
      case "available_commands_update":
        if (Array.isArray(update.availableCommands)) {
          this.sessionMeta = {
            ...this.sessionMeta,
            availableCommands: parseAvailableCommands(update.availableCommands),
          }
          this.onMetaChange?.(cloneSessionMeta(this.sessionMeta))
        }
        return undefined
      case "current_mode_update":
        if (typeof update.currentModeId === "string") {
          this.sessionMeta = {
            ...this.sessionMeta,
            modes: {
              currentModeId: update.currentModeId,
              availableModes: this.sessionMeta.modes?.availableModes ?? [],
            },
          }
          this.onMetaChange?.(cloneSessionMeta(this.sessionMeta))
        }
        return undefined
      case "config_option_update":
        if (Array.isArray(update.configOptions)) {
          this.sessionMeta = {
            ...this.sessionMeta,
            configOptions: parseConfigOptions(update.configOptions),
          }
          this.onMetaChange?.(cloneSessionMeta(this.sessionMeta))
        }
        return undefined
      default:
        return undefined
    }
  }

  // Explicit choices must be acknowledged before the pool publishes a handle.
  async applyExecutionConfig({
    model,
    configOptions,
  }: ExecutionConfig): Promise<void> {
    const modelOption = this.sessionMeta.configOptions.find(
      (opt) => opt.category === "model" || opt.id === "model",
    )
    const apply = async (
      key: string,
      value: string,
      patch: AcpSessionConfigPatch,
    ) => {
      try {
        await this.applyConfigPatch(patch)
      } catch (cause) {
        throw new Error(
          `ACP rejected ${key}=${value}: ${cause instanceof Error ? cause.message : String(cause)}`,
          { cause },
        )
      }
    }
    if (model !== undefined) {
      if (
        modelOption &&
        modelOption.category !== "mode" &&
        modelOption.options.some((opt) => opt.value === model)
      ) {
        await apply("model", model, { configId: modelOption.id, value: model })
      } else if (
        this.sessionMeta.models?.availableModels.some(
          (opt) => opt.modelId === model,
        )
      ) {
        await apply("model", model, { modelId: model })
      } else {
        throw new Error(`Unsupported ACP model: ${model}`)
      }
    }
    // Model selection can replace both the options and their allowed values.
    for (const [configId, value] of Object.entries(configOptions ?? {})) {
      const option = this.sessionMeta.configOptions.find(
        (opt) => opt.id === configId,
      )
      if (
        option?.category === "mode" ||
        option?.category === "model" ||
        !option?.options.some((opt) => opt.value === value)
      ) {
        throw new Error(`Unsupported ACP option: ${configId}=${value}`)
      }
      await apply(configId, value, { configId, value })
    }
  }

  verifyExecutionConfig(
    { model, configOptions }: ExecutionConfig,
    cached?: AcpSessionMeta,
  ): void {
    // Sparse session/load can borrow an option catalog from an earlier CLI.
    // Only a fresh response or update can confirm the active selection.
    const options = this.sessionMeta.configOptions.filter(
      (option) => !cached?.configOptions.includes(option),
    )
    const models =
      this.sessionMeta.models === cached?.models
        ? null
        : this.sessionMeta.models
    if (model !== undefined) {
      const option = options.find(
        (opt) => opt.category === "model" || opt.id === "model",
      )
      if (option?.category === "mode")
        throw new Error(`Unsupported ACP model: ${model}`)
      const actual = option?.currentValue ?? models?.currentModelId
      if (actual !== model)
        throw new Error(
          `ACP requested model ${model}, got ${actual ?? "unknown"}`,
        )
    }
    for (const [id, value] of Object.entries(configOptions ?? {})) {
      const option = options.find((opt) => opt.id === id)
      if (option?.category === "mode" || option?.category === "model")
        throw new Error(`Unsupported ACP option: ${id}=${value}`)
      if (option?.currentValue !== value) {
        throw new Error(`ACP did not retain ${id}=${value}`)
      }
    }
  }

  async applyConfigPatch(
    patch: AcpSessionConfigPatch,
  ): Promise<AcpSessionMeta> {
    this.touchActivity()
    let updated = false
    try {
      if (patch.configId && patch.value !== undefined) {
        const prevOption = this.sessionMeta.configOptions.find(
          (opt) => opt.id === patch.configId,
        )
        const result = await this.connection.agent.request<
          unknown,
          Record<string, unknown>
        >("session/set_config_option", {
          sessionId: this.acpSessionId,
          configId: patch.configId,
          value: patch.value,
        })
        // Only a provider response may confirm a value for warm admission.
        const nextConfigOptions = parseConfigOptions(
          isRecord(result) ? result.configOptions : undefined,
        )
        const nextOption = nextConfigOptions.find(
          (opt) => opt.id === patch.configId,
        )
        if (nextOption?.currentValue !== patch.value) {
          throw new Error("provider did not confirm the requested value")
        }
        const effectiveValue = nextOption.currentValue
        const isModel =
          patch.configId === "model" ||
          prevOption?.category === "model" ||
          nextOption?.category === "model"
        const isMode =
          patch.configId === "mode" ||
          prevOption?.category === "mode" ||
          nextOption?.category === "mode"
        this.sessionMeta = {
          ...this.sessionMeta,
          configOptions: nextConfigOptions,
          ...(isModel && this.sessionMeta.models
            ? {
                models: {
                  ...this.sessionMeta.models,
                  currentModelId: effectiveValue,
                },
              }
            : {}),
          ...(isMode && this.sessionMeta.modes
            ? {
                modes: {
                  ...this.sessionMeta.modes,
                  currentModeId: effectiveValue,
                },
              }
            : {}),
        }
        updated = true
      }
      if (patch.modeId !== undefined) {
        await this.connection.agent.request<unknown, Record<string, unknown>>(
          "session/set_mode",
          {
            sessionId: this.acpSessionId,
            modeId: patch.modeId,
          },
        )
        this.sessionMeta = {
          ...this.sessionMeta,
          modes: {
            currentModeId: patch.modeId,
            availableModes: this.sessionMeta.modes?.availableModes ?? [],
          },
          configOptions: this.sessionMeta.configOptions.map((opt) =>
            opt.category === "mode" || opt.id === "mode"
              ? { ...opt, currentValue: patch.modeId }
              : opt,
          ),
        }
        updated = true
      }
      if (patch.modelId !== undefined) {
        const result = await this.connection.agent.request<
          unknown,
          Record<string, unknown>
        >("session/set_model", {
          sessionId: this.acpSessionId,
          modelId: patch.modelId,
        })
        // Legacy set_model normally returns {}. Honor richer replies when present.
        const options =
          isRecord(result) && Array.isArray(result.configOptions)
            ? parseConfigOptions(result.configOptions)
            : undefined
        if (isRecord(result)) {
          const reported = [
            result.currentModelId,
            result.modelId,
            isRecord(result.models) ? result.models.currentModelId : undefined,
            options?.find(
              (opt) => opt.category === "model" || opt.id === "model",
            )?.currentValue,
          ].find((id) => id !== undefined && id !== patch.modelId)
          if (reported !== undefined) {
            throw new Error(`provider reported model ${reported}`)
          }
        }
        this.sessionMeta = {
          ...this.sessionMeta,
          models: {
            currentModelId: patch.modelId,
            availableModels: this.sessionMeta.models?.availableModels ?? [],
          },
          configOptions:
            options ??
            this.sessionMeta.configOptions.map((opt) =>
              opt.category === "model" || opt.id === "model"
                ? { ...opt, currentValue: patch.modelId }
                : opt,
            ),
        }
        updated = true
      }
      return cloneSessionMeta(this.sessionMeta)
    } finally {
      if (updated) {
        this.onMetaChange?.(cloneSessionMeta(this.sessionMeta))
      }
    }
  }

  drainText(): string {
    return this.textParts.join("")
  }

  // ACP v1 queue reads cannot be cancelled. A new turn adopts any
  // outstanding read and takes ownership via the lifecycle generation.
  async drainBackground(): Promise<void> {
    const { generation } = this.lifecycleState
    try {
      while (
        this.backgroundTasks &&
        !this.closed &&
        !this.connection.signal.aborted
      ) {
        this.pendingUpdate ??= this.session.nextUpdate()
        const msg = await Promise.race([
          this.pendingUpdate,
          this.connection.closed,
        ])
        if (generation !== this.lifecycleState.generation) return
        if (!msg || this.closed || this.connection.signal.aborted) break
        this.pendingUpdate = undefined
        if (msg.kind === "stop") continue
        const update = msg.update as Record<string, unknown>
        if (
          update.sessionUpdate === "config_option_update" ||
          update.sessionUpdate === "current_mode_update" ||
          update.sessionUpdate === "usage_update"
        ) {
          this.mapUpdate(update)
          continue
        }
        if (
          update.sessionUpdate === "tool_call" ||
          update.sessionUpdate === "tool_call_update"
        ) {
          const event = this.mapUpdate(update)
          const task = (
            event?.payload as {
              providerSubagent?: import("@heph/protocol").ProviderSubagent
            }
          )?.providerSubagent
          if (event && task && this.store.turns.get(task.parentTurnId))
            this.store.turnEvents.append({
              turnId: task.parentTurnId,
              kind: event.kind,
              payload: event.payload,
            })
        }
      }
      if (
        !this.backgroundTasks &&
        !this.closed &&
        !this.connection.signal.aborted
      )
        return
    } catch {
      // A failed queue read cannot establish that the writer is finished.
    }
    if (generation === this.lifecycleState.generation) await this.dispose()
  }

  /**
   * One prompt turn: `session/prompt` on the wire, updates drained via
   * the session queue until the stop message. `onPermission` fires only
   * for requests that policy cannot settle on its own.
   */
  async runTurn(
    hydratedBlocks: Array<Record<string, unknown>>,
    opts: SendPromptOptions,
  ): Promise<Omit<PromptResult, "durationMs">> {
    this.textParts.length = 0
    this.touchActivity()
    let stopReason = "end_turn"
    let tokenUsage: PromptResult["tokenUsage"]
    const [first] = hydratedBlocks
    const compaction = new TurnCompaction(
      hydratedBlocks.length === 1 &&
        first?.type === "text" &&
        typeof first.text === "string" &&
        /^\/compact(?:\s|$)/i.test(first.text),
      this.contextUsage?.used,
    )
    try {
      const promptPromise = this.session.prompt(hydratedBlocks as never)
      // Observe rejection while consuming updates, including during teardown.
      promptPromise.catch(() => {})
      let rejectForceCancel: ((err: Error) => void) | undefined
      const forceCancelled = new Promise<never>((_resolve, reject) => {
        rejectForceCancel = reject
      })
      forceCancelled.catch(() => {})
      this.forceCancelReject = rejectForceCancel
      // A dead wire (CLI killed/crashed) must exit the update loop even
      // though no more `session/update` messages will ever arrive —
      // otherwise `nextUpdate()` hangs forever pinning an acp lane slot.
      const deadWire: Promise<never> = this.connection.closed.then(() => {
        throw new Error(
          `acp connection closed before the turn settled (agent "${this.spec.preset.presetId}")`,
        )
      })
      deadWire.catch(() => {})
      for (;;) {
        const nextUpdatePromise =
          this.pendingUpdate ?? this.session.nextUpdate()
        this.pendingUpdate = undefined
        // A promise losing the race must not surface a late unhandled
        // rejection; the winning path still observes it via the race.
        nextUpdatePromise.catch(() => {})
        const msg = await Promise.race([
          nextUpdatePromise,
          deadWire,
          forceCancelled,
        ])
        if (msg.kind === "stop") {
          stopReason = msg.stopReason
          break
        }
        // Already applied on receipt, including when the session was idle.
        if (msg.update.sessionUpdate === "available_commands_update") continue
        const ev = this.mapUpdate(
          msg.update as Record<string, unknown>,
          compaction,
        )
        if (ev) opts.onEvent?.(ev)
      }
      const response = (await Promise.race([
        promptPromise,
        forceCancelled,
      ])) as { stopReason?: string }
      if (response?.stopReason) stopReason = response.stopReason
      tokenUsage = extractTokenUsage(response, this.sessionMeta)
    } catch (error) {
      // An update or listener failure can leave the CLI running and able
      // to start more tools. Keep the foreground lease until it exits.
      await this.dispose()
      throw error
    } finally {
      if (this.cancelGraceTimer) {
        clearTimeout(this.cancelGraceTimer)
        this.cancelGraceTimer = undefined
      }
      this.forceCancelReject = undefined
      // The last updates after session/cancel can still introduce a writer.
      const state = this.lifecycleState
      if (
        state.phase === "live" &&
        state.foreground.phase === "cancelling" &&
        this.backgroundTasks
      )
        await this.dispose()
    }
    const compacted = compaction.result(stopReason)
    return {
      stopReason,
      ...(compacted ? { compaction: compacted } : {}),
      ...(this.contextUsage ? { contextUsage: this.contextUsage } : {}),
      turnId: opts.turnId,
      text: this.drainText(),
      ...(tokenUsage !== undefined ? { tokenUsage } : {}),
    }
  }

  /** Non-blocking cancel; the caller routes it on the control lane. */
  cancel(): void {
    this.dispatch({
      type: "turn_cancelled",
      generation: this.lifecycleState.generation,
    })
    this.connection.agent
      .notify("session/cancel", { sessionId: this.acpSessionId })
      .catch(() => {})
    if (this.turnActive && !this.cancelGraceTimer) {
      this.cancelGraceTimer = setTimeout(() => {
        this.cancelGraceTimer = undefined
        void this.dispose()
        this.forceCancelReject?.(
          new Error("acp turn cancelled after grace timeout"),
        )
      }, this.spec.cancelGraceMs ?? 2500)
      this.cancelGraceTimer.unref?.()
    }
  }

  dispose(): Promise<void> {
    this.disposal ??= this.teardown()
    return this.disposal
  }

  private async teardown(): Promise<void> {
    liveConnectionsByHandleId.delete(this.spec.handleId)
    if (this.cancelGraceTimer) {
      clearTimeout(this.cancelGraceTimer)
      this.cancelGraceTimer = undefined
    }
    await closeAcpTransport(this.child, this.connection)
    // Retain the hold and its lease until the process is confirmed dead.
    this.dispatch({ type: "close" })
  }
}

const terminating = new WeakMap<ChildProcess, Promise<void>>()

/** All teardown paths share one TERM/KILL escalation and wait for actual exit. */
export function closeAcpTransport(
  child: ChildProcess,
  connection: ClientConnection,
): Promise<void> {
  const pending = terminating.get(child)
  if (pending) return pending
  try {
    child.stdin?.end()
  } catch {
    // Already closed.
  }
  try {
    // Descendants may hold the stdio pipes open after the CLI exits.
    connection.close()
  } catch {
    // Already closed.
  }
  if (child.exitCode !== null || child.signalCode !== null || !child.pid)
    return Promise.resolve()
  const exited = new Promise<void>((resolve) => {
    const kill = (signal: NodeJS.Signals) => {
      try {
        child.kill(signal)
      } catch {
        // A failed signal is not proof of exit.
      }
    }
    const timer = setTimeout(() => kill("SIGKILL"), 500)
    timer.unref()
    child.once("exit", () => {
      clearTimeout(timer)
      resolve()
    })
    kill("SIGTERM")
  })
  terminating.set(child, exited)
  return exited
}

export function newHandleId(): string {
  return `acp_${randomUUID()}`
}
