import type { HostPluginEntry as SdkHostPluginEntry } from "@heph/plugin-sdk/client"
import type { ResolvedPluginTheme } from "@heph/plugin-sdk/schema"
import type {
  ArtifactRef,
  DaemonEventEnvelope,
  RpcResponse,
  StoreDomainEvent,
} from "@heph/protocol"
import {
  ArtifactRefSchema,
  DaemonEventEnvelopeSchema,
  RpcRequestSchema,
  RpcResponseSchema,
  StoreDomainEventSchema,
} from "@heph/protocol"
import type {
  ConnectionState,
  DaemonSnapshot,
  Store,
  WorkbenchEvent,
} from "./stores.js"

const HEALTH_TIMEOUT_MS = 2_000
const CONTROL_TIMEOUT_MS = 10_000

export interface GitFileChange {
  path: string
  status: string
  added: number
  deleted: number
}

export interface WorktreeGitStatus {
  headSha: string | null
  detached: boolean
  unborn: boolean
  conflicts: string[]
  snapshotFingerprint: string
  branch: string
  upstream: string | null
  ahead: number
  behind: number
  staged: GitFileChange[]
  unstaged: GitFileChange[]
  untracked: string[]
  changedFiles: number
  clean: boolean
  dirty: boolean
}

export interface WorktreeStatus extends WorktreeGitStatus {
  worktreeId: string
  path: string
  activeTurns: number
  isGit: boolean
}

export type WorktreeCommitResult =
  | { ok: true; branch: string; sha: string; summary: string }
  | { ok: false; code: "STALE_REVIEW"; message: string }

export type WorktreePushResult =
  | { ok: true; branch: string; remote: string }
  | {
      ok: false
      code: string
      branch?: string
      remote?: string
      error?: string
    }

export interface WorktreeMergeResult {
  ok: boolean
  mergedBranch: string
  targetBranch: string
  sha?: string
  conflicts?: string[]
  error?: string
}

export interface RevertCheckpointResult {
  restoredCheckpointId: string
  safetyCheckpointId: string
}

export type WorkspaceDirEntry = {
  name: string
  path: string
  kind: "dir" | "file"
}

export type WorkspaceFileContent =
  | {
      path: string
      size: number
      kind: "text"
      language: string
      content: string
      truncated: boolean
    }
  | {
      path: string
      size: number
      kind: "image"
      mimeType: string
      previewUrl: string
    }
  | {
      path: string
      size: number
      kind: "binary"
      mimeType: string
      previewUrl: string
    }

export type ExternalAppId = "finder" | "terminal" | "zed" | "vscode" | "cursor"

export interface ExternalAppInfo {
  id: ExternalAppId
  label: string
  available: boolean
}

export interface MessageSearchHit {
  messageId: string
  channelId: string
  threadId: string
  workspaceId: string
  sequence: number
  authorLabel: string
  channelTitle: string
  threadTitle: string
  snippet: string
  createdAt: string
}

export interface InstalledSkill {
  name: string
  description: string
  source: "workspace" | "user"
  path: string
}

export type PluginInstallTarget =
  { spec: string } | { repo: string; ref?: string; path?: string }

export interface PluginChangeResult {
  id: string
  requiresRestart?: boolean
}

export interface HostPluginEntry extends SdkHostPluginEntry {
  previewColors?: string[]
}

/**
 * Generates a unique RPC request id, falling back to `getRandomValues`
 * (RFC-4122 v4) or timestamp/random when `crypto.randomUUID` is unavailable
 * on non-secure HTTP origins (e.g. LAN IPs like `http://172.x.x.x:8787`).
 */
export function generateRequestId(): string {
  if (
    typeof crypto !== "undefined" &&
    typeof crypto.randomUUID === "function"
  ) {
    return crypto.randomUUID()
  }
  if (
    typeof crypto !== "undefined" &&
    typeof crypto.getRandomValues === "function"
  ) {
    const bytes = crypto.getRandomValues(new Uint8Array(16))
    bytes[6] = (bytes[6] & 0x0f) | 0x40
    bytes[8] = (bytes[8] & 0x3f) | 0x80
    const hex = Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join(
      "",
    )
    return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`
  }
  return `req-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`
}

/** Single-Daemon connection target (`switchDaemon` swaps these atomically). */
export interface DaemonEndpoint {
  url: string
  token: string
  label?: string
}

export interface BackoffOptions {
  baseMs?: number
  maxMs?: number
}

export interface KeepaliveOptions {
  /** Defaults to 30s (daemon idle sweep contract). */
  intervalMs?: number
  /** Defaults to a `daemon.health` RPC round-trip. */
  callback?: () => void | Promise<void>
}

export interface RpcClientOptions {
  endpoint: DaemonEndpoint
  /** Receives connection state + `missedEvents`; credentials stay here. */
  daemonStore?: Store<DaemonSnapshot>
  /** Authenticated envelopes that passed the seq watermark rule. */
  onEnvelope?: (envelope: WorkbenchEvent) => void
  /** Runs during `switchDaemon` before reconnecting (clear ephemeral caches). */
  onSwitch?: () => void
  /** Notified whenever `switchDaemon` adopts a new endpoint (persistence hook). */
  onEndpointSwitch?: (endpoint: DaemonEndpoint) => void
  keepalive?: KeepaliveOptions
  backoff?: BackoffOptions
}

export class DaemonAuthError extends Error {
  constructor(message: string) {
    super(message)
    this.name = "DaemonAuthError"
  }
}

export class RpcCallError extends Error {
  constructor(
    message: string,
    public readonly code: number,
    public readonly data?: unknown,
  ) {
    super(message)
    this.name = "RpcCallError"
  }
}

export class TransportError extends Error {
  constructor(
    message: string,
    public readonly status?: number,
  ) {
    super(message)
    this.name = "TransportError"
  }
}

/** A client-initiated abort (`switchDaemon`/`close`) killed the request. */
export class RequestAbortedError extends Error {
  constructor(message: string) {
    super(message)
    this.name = "RequestAbortedError"
  }
}

/**
 * Watermark rule for the per-daemon monotonic `seq`. The daemon restarts
 * `seq` at 1 and provides no replay, so clients reset the watermark to 0
 * on EVERY socket open (connect, reconnect, switch) and surface gaps as
 * "missed events" instead of attempting to resume.
 */
export type SeqGapVerdict = "apply" | "drop" | "gap"

export function seqGap(lastSeq: number | null, seq: number): SeqGapVerdict {
  if (lastSeq === null) {
    return "apply"
  }
  if (seq > lastSeq + 1) {
    return "gap"
  }
  if (seq === lastSeq + 1) {
    return "apply"
  }
  return "drop"
}

export type SocketState = "none" | "connecting" | "open" | "closing" | "closed"

export interface ConnectionInfo {
  /** URL of the endpoint this client is pointed at. */
  url: string
  generation: number
  socketState: SocketState
  /** The subprotocol the daemon echoed in the 101 handshake. */
  protocol: string | null
}

const DEFAULT_BACKOFF = { baseMs: 500, maxMs: 8000 }
const DEFAULT_KEEPALIVE_MS = 30_000

function socketStateOf(ws: WebSocket | null): SocketState {
  if (!ws) {
    return "none"
  }
  switch (ws.readyState) {
    case WebSocket.CONNECTING:
      return "connecting"
    case WebSocket.OPEN:
      return "open"
    case WebSocket.CLOSING:
      return "closing"
    default:
      return "closed"
  }
}

function backoffDelay(
  attempt: number,
  options: { baseMs: number; maxMs: number },
): number {
  const exponential = Math.min(options.baseMs * 2 ** attempt, options.maxMs)
  const jitter = exponential * 0.2 * (Math.random() * 2 - 1)
  return Math.max(1, Math.round(exponential + jitter))
}

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

/**
 * Bearer-authenticated HTTP RPC + auto-reconnecting WS event stream to
 * exactly one Daemon at a time. Auth rejections are terminal
 * (`auth_failed`); everything else reconnects with capped jittered
 * backoff. `switchDaemon` tears down the old socket and aborts in-flight
 * requests via a generation counter, so no callback of a superseded run
 * ever mutates state.
 */
export class DaemonRpcClient {
  #endpoint: DaemonEndpoint
  readonly #daemonStore: Store<DaemonSnapshot> | undefined
  readonly #onEnvelope: ((envelope: WorkbenchEvent) => void) | undefined
  readonly #onSwitch: (() => void) | undefined
  readonly #onEndpointSwitch: ((endpoint: DaemonEndpoint) => void) | undefined
  readonly #keepalive: KeepaliveOptions | undefined
  readonly #backoff: { baseMs: number; maxMs: number }
  #generation = 0
  #endpointGeneration = 0
  #endpointLifetime = new AbortController()
  #ws: WebSocket | null = null
  /** Live + draining sockets, keyed by the endpoint URL they target. */
  readonly #sockets = new Map<WebSocket, string>()
  readonly #probeLog: string[] = []
  #daemonInstanceId?: string
  #lastSeq: number | null = null
  #missedEvents = false
  #keepaliveTimer: ReturnType<typeof setInterval> | undefined
  #abort = new AbortController()
  #state: ConnectionState = "idle"
  #closed = false

  constructor(options: RpcClientOptions) {
    this.#endpoint = options.endpoint
    this.#daemonStore = options.daemonStore
    this.#onEnvelope = options.onEnvelope
    this.#onSwitch = options.onSwitch
    this.#onEndpointSwitch = options.onEndpointSwitch
    this.#keepalive = options.keepalive
    this.#backoff = {
      baseMs: options.backoff?.baseMs ?? DEFAULT_BACKOFF.baseMs,
      maxMs: options.backoff?.maxMs ?? DEFAULT_BACKOFF.maxMs,
    }
  }

  /** Opens the event stream and keeps it alive until `close()`. */
  connect(): void {
    this.#beginRun()
  }

  /**
   * Explicit restart after a terminal `auth_failed` (e.g. after the user
   * corrected the token) or to re-enter the reconnect loop from `offline`.
   */
  retry(): void {
    if (
      this.#state !== "auth_failed" &&
      this.#state !== "offline" &&
      this.#state !== "idle"
    ) {
      return
    }
    this.#beginRun()
  }

  /**
   * Atomically tear the current Daemon down (abort in-flight HTTP, close
   * the old WS, stop its reconnect timers) and connect to a new one.
   * Ephemeral store caches are cleared via `onSwitch` before connecting.
   */
  switchDaemon(endpoint: DaemonEndpoint): void {
    this.#revokeEndpoint()
    this.#endpoint = endpoint
    this.#daemonInstanceId = undefined
    this.#lastSeq = null
    this.#missedEvents = false
    this.#onEndpointSwitch?.(endpoint)
    this.#onSwitch?.()
    this.#beginRun()
  }

  /** Changes before teardown, even on a same-URL token switch. Reconnects retain it. */
  get endpointGeneration(): number {
    return this.#endpointGeneration
  }

  get endpointSignal(): AbortSignal {
    return this.#endpointLifetime.signal
  }

  #revokeEndpoint() {
    this.#endpointGeneration++
    this.#endpointLifetime.abort()
    if (!this.#closed) this.#endpointLifetime = new AbortController()
  }

  /** URL of the currently-connected endpoint (for auxiliary channels). */
  get url(): string {
    return this.#endpoint.url
  }

  /**
   * Absolute URL for a daemon-served auxiliary resource (client plugin
   * modules, plugin pages), carrying the token as a query parameter for
   * subresource loads that cannot send an Authorization header (BF-4).
   * The credential itself never leaves the client.
   */
  resourceUrl(path: string): string {
    const endpoint = new URL(this.#endpoint.url)
    const url = new URL(path, endpoint)
    if (url.protocol !== endpoint.protocol || url.origin !== endpoint.origin) {
      throw new Error("Resource URL must share the daemon origin")
    }
    if (this.#endpoint.token !== "") {
      url.searchParams.set("token", this.#endpoint.token)
    }
    return url.href
  }

  worktreeStatus(input: { worktreeId: string }): Promise<WorktreeStatus>
  worktreeStatus(input: { worktreePath: string }): Promise<WorktreeGitStatus>
  worktreeStatus(
    input: { worktreeId: string } | { worktreePath: string },
  ): Promise<WorktreeGitStatus> {
    return this.call("worktree.status", input)
  }

  worktreeGitStatus(worktreePath: string): Promise<WorktreeGitStatus> {
    return this.worktreeStatus({ worktreePath })
  }

  worktreeStage(worktreePath: string, paths?: string[]): Promise<{ ok: true }> {
    return this.call("worktree.stage", { worktreePath, paths })
  }

  worktreeUnstage(
    worktreePath: string,
    paths?: string[],
  ): Promise<{ ok: true }> {
    return this.call("worktree.unstage", { worktreePath, paths })
  }

  worktreeDiscard(
    worktreePath: string,
    files: { path: string; reviewToken: string }[],
  ): Promise<
    { ok: true } | { ok: false; code: "STALE_REVIEW"; message: string }
  > {
    return this.call("worktree.discard", { worktreePath, files })
  }

  worktreeCommit(input: {
    worktreePath: string
    message: string
    mode: "staged" | "tracked"
    expectedSnapshot: string
  }): Promise<WorktreeCommitResult> {
    return this.call("worktree.commit", input)
  }

  worktreePush(input: {
    worktreePath: string
    expectedBranch?: string
    expectedHead?: string | null
    expectedRemote?: string
    setUpstream?: boolean
  }): Promise<WorktreePushResult> {
    return this.call("worktree.push", input)
  }

  worktreeMerge(input: {
    worktreePath: string
    targetBranch: string
    expectedSourceSha: string
    expectedTargetSha: string
    squash?: boolean
  }): Promise<WorktreeMergeResult> {
    return this.call("worktree.merge", input)
  }

  worktreeRevertCheckpoint(input: {
    worktreePath: string
    checkpointId: string
  }): Promise<RevertCheckpointResult> {
    return this.call("worktree.revertCheckpoint", input)
  }

  workspaceListDir(input: {
    workspaceId: string
    threadId?: string
    path?: string
  }): Promise<WorkspaceDirEntry[]> {
    return this.call("workspace.listDir", input)
  }

  workspaceReadFile(input: {
    workspaceId: string
    threadId?: string
    path: string
  }): Promise<WorkspaceFileContent> {
    return this.call("workspace.readFile", input)
  }

  workspaceListExternalApps(): Promise<ExternalAppInfo[]> {
    return this.call("workspace.listExternalApps")
  }

  workspaceOpenIn(input: {
    workspaceId: string
    threadId?: string
    path?: string
    app: ExternalAppId
  }): Promise<{ ok: true }> {
    return this.call("workspace.openIn", input)
  }

  messageSearch(input: {
    query: string
    workspaceId?: string
    limit?: number
  }): Promise<{ hits: MessageSearchHit[] }> {
    return this.call("message.search", input)
  }

  skillsList(workspaceId?: string): Promise<InstalledSkill[]> {
    return this.call("skills.list", { workspaceId })
  }

  listThemes() {
    return this.call<{ themes: ResolvedPluginTheme[] }>("theme.list")
  }

  /** Typed RPC call; errors surface as `RpcCallError`/`TransportError`/`DaemonAuthError`. */
  async call<T = unknown>(method: string, params?: unknown): Promise<T> {
    const request = RpcRequestSchema.parse({
      id: generateRequestId(),
      method,
      params,
    })
    const response = await this.#fetchJson(
      `${this.#endpoint.url}/api/rpc`,
      {
        method: "POST",
        headers: {
          authorization: `Bearer ${this.#endpoint.token}`,
          "content-type": "application/json",
        },
        body: JSON.stringify(request),
        signal:
          method === "daemon.restart" || method === "daemon.shutdown"
            ? AbortSignal.timeout(CONTROL_TIMEOUT_MS)
            : method === "daemon.health"
              ? AbortSignal.timeout(HEALTH_TIMEOUT_MS)
              : undefined,
      },
      "rpc",
    )
    let parsed: RpcResponse
    try {
      parsed = RpcResponseSchema.parse(response)
    } catch {
      throw new TransportError("rpc response violated RpcResponseSchema")
    }
    if (parsed.error) {
      throw new RpcCallError(
        parsed.error.message,
        parsed.error.code,
        parsed.error.data,
      )
    }
    return parsed.result as T
  }

  /**
   * Uploads an attachment to `POST /api/attachments` (multipart) and
   * returns the daemon's persisted `ArtifactRef` (with its `file://` URI),
   * keeping large payloads out of RPC JSON bodies.
   */
  async uploadAttachment(
    file: File | Blob,
    meta: {
      workspaceId: string
      threadId: string
      kind: string
      label: string
      filename?: string
    },
  ): Promise<ArtifactRef> {
    const form = new FormData()
    form.set("workspaceId", meta.workspaceId)
    form.set("threadId", meta.threadId)
    form.set("kind", meta.kind)
    form.set("label", meta.label)
    form.set(
      "file",
      file,
      meta.filename ?? (file instanceof File ? file.name : "blob"),
    )
    const artifact = await this.#fetchJson(
      `${this.#endpoint.url}/api/attachments`,
      {
        method: "POST",
        headers: { authorization: `Bearer ${this.#endpoint.token}` },
        body: form,
      },
      "attachment upload",
    )
    try {
      return ArtifactRefSchema.parse(artifact)
    } catch {
      throw new TransportError("attachment response violated ArtifactRefSchema")
    }
  }

  /**
   * Uploads a custom agent avatar (`POST /api/avatars`, multipart `"file"`
   * field) and returns `{ avatarId, mimeType, size }`.
   */
  async uploadAvatar(
    file: File | Blob,
  ): Promise<{ avatarId: string; mimeType: string; size: number }> {
    const form = new FormData()
    form.set("file", file, file instanceof File ? file.name : "avatar")
    const result = await this.#fetchJson(
      `${this.#endpoint.url}/api/avatars`,
      {
        method: "POST",
        headers: { authorization: `Bearer ${this.#endpoint.token}` },
        body: form,
      },
      "avatar upload",
    )
    if (
      typeof result !== "object" ||
      result === null ||
      typeof (result as { avatarId?: unknown }).avatarId !== "string" ||
      !/^[a-f0-9]{32}$/.test((result as { avatarId: string }).avatarId) ||
      typeof (result as { mimeType?: unknown }).mimeType !== "string" ||
      typeof (result as { size?: unknown }).size !== "number"
    ) {
      throw new TransportError("avatar upload response violated contract")
    }
    return result as { avatarId: string; mimeType: string; size: number }
  }

  /**
   * URL for an uploaded avatar served by `GET /api/avatars/:id` (relies
   * on same-origin `heph_token` cookie auth minted on API requests).
   */
  avatarUrl(avatarId: string): string {
    const path = `/api/avatars/${encodeURIComponent(avatarId)}`
    if (!this.#endpoint.url) {
      return path
    }
    return new URL(path, this.#endpoint.url).href
  }

  openWebSocket(path: string, query?: Record<string, string>): WebSocket {
    const endpoint = new URL(this.#endpoint.url)
    const url = new URL(path, endpoint)
    if (url.origin !== endpoint.origin || url.protocol !== endpoint.protocol)
      throw new Error("Socket URL must share the daemon origin")
    url.protocol = endpoint.protocol === "https:" ? "wss:" : "ws:"
    for (const [name, value] of Object.entries(query ?? {}))
      url.searchParams.set(name, value)
    return new WebSocket(url.href, ["bearer", this.#endpoint.token])
  }

  readonly #eventListeners = new Set<(event: StoreDomainEvent) => void>()
  subscribeEvents(listener: (event: StoreDomainEvent) => void) {
    this.#eventListeners.add(listener)
    return () => {
      this.#eventListeners.delete(listener)
    }
  }

  /** Connection diagnostics for tests and status rendering. */
  describeConnection(): ConnectionInfo {
    return {
      url: this.#endpoint.url,
      generation: this.#generation,
      socketState: socketStateOf(this.#ws),
      protocol: this.#ws?.protocol ?? null,
    }
  }

  /**
   * Every socket this client opened that is not fully closed yet, with
   * the endpoint URL it targeted. Used to prove `switchDaemon` closed
   * the old Daemon's socket (state drains to `closed`) while the new
   * socket is `open`.
   */
  getSocketStates(): Array<{ url: string; state: SocketState }> {
    return [...this.#sockets].map(([ws, url]) => ({
      url,
      state: socketStateOf(ws),
    }))
  }

  #pruneClosedSockets(): void {
    for (const [ws] of this.#sockets) {
      if (ws.readyState === WebSocket.CLOSED) {
        this.#sockets.delete(ws)
      }
    }
  }

  /** Auth probe attempts in order; used to prove leaked reconnect loops. */
  getProbeLog(): readonly string[] {
    return [...this.#probeLog]
  }

  /** Return false when buffered events belong to a superseded daemon. */
  acceptSnapshot(instanceId: string, seq: number) {
    if (this.#daemonInstanceId && this.#daemonInstanceId !== instanceId) {
      this.#lastSeq = seq
      this.connect()
      return false
    }
    this.#daemonInstanceId = instanceId
    this.#lastSeq = Math.max(this.#lastSeq ?? 0, seq)
    if (this.#missedEvents) {
      this.#missedEvents = false
      this.#setState(this.#state)
    }
    return true
  }

  getLastSeq(): number {
    return this.#lastSeq ?? 0
  }

  /** Suspend automatic probes while the desktop shell replaces the daemon. */
  pauseForRestart() {
    this.#teardownRun()
    const generation = this.#generation
    return () => {
      if (generation === this.#generation && !this.#closed) this.connect()
    }
  }

  /** Full teardown; the client cannot be reused afterwards. */
  close(): void {
    this.#closed = true
    this.#revokeEndpoint()
    this.#teardownRun()
    this.#setState("closed")
  }

  #beginRun(): void {
    if (this.#closed) {
      throw new Error("client is closed")
    }
    this.#teardownRun()
    this.#setState("connecting")
    void this.#run(this.#generation)
  }

  /**
   * Kill everything the current generation owns. All socket handlers are
   * generation-guarded too, so late events from a superseded run are
   * dropped even before their sockets finish closing.
   */
  #teardownRun(): void {
    this.#generation += 1
    this.#abort.abort()
    this.#abort = new AbortController()
    if (this.#keepaliveTimer) {
      clearInterval(this.#keepaliveTimer)
      this.#keepaliveTimer = undefined
    }
    this.#pruneClosedSockets()
    this.#ws = null
    // Keep draining sockets observable via getSocketStates(): handlers
    // stay attached (generation guards make them inert) and the sockets
    // drain to `closed` on their own.
    for (const ws of this.#sockets.keys()) {
      ws.close()
    }
  }

  async #run(gen: number): Promise<void> {
    let attempt = 0
    while (this.#generation === gen && !this.#closed) {
      let terminalAuth = false
      try {
        await this.#probe(gen)
        if (this.#generation !== gen || this.#closed) {
          return
        }
        await this.#openSocket(gen)
        attempt = 0
      } catch (error) {
        if (error instanceof DaemonAuthError) {
          terminalAuth = true
        }
      }
      if (this.#generation !== gen || this.#closed) {
        return
      }
      if (terminalAuth) {
        this.#setState("auth_failed")
        return
      }
      this.#setState("offline")
      await delay(backoffDelay(attempt, this.#backoff))
      attempt += 1
    }
  }

  /**
   * One authenticated probe via `POST /api/rpc` (`daemon.health`) before each
   * WS handshake. Browsers hide the 401 status of a failed WS upgrade, so the
   * probe makes `auth_failed` detectable cross-runtime without triggering
   * spurious HTTP 426 console noise on `/api/events`: 401 -> terminal,
   * 200 -> authenticated, proceed to upgrade.
   */
  async #probe(gen: number): Promise<void> {
    const url = `${this.#endpoint.url}/api/rpc`
    this.#probeLog.push(this.#endpoint.url)
    let response: Response
    try {
      response = await fetch(url, {
        method: "POST",
        headers: {
          authorization: `Bearer ${this.#endpoint.token}`,
          "content-type": "application/json",
        },
        body: JSON.stringify({
          id: generateRequestId(),
          method: "daemon.health",
          params: {},
        }),
        signal: AbortSignal.any([
          this.#abort.signal,
          AbortSignal.timeout(HEALTH_TIMEOUT_MS),
        ]),
      })
    } catch (error) {
      if (this.#generation !== gen) {
        throw new RequestAbortedError("probe aborted by the client")
      }
      throw new TransportError(`daemon unreachable: ${String(error)}`)
    }
    if (response.status === 401) {
      throw new DaemonAuthError("daemon rejected the Bearer token")
    }
    if (!response.ok) {
      throw new TransportError(
        `unexpected probe status ${response.status}`,
        response.status,
      )
    }
  }

  #openSocket(gen: number): Promise<void> {
    return new Promise((resolve, reject) => {
      const wsUrl = `${this.#endpoint.url.replace(/^http/, "ws")}/api/events`
      let ws: WebSocket
      try {
        // Wire format pinned by @heph/daemon: the subprotocol entry equal
        // to the raw token is validated and echoed in the 101 handshake.
        ws = new WebSocket(wsUrl, ["bearer", this.#endpoint.token])
      } catch (error) {
        reject(
          new TransportError(`websocket construction failed: ${String(error)}`),
        )
        return
      }
      this.#ws = ws
      this.#sockets.set(ws, this.#endpoint.url)
      ws.onopen = () => {
        if (this.#generation !== gen) {
          ws.close()
          return
        }
        if (ws.protocol !== this.#endpoint.token) {
          reject(
            new DaemonAuthError(
              "daemon did not echo the token subprotocol on upgrade",
            ),
          )
          ws.close()
          return
        }
        // The daemon's seq may already be > 0 (e.g. pre-seeded history or
        // page reload) or restarted at 1: unanchor on EVERY open so the
        // first live event establishes this socket's watermark cleanly.
        this.#daemonInstanceId = undefined
        this.#lastSeq = null
        this.#missedEvents = false
        this.#setState("online")
        this.#startKeepalive()
      }
      ws.onmessage = (event) => {
        if (this.#generation !== gen) {
          return
        }
        this.#handleMessage(event.data)
      }
      ws.onclose = () => {
        if (this.#generation === gen && this.#ws === ws) {
          this.#stopKeepalive()
          this.#ws = null
          resolve()
        }
      }
      ws.onerror = () => {
        // The close event always follows; handled there.
      }
    })
  }

  #handleMessage(data: unknown): void {
    if (typeof data !== "string") {
      return
    }
    let parsed: unknown
    try {
      parsed = JSON.parse(data)
    } catch {
      return
    }
    // Theme invalidations are outside the sequenced domain event stream.
    if (
      parsed &&
      typeof parsed === "object" &&
      "type" in parsed &&
      parsed.type === "plugins.themesChanged" &&
      !("seq" in parsed)
    ) {
      this.#onEnvelope?.({ type: "plugins.themesChanged" })
      return
    }
    let envelope: DaemonEventEnvelope
    try {
      envelope = DaemonEventEnvelopeSchema.parse(parsed)
    } catch {
      return
    }
    const verdict = seqGap(this.#lastSeq, envelope.seq)
    if (verdict === "drop") {
      return
    }
    if (verdict === "gap") {
      this.#missedEvents = true
      this.#setState(this.#state)
    }
    this.#lastSeq = envelope.seq
    this.#onEnvelope?.(envelope)
    if (!this.#eventListeners.size) return
    const event = StoreDomainEventSchema.safeParse(envelope)
    if (event.success)
      for (const listener of this.#eventListeners) {
        try {
          listener(event.data)
        } catch (error) {
          console.error("Plugin event listener failed", error)
        }
      }
  }

  #startKeepalive(): void {
    this.#stopKeepalive()
    const intervalMs = this.#keepalive?.intervalMs ?? DEFAULT_KEEPALIVE_MS
    const callback =
      this.#keepalive?.callback ??
      (() => {
        const socket = this.#ws
        void this.call<{ daemonInstanceId: string }>("daemon.health")
          .then(({ daemonInstanceId }) => {
            if (
              socket === this.#ws &&
              this.#daemonInstanceId &&
              daemonInstanceId &&
              daemonInstanceId !== this.#daemonInstanceId
            )
              this.connect()
          })
          .catch(() => {})
      })
    this.#keepaliveTimer = setInterval(() => {
      if (typeof document !== "undefined" && document.hidden) {
        return
      }
      void callback()
    }, intervalMs)
  }

  #stopKeepalive(): void {
    if (this.#keepaliveTimer) {
      clearInterval(this.#keepaliveTimer)
      this.#keepaliveTimer = undefined
    }
  }

  async #fetchJson(
    url: string,
    init: RequestInit,
    what: string,
  ): Promise<unknown> {
    // A body already buffered by fetch can finish decoding after abort().
    const endpoint = this.endpointSignal
    function checkEndpoint() {
      if (endpoint.aborted)
        throw new RequestAbortedError(`${what} aborted by the client`)
    }
    checkEndpoint()
    let response: Response
    try {
      const signal = init.signal
        ? AbortSignal.any([this.#abort.signal, init.signal])
        : this.#abort.signal
      response = await fetch(url, { ...init, signal })
    } catch (error) {
      if (
        endpoint.aborted ||
        (error instanceof Error && error.name === "AbortError")
      ) {
        throw new RequestAbortedError(`${what} aborted by the client`)
      }
      throw new TransportError(`${what} transport failed: ${String(error)}`)
    }
    checkEndpoint()
    if (response.status === 401) {
      throw new DaemonAuthError("daemon rejected the Bearer token")
    }
    if (!response.ok) {
      throw new TransportError(
        `${what} failed with http ${response.status}`,
        response.status,
      )
    }
    let body: unknown
    try {
      body = await response.json()
    } catch {
      checkEndpoint()
      throw new TransportError(`${what} response was not JSON`)
    }
    checkEndpoint()
    return body
  }

  #setState(state: ConnectionState): void {
    this.#state = state
    this.#daemonStore?.set(() => ({
      endpoint: { url: this.#endpoint.url, label: this.#endpoint.label },
      state,
      missedEvents: this.#missedEvents,
    }))
  }
}

/** A plugin may keep a callback longer than its endpoint or its Cordis fiber. */
export function createScopedRpcClient(
  client: Pick<
    DaemonRpcClient,
    "call" | "endpointGeneration" | "endpointSignal"
  >,
  isCurrent: () => boolean,
) {
  const generation = client.endpointGeneration
  const lifetime = new AbortController()
  const signal = client.endpointSignal
    ? AbortSignal.any([client.endpointSignal, lifetime.signal])
    : lifetime.signal
  const active = () =>
    !signal.aborted && generation === client.endpointGeneration && isCurrent()
  function check() {
    if (!active()) throw new RequestAbortedError("Plugin connection expired")
  }
  const rpc = Object.freeze({
    signal,
    async call<T = unknown>(...args: Parameters<DaemonRpcClient["call"]>) {
      check()
      const result = await client.call<T>(...args)
      check()
      return result
    },
  })
  return { rpc, active, check, revoke: () => lifetime.abort() }
}

export { DaemonRpcClient as RpcClient }
