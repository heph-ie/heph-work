import { createHmac, randomBytes, randomUUID } from "node:crypto"
import {
  constants,
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from "node:fs"
import { mkdir, open, rm } from "node:fs/promises"
import {
  createServer,
  type Server as HttpServer,
  type IncomingMessage,
  type ServerResponse,
} from "node:http"
import path from "node:path"
import { Readable } from "node:stream"
import { pipeline } from "node:stream/promises"
import { fileURLToPath, pathToFileURL } from "node:url"
import { isDeepStrictEqual, MIMEType } from "node:util"
import type {
  CreateHostContextOptions,
  HostContext,
  HostPluginInfo,
  HttpRouteResponse,
  Logger,
  PatchHelpers,
  PluginEntry,
} from "@heph/kernel"
import {
  createHostContext,
  defaultLogger,
  defaultProfilesDir,
  initialPluginHealth,
  loadPatchTree,
  PluginManager,
  readNativeManifest,
} from "@heph/kernel"
import { readVerifiedRegularFile, writeFileAtomic } from "@heph/node-kit/fs"
import type { ResolvedPluginTheme } from "@heph/plugin-sdk/schema"
import {
  AgentCreateSchema,
  AgentPatchSchema,
  AgentSetPinnedInputSchema,
  AutomationCreateSchema,
  AutomationPatchSchema,
  AutomationRunCreateSchema,
  AutomationRunPatchSchema,
  type BotHomeResult,
  BotNewChatInputSchema,
  BotOpenHomeInputSchema,
  BotSuggestionActionInputSchema,
  type BotSuggestionStartResult,
  BotSuggestionsListInputSchema,
  EngineProbeSchema,
  isProjectAllowedForBot,
  MemoryListInputSchema,
  MemorySaveInputSchema,
  PermissionPolicySchema,
  ThreadOriginSchema,
  type TurnEventsInput,
  TurnEventsInputSchema,
  UsageAggregateInputSchema,
  WorkTodoAssigneeKindSchema,
  WorkTodoCreateSchema,
  WorkTodoNoteCreateSchema,
  WorkTodoPatchSchema,
  WorkTodoStatusSchema,
} from "@heph/protocol"
import {
  compactHistoricalTurns,
  type EffectHandler,
  EffectWorkerPool,
  type HephStore,
  openStore,
  pruneDomainEvents,
  pruneOutboxEffects,
} from "@heph/store"
import type { Component } from "cordis"
import mime from "mime-types"
import parseRange from "range-parser"
import { WebSocketServer } from "ws"
import { z } from "zod"
import {
  authCookieValue,
  constantTimeEquals,
  cookieToken,
  isAuthorized,
  rejectUnauthorizedUpgrade,
  verifyUpgradeAuth,
} from "./auth.js"
import {
  AVATAR_MAX_BYTES,
  AVATAR_SECURITY_HEADERS,
  AvatarError,
  loadAvatar,
  normalizeMimeType,
  saveAvatar,
} from "./avatars.js"
import { BotCheckIns } from "./bot-check-ins.js"
import { createBotFiles } from "./bot-files.js"
import {
  acquireDaemonLock,
  DAEMON_APP_VERSION,
  DAEMON_PROTOCOL_VERSION,
  type DaemonOwner,
} from "./daemon-lock.js"
import { PluginDiscovery } from "./discover.js"
import { listDirectories } from "./fs-browse.js"
import { LogRing } from "./log-ring.js"
import {
  CORE_PLUGIN_IDS,
  packageDirs,
  resolvePluginTree,
} from "./plugin-resolver.js"
import { RpcBadRequestError, RpcRouter } from "./rpc-router.js"
import { runtimeFingerprint } from "./runtime-fingerprint.js"
import {
  DaemonSettingsPatchSchema,
  loadDaemonSettings,
  patchDaemonSettings,
  redactDaemonSettings,
  redactMcpServer,
  StoredMcpServerSchema,
  saveDaemonSettings,
} from "./settings-store.js"
import { loadPluginMetadataAndThemes } from "./theme-loader.js"
import { historyPage, historyParams } from "./thread-history.js"
import { resolveWorkspaceRoot } from "./workspace-files.js"
import { toEnvelope, WsHub } from "./ws-hub.js"

export { CORE_PLUGIN_IDS } from "./plugin-resolver.js"

const buildFingerprint = runtimeFingerprint(
  path.join(import.meta.dirname, `cli${path.extname(import.meta.filename)}`),
)

const corePluginMetadata = new Map([
  [
    "@core/worktree",
    {
      name: "Git Worktree",
      nameZh: "Git Worktree",
      description:
        "Manages isolated Git worktrees, write locks, and checkpoints.",
      descriptionZh: "管理独立 Git Worktree 写隔离、路径写锁与检查点。",
    },
  ],
  [
    "@core/acp-runtime",
    {
      name: "ACP Runtime",
      nameZh: "ACP 运行时",
      description: "Runs and pools ACP agent connections and CLI presets.",
      descriptionZh: "托管 ACP Agent 连接池、外部 CLI 预设与权限策略。",
    },
  ],
  [
    "@core/channel-bus",
    {
      name: "Channel Bus",
      nameZh: "协作总线",
      description:
        "Routes DM and channel threads, @handoffs, and decision gates.",
      descriptionZh: "路由单聊与频道消息、@接力协作与人工决策门。",
    },
  ],
])

function registerPersistenceRpc(
  ctx: HostContext,
  store: HephStore,
  openBotHome: (agentId: string) => BotHomeResult,
  botCheckIns: BotCheckIns,
) {
  function register<T>(
    method: string,
    inputSchema: z.ZodType<T>,
    handle: (input: T) => unknown,
  ) {
    // RpcRegistryService dispatches the parsed output of inputSchema.
    ctx.rpc.register({
      method,
      inputSchema,
      handler: (input) => handle(input as T),
    })
  }

  const id = z.string().trim().min(1)
  const byId = z.strictObject({ id })
  const byThread = z.strictObject({ threadId: id })
  const byWorkspace = z.strictObject({ workspaceId: id.optional() })

  register("memory.list", MemoryListInputSchema, (input) =>
    store.memories.list(input),
  )
  register("memory.save", MemorySaveInputSchema, (input) =>
    store.memories.save({ ...input, createdBy: "human" }),
  )
  register("memory.forget", byId, ({ id }) => store.memories.forget(id))
  register("memory.restore", byId, ({ id }) => store.memories.restore(id))
  register("memory.delete", byId, ({ id }) => store.memories.delete(id))

  register(
    "bot.suggestions.list",
    BotSuggestionsListInputSchema.default({}),
    (input) => {
      store.botSuggestions.expire()
      return store.botSuggestions.list(input)
    },
  )
  register(
    "bot.suggestions.dismiss",
    BotSuggestionActionInputSchema,
    ({ suggestionId }) =>
      store.botSuggestions.resolve(suggestionId, "dismissed"),
  )
  register(
    "bot.suggestions.start",
    BotSuggestionActionInputSchema,
    async ({ suggestionId }): Promise<BotSuggestionStartResult> => {
      const item = store.botSuggestions.get(suggestionId)
      if (item?.status !== "open") throw new Error("Suggestion is not open")
      const { agentProfileId, targetWorkspaceId } = item
      if (
        targetWorkspaceId &&
        !isProjectAllowedForBot(
          store.agents.get(agentProfileId),
          targetWorkspaceId,
        )
      ) {
        throw new Error("Bot does not have access to project")
      }
      const { channel, thread } = openBotHome(agentProfileId)
      // Channel admission resolves the suggestion in the same transaction
      // as delivery enqueue, so a failed admission leaves it open.
      await ctx.rpc.dispatch("channels.postHumanMessage", {
        threadId: thread.id,
        expectedAgentId: agentProfileId,
        body: item.ask,
        requestId: `bot-suggestion:${suggestionId}`,
        suggestionId,
        targetWorkspaceId,
      })
      const suggestion = store.botSuggestions.get(suggestionId)
      if (suggestion?.status !== "started") {
        throw new Error("Suggestion was not started")
      }
      return { suggestion, channelId: channel.id, threadId: thread.id }
    },
  )
  register("bot.checkIn.status", BotOpenHomeInputSchema, ({ agentId }) => {
    const agent = store.agents.get(agentId)
    if (agent?.kind !== "role" || agent.archivedAt) {
      throw new Error("Check-in requires an active Bot")
    }
    return (
      store.botCheckIns.get(agentId) ?? {
        agentProfileId: agentId,
        lastStatus: "idle",
        updatedAt: agent.createdAt,
      }
    )
  })
  register("bot.checkIn.runNow", BotOpenHomeInputSchema, ({ agentId }) =>
    botCheckIns.runNow(agentId),
  )

  register("usage.aggregate", UsageAggregateInputSchema.default({}), (input) =>
    store.usage.aggregate(input),
  )
  register(
    "automations.store.list",
    byWorkspace.default({}),
    ({ workspaceId }) => store.automations.list(workspaceId),
  )
  register(
    "automations.store.get",
    byId,
    ({ id }) => store.automations.get(id) ?? null,
  )
  register("automations.store.create", AutomationCreateSchema, (input) =>
    store.automations.create(input),
  )
  register(
    "automations.store.update",
    byId.extend({ patch: AutomationPatchSchema }),
    ({ id, patch }) => store.automations.update(id, patch),
  )
  register("automations.store.delete", byId, ({ id }) =>
    store.automations.delete(id),
  )
  register(
    "automations.store.listRuns",
    z.union([
      z.strictObject({
        automationId: id,
        limit: z.int().positive().optional(),
      }),
      z.strictObject({ active: z.literal(true) }),
    ]),
    (input) =>
      "active" in input
        ? store.automationRuns.listActive()
        : store.automationRuns.listByAutomation(
            input.automationId,
            input.limit,
          ),
  )
  register(
    "automations.store.claimScheduledRun",
    z.strictObject({
      automationId: id,
      scheduledFor: z.iso.datetime({ offset: true }),
      nextRunAt: z.iso.datetime({ offset: true }),
    }),
    ({ automationId, scheduledFor, nextRunAt }) =>
      store.automationRuns.claimScheduledRun(
        automationId,
        scheduledFor,
        nextRunAt,
      ),
  )
  register("automations.store.createRun", AutomationRunCreateSchema, (input) =>
    store.automationRuns.create(input),
  )
  register(
    "automations.store.updateRun",
    byId.extend({ patch: AutomationRunPatchSchema }),
    ({ id, patch }) => store.automationRuns.update(id, patch),
  )
  register(
    "automations.store.findRunningByThread",
    byThread,
    ({ threadId }) =>
      store.automationRuns.findRunningByThread(threadId) ?? null,
  )

  register(
    "todos.store.list",
    byWorkspace
      .extend({
        status: WorkTodoStatusSchema.optional(),
        assigneeKind: WorkTodoAssigneeKindSchema.optional(),
      })
      .default({}),
    (input) => store.todos.list(input),
  )
  register("todos.store.get", byId, ({ id }) => store.todos.get(id) ?? null)
  register(
    "todos.store.create",
    WorkTodoCreateSchema.extend({
      assigneeKind: WorkTodoAssigneeKindSchema.optional(),
    }),
    (input) => store.todos.create(input),
  )
  register(
    "todos.store.update",
    byId.extend({ patch: WorkTodoPatchSchema }),
    ({ id, patch }) => store.todos.update(id, patch),
  )
  register(
    "todos.store.listNotes",
    z.strictObject({ todoId: id }),
    ({ todoId }) => store.todos.listNotes(todoId),
  )
  register("todos.store.addNote", WorkTodoNoteCreateSchema, (input) =>
    store.todos.addNote(input),
  )
  register("todos.store.delete", byId, ({ id }) => store.todos.delete(id))
  register(
    "todos.store.findRunningByThread",
    byThread,
    ({ threadId }) => store.todos.findRunningByThread(threadId) ?? null,
  )
}

function registerPluginManagement(
  ctx: HostContext,
  opts: StartDaemonOptions,
  logger: Logger,
  hub: WsHub,
  daemonInstanceId: string,
) {
  const { profile, homeDir, onRestart } = opts
  const manager = new PluginManager({
    homeDir,
    profilesDir: opts.profilesDir ?? defaultProfilesDir(),
    protectedIds: [...CORE_PLUGIN_IDS],
  })
  // Keep the original overlay separate from the effective tree, which also
  // includes bundled defaults and extra patches.
  const initial = manager.listOverlay(profile)
  const boot = new Map(ctx.plugins?.map((info) => [info.id, info]))
  const managed = path.join(homeDir, "plugins")
  const known = new Set(
    [...boot.values(), ...Object.values(initial)].flatMap(({ dir }) =>
      typeof dir === "string"
        ? [path.relative(managed, dir).split(path.sep)[0]]
        : [],
    ),
  )
  for (const dir of packageDirs(managed)) {
    const id = path.basename(dir)
    if (known.has(id) || boot.has(id)) continue
    try {
      readNativeManifest(dir)
    } catch (cause) {
      const error = `Invalid native plugin manifest: ${cause}`
      boot.set(id, {
        id,
        dir,
        enabled: false,
        status: "error",
        error,
        health: { ...initialPluginHealth(), host: "failed", error },
      })
    }
  }
  function listPlugins(
    current = manager.listOverlay(profile),
    themes: ResolvedPluginTheme[] = [],
  ) {
    const ids = new Set([...boot.keys(), ...Object.keys(current)])
    const clients = new Set(ctx.clientPlugins.list().map((entry) => entry.id))
    return Array.from(ids, (id) => {
      const running = boot.get(id)
      const entry = Object.hasOwn(current, id) ? current[id] : undefined
      const before = Object.hasOwn(initial, id) ? initial[id] : undefined
      // Toggling back to a profile default may leave an explicit
      // enabled flag where there was previously no overlay.
      const changed = entry
        ? !isDeepStrictEqual(
            { enabled: running?.enabled, ...before },
            { enabled: true, ...entry },
          )
        : before !== undefined
      const info: HostPluginInfo = running
        ? { ...running }
        : {
            id,
            enabled: false,
            status: "disabled",
            health: initialPluginHealth(),
          }
      if (info.health.hostOnly === undefined && info.enabled) {
        const client =
          clients.has(id) && info.health.client === "absent"
            ? "pending"
            : info.health.client
        info.health = { ...info.health, client, hostOnly: client === "absent" }
      }
      if (changed || !running) {
        info.enabled = entry !== undefined && entry.enabled !== false
        for (const key of ["dir", "version", "source"] as const) {
          if (typeof entry?.[key] === "string") info[key] = entry[key]
        }
      }
      const core = corePluginMetadata.get(id)
      if (core) {
        Object.assign(info, core)
        info.kind = "host"
        info.version ??= "2.0.0"
      }
      const pendingRestart = loadPluginMetadataAndThemes(
        info,
        !running || changed,
        themes,
      )
      return { ...info, pendingRestart }
    })
  }
  ctx.rpc.register({
    method: "plugin.list",
    handler: async () => listPlugins(),
  })
  ctx.rpc.register({
    method: "theme.list",
    handler: async () => {
      const themes: ResolvedPluginTheme[] = []
      listPlugins(manager.listOverlay(profile), themes)
      return { themes }
    },
  })
  const discovery = new PluginDiscovery({
    homeDir,
    fetchImpl: opts.fetchImpl,
    listInstalled: () => {
      const current = manager.listOverlay(profile)
      // A removed plugin can still be running until the next restart.
      return listPlugins(current).filter(
        ({ id, bundled }) =>
          bundled || !Object.hasOwn(initial, id) || Object.hasOwn(current, id),
      )
    },
  })
  const id = z.string().trim().min(1)
  const refresh = z.boolean().optional()
  ctx.rpc.register({
    method: "plugin.sources.list",
    handler: async () => discovery.listSources(),
  })
  ctx.rpc.register({
    method: "plugin.sources.add",
    handler: async (params) =>
      discovery.addSource(z.object({ name: id, url: id }).parse(params)),
  })
  ctx.rpc.register({
    method: "plugin.sources.remove",
    handler: async (params) =>
      discovery.removeSource(z.object({ id }).parse(params).id),
  })
  ctx.rpc.register({
    method: "plugin.discover",
    handler: async (params) =>
      discovery.discover(
        z
          .object({
            refresh,
            query: z.string().optional(),
            category: z.string().optional(),
          })
          .parse(params ?? {}),
      ),
  })
  ctx.rpc.register({
    method: "plugin.inspectRemote",
    handler: async (params) =>
      discovery.inspectRemote(
        z
          .object({
            id: id.optional(),
            npm: id.optional(),
            repo: id.optional(),
            ref: id.optional(),
            path: id.optional(),
            refresh,
          })
          .parse(params),
      ),
  })
  const install = z.object({
    spec: id.optional(),
    repo: id.optional(),
    ref: id.optional(),
    path: id.optional(),
    config: z.record(z.string(), z.unknown()).optional(),
    noEnable: z.boolean().optional(),
  })
  function changed<T extends { id: string; requiresRestart: boolean }>(
    result: T,
  ) {
    if (!result.requiresRestart) {
      if ("removed" in result) boot.delete(result.id)
      hub.publish({ type: "plugins.themesChanged" })
    }
    return result
  }
  ctx.rpc.register({
    method: "plugin.install",
    handler: async (params) => {
      const { spec, ...options } = install.parse(params)
      return changed(
        await manager.install(id.parse(spec ?? options.repo), profile, options),
      )
    },
  })
  ctx.rpc.register({
    method: "plugin.setEnabled",
    handler: async (params) => {
      const input = z.object({ id, enabled: z.boolean() }).parse(params)
      return changed(manager.setEnabled(input.id, input.enabled, profile))
    },
  })
  ctx.rpc.register({
    method: "plugin.remove",
    handler: async (params) =>
      changed(manager.remove(z.object({ id }).parse(params).id, profile)),
  })
  let restarting = false
  ctx.rpc.register({
    method: "daemon.restart",
    handler: async () => {
      if (!onRestart)
        return {
          ok: false,
          restarting: false,
          reason: "manual_restart_required",
        }
      if (!restarting) {
        restarting = true
        setTimeout(() => {
          void Promise.resolve()
            .then(onRestart)
            .catch((error) => {
              restarting = false
              logger("Daemon restart failed", error)
            })
        }, 50)
      }
      return { ok: true, restarting: true, pid: process.pid, daemonInstanceId }
    },
  })
}

export interface StartDaemonOptions {
  /** Defaults to `127.0.0.1` (single-user local-first, Red Line #7). */
  host?: string
  /** Defaults to `0` (ephemeral port). */
  port?: number
  /** Defaults to generated + persisted at `<homeDir>/daemon.token`. */
  token?: string
  dbPath: string
  profile: string
  homeDir: string
  profilesDir?: string
  pluginsDir?: string
  fetchImpl?: typeof fetch
  onSettingsChanged?: (
    settings: ReturnType<typeof redactDaemonSettings>,
  ) => void
  ownerKind?: DaemonOwner["ownerKind"]
  onShutdown?: (completion: Promise<void>) => void
  onRestart?: () => void | Promise<void>
  resolvePluginMeta?: CreateHostContextOptions["resolvePluginMeta"]
  extraPatches?: string[]
  helpers?: PatchHelpers
  /** Programmatic base plugin layer; see `LoadPatchTreeOptions`. */
  baselinePlugins?: Record<string, PluginEntry>
  resolvePlugin?: (id: string) => Component | undefined
  workerPool?: EffectWorkerPool
  effectHandler?: EffectHandler
  /** Static UI mount hook (workbench-ui mounts its build here). */
  staticDir?: string
  /** Defaults to 25 MiB. */
  attachmentSizeLimit?: number
  /** Exact-match Origin allowlist for CORS + OPTIONS preflight (never `*`). */
  allowOrigins?: string[]
  logger?: Logger
}

export interface DaemonHandle {
  url: string
  port: number
  token: string
  ctx: HostContext
  store: HephStore
  stop(): Promise<void>
}

const RPC_BODY_LIMIT = 1024 * 1024
const DEFAULT_ATTACHMENT_LIMIT = 25 * 1024 * 1024
const MULTIPART_OVERHEAD_LIMIT = 64 * 1024
const rasterTypes = new Map<string, string | false>(
  ["png", "jpg", "jpeg", "webp", "gif", "avif"].map(
    (ext) => [`.${ext}`, mime.lookup(ext)] as const,
  ),
)

function localPath(uri: string) {
  try {
    const file = uri.startsWith("file://") ? fileURLToPath(uri) : uri
    if (path.isAbsolute(file) && !file.includes("\0")) return file
  } catch {
    return undefined
  }
}

function artifactType(file: string, metadata: unknown) {
  const ext = path.extname(file).toLowerCase()
  if (ext === ".svg") return "image/svg+xml"
  const raster = rasterTypes.get(ext)
  if (raster) return raster
  if (metadata && typeof metadata === "object" && "mimeType" in metadata) {
    for (const type of rasterTypes.values()) {
      if (type && metadata.mimeType === type) return type
    }
  }
  return "application/octet-stream"
}

function byteRange(header: string, size: number) {
  if (!/^bytes=\d*-\d*$/i.test(header)) return
  // range-parser rejects oversized suffixes. HTTP serves the full file.
  const ranges = parseRange(
    size,
    header[6] === "-" && Number(header.slice(7)) > size ? "bytes=0-" : header,
  )
  if (Array.isArray(ranges) && ranges.length === 1) return ranges[0]
}

async function sendPluginResponse(
  req: IncomingMessage,
  res: ServerResponse,
  response: HttpRouteResponse,
) {
  const { status, headers, body, stream, filePath } = response
  let file = response.fileHandle
  if (!file) {
    if (filePath === undefined) {
      res.writeHead(status, headers)
      if (stream) {
        const source =
          stream instanceof Readable ? stream : Readable.from(stream)
        await pipeline(source, res)
      } else {
        res.end(body)
      }
      return
    }

    try {
      file = await open(
        filePath,
        constants.O_RDONLY |
          (constants.O_NOFOLLOW ?? 0) |
          (constants.O_NONBLOCK ?? 0),
      )
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code
      if (code === "ELOOP") return sendJson(res, 403, { error: "forbidden" })
      if (code === "ENOENT" || code === "ENOTDIR")
        return sendJson(res, 404, { error: "file not found" })
      throw error
    }
  }
  try {
    const info = await file.stat()
    if (!info.isFile()) return sendJson(res, 404, { error: "not a file" })
    const { size } = info
    for (const [name, value] of Object.entries(headers ?? {})) {
      res.setHeader(name, value)
    }
    res.setHeader("Accept-Ranges", "bytes")
    const header =
      status === 200 && req.method === "GET" ? req.headers.range : undefined
    const range = header === undefined ? undefined : byteRange(header, size)
    if (header !== undefined && !range) {
      res.setHeader("Content-Range", `bytes */${size}`)
      res.setHeader("Content-Length", 0)
      res.writeHead(416)
      res.end()
      return
    }
    const source =
      size === 0 || req.method === "HEAD"
        ? undefined
        : file.createReadStream(range ?? { start: 0, end: size - 1 })
    if (range) {
      res.setHeader(
        "Content-Range",
        `bytes ${range.start}-${range.end}/${size}`,
      )
    }
    res.setHeader("Content-Length", range ? range.end - range.start + 1 : size)
    res.statusCode = range ? 206 : status
    if (!source) {
      res.end()
      return
    }
    await pipeline(source, res)
  } finally {
    await file.close()
  }
}

async function serveMedia(
  res: ServerResponse,
  file: string,
  type: string,
  limit: number,
  maxAge: number,
) {
  let data: Buffer
  try {
    data = await readVerifiedRegularFile(
      path.dirname(file),
      path.basename(file),
      limit,
      "attachment_file",
    )
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "EFBIG")
      return sendJson(res, 413, { error: "file too large" })
    return sendJson(res, 404, { error: "file not found" })
  }
  if (type === "image/svg+xml")
    res.setHeader("content-security-policy", "sandbox")
  if (type === "application/octet-stream")
    res.setHeader("content-disposition", "attachment")
  res.writeHead(200, {
    "content-type": type,
    "content-length": data.length,
    "x-content-type-options": "nosniff",
    "cache-control": `private, max-age=${maxAge}`,
  })
  res.end(data)
}

const AVATAR_PATH_PREFIX = "/api/avatars/"
const STOP_IDLE_TIMEOUT_MS = 5_000

class PayloadTooLargeError extends Error {
  constructor(limit: number) {
    super(`request body exceeds ${limit} bytes`)
    this.name = "PayloadTooLargeError"
  }
}

async function readBody(req: IncomingMessage, limit: number): Promise<Buffer> {
  return await new Promise((resolve, reject) => {
    const chunks: Buffer[] = []
    let total = 0
    let overflowed = false
    req.on("data", (chunk: Buffer) => {
      total += chunk.length
      if (total > limit) {
        // Reject once and keep draining; destroying the socket here
        // would kill the connection before the 413 can be delivered.
        if (!overflowed) {
          overflowed = true
          reject(new PayloadTooLargeError(limit))
        }
        return
      }
      chunks.push(chunk)
    })
    req.on("error", reject)
    req.on("end", () => {
      if (!overflowed) {
        resolve(Buffer.concat(chunks))
      }
    })
  })
}

// Undici scans for the delimiter anywhere in the payload. If a token
// occurs inside binary data, give only the delimiter lines a fresh name.
function multipartResponse(body: Buffer, contentType: string) {
  const type = new MIMEType(contentType)
  const boundary = type.params.get("boundary")
  if (!boundary || /[\r\n]/.test(boundary))
    throw new TypeError("Invalid boundary")
  const token = Buffer.from(`--${boundary}`)
  const positions: number[] = []
  let collision = false
  for (
    let i = body.indexOf(token);
    i >= 0;
    i = body.indexOf(token, i + token.length)
  ) {
    const end = i + token.length
    if (
      (i === 0 || (body[i - 2] === 13 && body[i - 1] === 10)) &&
      ((body[end] === 13 && body[end + 1] === 10) ||
        (body[end] === 45 && body[end + 1] === 45))
    )
      positions.push(i)
    else collision = true
  }
  if (collision) {
    const next = randomBytes(24).toString("hex")
    type.params.set("boundary", next)
    const replacement = Buffer.from(`--${next}`)
    const chunks: Buffer[] = []
    let start = 0
    for (const i of positions) {
      chunks.push(body.subarray(start, i), replacement)
      start = i + token.length
    }
    body = Buffer.concat([...chunks, body.subarray(start)])
    contentType = type.toString()
  }
  return new Response(new Uint8Array(body), {
    headers: { "content-type": contentType },
  })
}

async function uploadForm(body: Buffer, contentType: string) {
  try {
    const form = await multipartResponse(body, contentType).formData()
    const fields: Record<string, string> = Object.create(null)
    let file: File | undefined
    form.forEach((value, key) => {
      if (typeof value === "string") fields[key] = value
      else file = value
    })
    if (file)
      return {
        fields,
        filename: file.name || null,
        contentType: file.type,
        data: Buffer.from(await file.arrayBuffer()),
      }
  } catch {
    return undefined
  }
}

function safeExtension(filename: string | null): string {
  if (filename === null) {
    return ".bin"
  }
  const ext = path.extname(filename).toLowerCase()
  return /^[.a-z0-9]{1,13}$/.test(ext) ? ext : ".bin"
}

function sendJson(res: ServerResponse, status: number, payload: unknown): void {
  res.writeHead(status, { "content-type": "application/json" })
  res.end(JSON.stringify(payload))
}

async function resolveToken(opts: StartDaemonOptions): Promise<string> {
  if (opts.token !== undefined) {
    return opts.token
  }
  const file = path.join(opts.homeDir, "daemon.token")
  if (existsSync(file)) {
    return readFileSync(file, "utf8").trim()
  }
  const token = randomBytes(32).toString("hex")
  writeFileSync(file, token, { mode: 0o600 })
  return token
}

async function drainRequests(requests: Set<Promise<void>>) {
  if (!requests.size) return
  let timer: NodeJS.Timeout | undefined
  try {
    await Promise.race([
      Promise.allSettled(requests),
      new Promise<void>((resolve) => {
        timer = setTimeout(resolve, STOP_IDLE_TIMEOUT_MS)
      }),
    ])
  } finally {
    clearTimeout(timer)
  }
}

export async function startDaemon(
  opts: StartDaemonOptions,
): Promise<DaemonHandle> {
  await mkdir(opts.homeDir, { recursive: true })
  const daemonInstanceId = randomUUID()
  const lock = acquireDaemonLock(opts.homeDir, daemonInstanceId, {
    ownerKind: opts.ownerKind ?? "standalone",
    buildFingerprint,
    host: opts.host ?? "127.0.0.1",
    port: opts.port ?? 0,
  })
  const workerPool = opts.workerPool ?? new EffectWorkerPool()
  const requests = new Set<Promise<void>>()
  const resources: DaemonResources = {
    workerPool,
    daemonInstanceId,
    requests,
    lock,
    cleanup,
  }
  async function cleanup() {
    const draining = workerPool.shutdown(STOP_IDLE_TIMEOUT_MS)
    try {
      // Disposing sessions and watchers releases ACP work blocked on gates.
      await resources.ctx?.dispose()
    } finally {
      try {
        // A disconnected HTTP socket can still have an async handler that
        // needs its final store access. Bound this wait for stalled plugins.
        await Promise.all([draining, drainRequests(requests)])
      } finally {
        try {
          resources.store?.close()
        } finally {
          lock.release()
        }
      }
    }
  }
  try {
    return await bootDaemon(opts, resources)
  } catch (error) {
    await cleanup()
    throw error
  }
}

// Track partially initialized resources so failed boots release ownership too.
interface DaemonResources {
  lock: ReturnType<typeof acquireDaemonLock>
  daemonInstanceId: string
  workerPool: EffectWorkerPool
  requests: Set<Promise<void>>
  store?: HephStore
  ctx?: HostContext
  cleanup: () => Promise<void>
}

async function bootDaemon(
  opts: StartDaemonOptions,
  resources: DaemonResources,
): Promise<DaemonHandle> {
  const { workerPool, daemonInstanceId, cleanup } = resources
  const startedAt = Date.now()
  const logRing = new LogRing()
  const baseLogger = opts.logger ?? defaultLogger
  const logger = logRing.wrapLogger(baseLogger)
  let currentSettings = loadDaemonSettings(opts.homeDir)
  const host = opts.host ?? "127.0.0.1"
  const attachmentLimit = opts.attachmentSizeLimit ?? DEFAULT_ATTACHMENT_LIMIT
  const allowedOrigins = new Set(
    (opts.allowOrigins ?? []).filter((origin) => origin !== "*"),
  )

  const token = await resolveToken(opts)

  let resolvePluginMeta = opts.resolvePluginMeta
  if (!resolvePluginMeta && !opts.resolvePlugin) {
    const tree = loadPatchTree(
      path.join(
        opts.profilesDir ?? defaultProfilesDir(),
        `${opts.profile}.cordis.patch.yml`,
      ),
      opts.extraPatches ?? [],
      opts.helpers ?? {},
      opts,
    )
    resolvePluginMeta = (
      await resolvePluginTree(tree.plugins, opts.homeDir, opts.pluginsDir)
    ).resolvePluginMeta
  }

  const store = openStore(opts.dbPath, {
    workerPool,
    effectHandler:
      opts.effectHandler ?? ((effect) => ctx.effects.dispatch(effect)),
  })
  resources.store = store
  store.outbox.recoverStaleDispatched()
  // Reconcile orphaned in-flight turns left behind by a prior daemon
  // exit. Cancel their gates with them, preserving independent decisions.
  const orphanTurns = store.db
    .prepare("SELECT id FROM turns WHERE status IN ('running','waiting_gate')")
    .all() as Array<{ id: string }>
  for (const row of orphanTurns) {
    try {
      store.turns.cancel(row.id)
    } catch {
      // Already terminal.
    }
  }
  store.db
    .prepare(
      "UPDATE member_sessions SET status = 'idle' WHERE status IN ('running','waiting_gate')",
    )
    .run()

  const authenticatedRequests = new WeakSet<object>()
  const ctx = createHostContext({
    isAuthenticatedRequest: (request) => authenticatedRequests.has(request),
    store,
    profile: opts.profile,
    homeDir: opts.homeDir,
    profilesDir: opts.profilesDir,
    extraPatches: opts.extraPatches,
    helpers: opts.helpers,
    baselinePlugins: opts.baselinePlugins,
    resolvePlugin: opts.resolvePlugin,
    resolvePluginMeta,
    logger,
  })
  resources.ctx = ctx
  // Preserve explicit plugin levels before Cordis flattens them to Logger.
  const pluginLogger = (ctx as typeof ctx & { logger: Logger }).logger
  for (const level of ["warn", "error", "info", "debug"] as const) {
    Object.assign(pluginLogger, {
      [level]: logRing.wrapLogger(
        baseLogger,
        level === "debug" ? "info" : level,
      ),
    })
  }
  for (const spec of currentSettings.mcpServers)
    ctx.mcpRegistry.upsert(spec, { layer: "user_override" })
  let ready = false
  let stopping = false
  let activeUploads = 0
  const identity = {
    buildFingerprint,
    ownerKind: opts.ownerKind ?? "standalone",
    appVersion: DAEMON_APP_VERSION,
    protocolVersion: DAEMON_PROTOCOL_VERSION,
    profile: opts.profile,
    pid: process.pid,
    daemonInstanceId,
  }
  function workload(fromRpc: boolean) {
    const row = store
      .sql(`SELECT
      (SELECT count(*) FROM turns WHERE status IN
        ('queued','running','waiting_gate')) AS activeTurns,
      (SELECT count(*) FROM decision_gates WHERE status='pending') AS waitingGates,
      (SELECT count(*) FROM runtime_holds) AS activeHolds`)
      .get()
    const activeTurns = Number(row?.activeTurns)
    const waitingGates = Number(row?.waitingGates)
    const activeHolds = Number(row?.activeHolds)
    // Conservatively count plugin calls, excluding this control RPC.
    const activeWrites =
      workerPool.pending() +
      activeUploads +
      ctx.rpc.pendingCalls -
      Number(fromRpc)
    return {
      activeTurns,
      waitingGates,
      activeHolds,
      activeWrites,
      restartSafe:
        ready &&
        !stopping &&
        activeTurns + waitingGates + activeHolds + activeWrites === 0,
    }
  }
  function health(fromRpc: boolean) {
    return {
      ...identity,
      ...workload(fromRpc),
      status: stopping ? "stopping" : ready ? "ok" : "starting",
    }
  }
  // Yield between batches and recheck the same admission fence as shutdown.
  let maintenanceTimer: NodeJS.Timeout | undefined
  function scheduleMaintenance(delay = 10_000) {
    if (!ready || stopping) return
    clearTimeout(maintenanceTimer)
    maintenanceTimer = setTimeout(() => {
      try {
        if (!workload(false).restartSafe) return scheduleMaintenance()
        const { done } = compactHistoricalTurns(store, {
          maxTurnsPerPass: 2,
          maxMsPerPass: 25,
        })
        if (!done) return scheduleMaintenance(250)
        const limit = 500
        const events = pruneDomainEvents(store, { keepLatest: 50_000, limit })
        const effects = pruneOutboxEffects(store, {
          completedRetentionDays: 7,
          failedRetentionDays: 30,
          limit,
        })
        const incremental =
          store.sql("PRAGMA auto_vacuum").get()?.auto_vacuum === 2
        if (incremental) store.sql("PRAGMA incremental_vacuum(200)").all()
        const pages =
          incremental &&
          Number(store.sql("PRAGMA freelist_count").get()?.freelist_count)
        scheduleMaintenance(
          events >= limit || effects >= limit || pages ? 250 : 300_000,
        )
      } catch (error) {
        logger("Idle database maintenance failed", error)
        scheduleMaintenance(60_000)
      }
    }, delay)
    maintenanceTimer.unref()
  }
  function stopAdmission() {
    clearTimeout(maintenanceTimer)
    stopping = true
    ctx.rpc.stopAccepting()
    void workerPool.shutdown(STOP_IDLE_TIMEOUT_MS)
  }
  ctx.rpc.register({ method: "daemon.health", handler: () => health(true) })
  const shutdownInput = z
    .strictObject({
      force: z.boolean().optional(),
      daemonInstanceId: z.string().min(1).optional(),
    })
    .default({})
  ctx.rpc.register({
    method: "daemon.shutdown",
    inputSchema: shutdownInput,
    handler: (params) => {
      const { force, daemonInstanceId: expected } = params as z.infer<
        typeof shutdownInput
      >
      if (expected && expected !== daemonInstanceId)
        return { ok: false, busy: false, reason: "instance_mismatch" }
      const state = workload(true)
      if (!ready || (!force && !state.restartSafe))
        return { ok: false, busy: true, ...state }
      // No await between checking idleness and closing admission. Defer
      // transport teardown until the router has written the acknowledgement.
      stopAdmission()
      setImmediate(() => {
        const completion = stop()
        opts.onShutdown?.(completion)
        void completion.catch((error) =>
          logger("Daemon shutdown failed", error),
        )
      })
      return { ok: true, stopping: true, pid: process.pid, daemonInstanceId }
    },
  })
  // Read-only hydration RPCs (BF-1): the workbench UI seeds its entity
  // projections from these on connect/reload, then applies live deltas
  // from the event stream. They never emit events and never mutate the
  // store; all heavy graph reads stay inside the daemon.
  const snapshotInput = z
    .object({
      workspaceId: z.string().min(1).optional(),
      includeHistoricalTurnEvents: z.boolean().optional(),
    })
    .default({})
  ctx.rpc.register({
    method: "workbench.snapshot",
    inputSchema: snapshotInput,
    handler: (params) => {
      const { workspaceId, includeHistoricalTurnEvents } = params as z.infer<
        typeof snapshotInput
      >
      return store.readSnapshot((snapshotSeq) => {
        const workspaces = store.workspaces
          .list()
          .filter((ws) => !workspaceId || ws.id === workspaceId)
        const channels = workspaces.flatMap((ws) =>
          store.channels.listByWorkspace(ws.id),
        )
        const threads = channels.flatMap((channel) =>
          store.threads.listByChannel(channel.id),
        )
        const turns = threads.flatMap((thread) =>
          store.turns.listByThread(thread.id),
        )
        const turnEvents = turns.flatMap((turn) => {
          if (
            includeHistoricalTurnEvents ||
            turn.status === "queued" ||
            turn.status === "running" ||
            turn.status === "waiting_gate"
          ) {
            return store.turnEvents.listByTurn(turn.id)
          }
          return []
        })
        return {
          daemonInstanceId,
          snapshotSeq,
          workspaces,
          memories: store.memories
            .listAll()
            .filter(
              (entry) =>
                !workspaceId ||
                entry.workspaceId === workspaceId ||
                (entry.scope === "bot" &&
                  entry.agentProfileId === workspaces[0]?.botAgentId),
            ),
          botSuggestions: store.botSuggestions
            .list({})
            .filter(
              (item) =>
                !workspaceId ||
                item.agentProfileId === workspaces[0]?.botAgentId,
            ),
          botCheckIns: store.botCheckIns
            .list()
            .filter(
              (item) =>
                !workspaceId ||
                item.agentProfileId === workspaces[0]?.botAgentId,
            ),
          agentProfiles: workspaceId
            ? store.agents.listByWorkspace(workspaceId, {
                includeArchived: true,
              })
            : store.agents.listAll(),
          channels,
          threads,
          memberSessions: threads.flatMap((thread) =>
            store.memberSessions.listByThread(thread.id),
          ),
          messages: threads.flatMap((thread) =>
            store.messages.listByThread(thread.id),
          ),
          messageDeliveries: threads.flatMap((thread) =>
            store.deliveries.list(thread.id),
          ),
          activeHolds: store.orchestrator.listActiveHolds(workspaceId),
          turns,
          turnEvents,
          turnEventSummaries: turns.map((turn) =>
            store.turnEvents.summary(turn.id),
          ),
          artifacts: threads.flatMap((thread) =>
            store.artifacts.listByThread(thread.id),
          ),
          gates: store.gates.list({
            workspaceId,
            status: "all",
            limit: Number.MAX_SAFE_INTEGER,
          }),
          worktrees: workspaces.flatMap((ws) =>
            store.worktrees.listByWorkspace(ws.id),
          ),
          delegatedTasks: workspaces.flatMap((ws) =>
            store.delegatedTasks.listByWorkspace(ws.id),
          ),
          delegatedQuestions: workspaces.flatMap((ws) =>
            store.delegatedQuestions.listByWorkspace(ws.id),
          ),
          contextHandoffs: threads.flatMap((thread) =>
            store.contextHandoffs.listByThread(thread.id),
          ),
        }
      })
    },
  })
  ctx.rpc.register({
    method: "workspace.list",
    handler: async () => store.workspaces.list(),
  })
  const workspaceScope = z.union([
    z
      .object({
        workspaceId: z.string().min(1),
        threadId: z.string().min(1).optional(),
      })
      .strict(),
    z.object({ worktreePath: z.string().min(1) }).strict(),
  ])
  ctx.rpc.register({
    method: "workspace.resolveRoot",
    inputSchema: workspaceScope,
    handler: (params) =>
      resolveWorkspaceRoot(store, params as z.infer<typeof workspaceScope>),
  })
  const search = z.object({
    query: z.string(),
    workspaceId: z.string().min(1).optional(),
    limit: z.number().int().positive().optional(),
  })
  ctx.rpc.register({
    method: "message.search",
    inputSchema: search,
    handler: async (params) => ({
      hits: store.messages.search(params as z.infer<typeof search>),
    }),
  })
  const externalSessions = `
    FROM member_sessions m
    JOIN threads t ON t.id = m.thread_id
    JOIN agent_profiles a ON a.id = m.agent_profile_id
    WHERE t.workspace_id = ? AND m.acp_session_id IS NOT NULL`
  const listExternalSessions = store.db.prepare(`
    SELECT t.id AS threadId, t.channel_id AS channelId,
           a.provider_id AS providerId, m.acp_session_id AS externalSessionId
    ${externalSessions}`)
  const findExternalSession = store.db.prepare(`
    SELECT t.id AS threadId, t.channel_id AS channelId, t.title
    ${externalSessions} AND a.provider_id = ? AND m.acp_session_id = ?
    LIMIT 1`)
  ctx.rpc.register({
    method: "thread.listExternalSessions",
    inputSchema: z.strictObject({ workspaceId: z.string().min(1) }),
    handler: (params) =>
      listExternalSessions.all((params as { workspaceId: string }).workspaceId),
  })
  const probes = z.array(EngineProbeSchema)
  async function probeEngine(providerId: string) {
    if (!ctx.rpc.has("acp.probePresets")) return
    const result = await ctx.rpc.dispatch("acp.probePresets", {})
    return probes.parse(result).find((p) => p.id === providerId)
  }
  function ensureEngine(
    providerId: string,
    probe?: z.infer<typeof EngineProbeSchema>,
    overrides?: z.infer<typeof ensureEngineInput>,
  ) {
    // Offline imports can reuse an existing engine even without a runtime.
    const current = !probe
      ? store.agents.get(`engine:${providerId}`)
      : undefined
    return (
      current ??
      store.agents.ensureEngine({
        providerId,
        displayName: overrides?.displayName ?? probe?.label,
        permissionPolicy:
          overrides?.permissionPolicy ?? probe?.permissionPolicy,
        hostToolsPolicy: probe?.hostToolsPolicy,
        defaultModel: probe?.defaultModel,
        defaultConfigOptions: probe?.defaultConfigOptions,
      })
    )
  }
  const ensureEngineInput = z.strictObject({
    providerId: EngineProbeSchema.shape.id,
    permissionPolicy: PermissionPolicySchema.optional(),
    displayName: z.string().trim().min(1).optional(),
  })
  ctx.rpc.register({
    method: "agent.ensureEngine",
    inputSchema: ensureEngineInput,
    handler: async (params) => {
      const input = params as z.infer<typeof ensureEngineInput>
      const probe = await probeEngine(input.providerId)
      if (!probe?.available || probe.enabled === false)
        throw new Error("CLI engine unavailable")
      return ensureEngine(input.providerId, probe, input)
    },
  })
  const transcript = z.strictObject({
    workspaceId: z.string().min(1),
    providerId: z.string().min(1),
    title: z.string().trim().min(1).max(200),
    repoPath: z.string().refine(path.isAbsolute).optional(),
    worktreeId: z.string().min(1).optional(),
    externalSessionId: z.string().min(1).max(256).optional(),
    messages: z
      .array(
        z.strictObject({
          role: z.enum(["user", "assistant"]),
          body: z.string().min(1),
        }),
      )
      .min(1)
      .max(500),
  })
  ctx.rpc.register({
    method: "thread.importTranscript",
    internal: true,
    inputSchema: transcript,
    handler: async (params) => {
      const {
        workspaceId,
        providerId,
        title,
        repoPath,
        worktreeId,
        externalSessionId,
        messages,
      } = params as z.infer<typeof transcript>
      const probe = await probeEngine(providerId)
      return store.orchestrator.transaction(() => {
        const workspace = store.workspaces.get(workspaceId)
        if (!workspace) throw new Error("Workspace not found")
        if (externalSessionId) {
          const existing = findExternalSession.get(
            workspaceId,
            providerId,
            externalSessionId,
          )
          if (existing) {
            return {
              workspaceId,
              ...existing,
              title: existing.title ?? title,
              importedMessages: 0,
              alreadyImported: true,
            }
          }
        }
        const worktree = worktreeId
          ? store.worktrees.get(worktreeId)
          : undefined
        if (
          worktreeId &&
          (worktree?.workspaceId !== workspaceId ||
            worktree.status !== "active")
        ) {
          throw new Error("Active worktree not found in workspace")
        }
        const lead = ensureEngine(providerId, probe)
        const { id: channelId } = store.channels.create({
          workspaceId,
          name: title,
          kind: "channel",
          leadAgentId: lead.id,
          memberAgentIds: [lead.id],
        })
        const { id: threadId } = store.threads.create({
          channelId,
          workspaceId,
          title,
          repoPath: repoPath ?? worktree?.path ?? workspace.rootPath,
          worktreeId,
        })
        for (const { role, body } of messages) {
          const human = role === "user"
          store.messages.append({
            threadId,
            body,
            authorType: human ? "human" : "agent",
            authorLabel: human ? "you" : lead.name,
            agentProfileId: human ? undefined : lead.id,
          })
        }
        if (externalSessionId)
          store.memberSessions.upsert({
            threadId,
            agentProfileId: lead.id,
            acpSessionId: externalSessionId,
            status: "idle",
            lastSeenSequence: messages.length,
          })
        return {
          workspaceId,
          channelId,
          threadId,
          title,
          importedMessages: messages.length,
        }
      })
    },
  })
  ctx.rpc.register({
    method: "fs.listDirs",
    inputSchema: z.object({
      path: z.string().optional(),
    }),
    handler: async (params: unknown) =>
      listDirectories((params as { path?: string }).path),
  })
  ctx.rpc.register({
    method: "channel.list",
    inputSchema: z.object({ workspaceId: z.string().min(1) }),
    handler: async (params: unknown) =>
      store.channels.listByWorkspace(
        (params as { workspaceId: string }).workspaceId,
      ),
  })
  ctx.rpc.register({
    method: "thread.list",
    inputSchema: z.object({ channelId: z.string().min(1) }),
    handler: async (params: unknown) =>
      store.threads.listByChannel((params as { channelId: string }).channelId),
  })
  ctx.rpc.register({
    method: "thread.historyPage",
    inputSchema: historyParams,
    handler: async (params: unknown) =>
      historyPage(store, params as z.output<typeof historyParams>),
  })
  ctx.rpc.register({
    method: "message.listByThread",
    inputSchema: z.object({
      threadId: z.string().min(1),
      afterSequence: z.number().int().min(0).optional(),
    }),
    handler: async (params: unknown) => {
      const { threadId, afterSequence } = params as {
        threadId: string
        afterSequence?: number
      }
      return store.messages.listByThread(threadId, afterSequence)
    },
  })
  ctx.rpc.register({
    method: "agent.list",
    inputSchema: z
      .object({
        workspaceId: z.string().min(1).optional(),
        includeArchived: z.boolean().optional(),
      })
      .default({}),
    handler: async (params: unknown) => {
      const { workspaceId, includeArchived } = params as {
        workspaceId?: string
        includeArchived?: boolean
      }
      return store.agents
        .listByWorkspace(
          workspaceId,
          includeArchived === undefined ? undefined : { includeArchived },
        )
        .filter((agent) => agent.kind !== "engine" || !agent.workspaceId)
    },
  })
  ctx.rpc.register({
    method: "turn.listByThread",
    inputSchema: z.object({ threadId: z.string().min(1) }),
    handler: async (params: unknown) =>
      store.turns.listByThread((params as { threadId: string }).threadId),
  })
  ctx.rpc.register({
    method: "turn.getEvents",
    inputSchema: TurnEventsInputSchema,
    handler: (params) => {
      const page = store.readSnapshot((snapshotSeq) => ({
        daemonInstanceId,
        snapshotSeq,
        ...store.turnEvents.page(params as TurnEventsInput),
      }))
      // Hydration uses a rowid cursor. Leave a quiet interval between the
      // last multi-page read and any compaction that could absorb that row.
      if (page.hasMore) scheduleMaintenance()
      return page
    },
  })
  ctx.rpc.register({
    method: "turnEvent.listByTurn",
    inputSchema: z.object({ turnId: z.string().min(1) }),
    handler: async (params: unknown) =>
      store.turnEvents.listByTurn((params as { turnId: string }).turnId),
  })
  ctx.rpc.register({
    method: "worktree.listByWorkspace",
    inputSchema: z.object({ workspaceId: z.string().min(1) }),
    handler: async (params: unknown) =>
      store.worktrees.listByWorkspace(
        (params as { workspaceId: string }).workspaceId,
      ),
  })
  ctx.rpc.register({
    method: "artifact.listByThread",
    inputSchema: z.object({ threadId: z.string().min(1) }),
    handler: async (params: unknown) =>
      store.artifacts.listByThread((params as { threadId: string }).threadId),
  })
  ctx.rpc.register({
    method: "settings.get",
    handler: () => redactDaemonSettings(currentSettings),
  })
  for (const method of ["settings.patch", "settings.update"]) {
    ctx.rpc.register({
      method,
      inputSchema: DaemonSettingsPatchSchema,
      handler: (params) => {
        currentSettings = patchDaemonSettings(
          opts.homeDir,
          currentSettings,
          params,
        )
        const effectiveSettings = redactDaemonSettings(currentSettings)
        const metadata = { effectiveSettings, restartRequired: [] as string[] }
        hub.publish({ type: "settings.updated", ...metadata })
        try {
          opts.onSettingsChanged?.(effectiveSettings)
        } catch (error) {
          logger("Settings listener failed", error)
        }
        return method === "settings.patch"
          ? effectiveSettings
          : { ...effectiveSettings, ...metadata }
      },
    })
  }
  ctx.rpc.register({
    method: "mcp.upsert",
    inputSchema: StoredMcpServerSchema,
    handler: async (params: unknown) => {
      const spec = params as z.infer<typeof StoredMcpServerSchema>
      const next = structuredClone(currentSettings)
      const index = next.mcpServers.findIndex((item) => item.id === spec.id)
      const merged = { ...spec, env: spec.env ?? next.mcpServers[index]?.env }
      if (index < 0) next.mcpServers.push(merged)
      else next.mcpServers[index] = merged
      saveDaemonSettings(opts.homeDir, next)
      currentSettings = next
      ctx.mcpRegistry.upsert(merged, { layer: "user_override" })
      return { ...redactMcpServer(merged), managed: true }
    },
  })
  ctx.rpc.register({
    method: "mcp.delete",
    inputSchema: StoredMcpServerSchema.pick({ id: true }),
    handler: async (params: unknown) => {
      const { id } = params as { id: string }
      const next = structuredClone(currentSettings)
      const previous = next.mcpServers.length
      next.mcpServers = next.mcpServers.filter((item) => item.id !== id)
      const changed = previous !== next.mcpServers.length
      if (changed) {
        saveDaemonSettings(opts.homeDir, next)
        currentSettings = next
      }
      return {
        removed:
          ctx.mcpRegistry.remove(id, { layer: "user_override" }) || changed,
      }
    },
  })
  ctx.rpc.register({
    method: "mcp.list",
    handler: async () => {
      const managed = new Set(currentSettings.mcpServers.map((item) => item.id))
      return ctx.mcpRegistry.listAll().map((spec) => ({
        ...redactMcpServer(spec),
        managed: managed.has(spec.id),
      }))
    },
  })
  for (const method of ["daemon.info", "system.info"])
    ctx.rpc.register({
      method,
      handler: async () => ({
        homeDir: opts.homeDir,
        ...identity,
        dbPath: opts.dbPath,
        host,
        port,
        uptimeMs: Date.now() - startedAt,
        startedAt: new Date(startedAt).toISOString(),
      }),
    })
  ctx.rpc.register({
    method: "daemon.logs",
    handler: async (params: unknown) => {
      const input = z
        .object({
          level: z.enum(["all", "warn", "error"]).optional(),
          limit: z.number().int().nonnegative().optional(),
        })
        .optional()
        .parse(params)
      return { entries: logRing.list(input) }
    },
  })
  function cacheFiles(name: "attachments" | "avatars") {
    const dir = path.resolve(opts.homeDir, name)
    if (!lstatSync(dir, { throwIfNoEntry: false })?.isDirectory()) return []
    return readdirSync(dir, { withFileTypes: true })
      .filter((entry) => entry.isFile())
      .map((entry) => {
        const file = path.join(dir, entry.name)
        return { file, size: lstatSync(file).size }
      })
  }
  ctx.rpc.register({
    method: "storage.stats",
    handler: async () => {
      const dbBytes =
        statSync(opts.dbPath, { throwIfNoEntry: false })?.size ?? 0
      const attachments = cacheFiles("attachments")
      const avatars = cacheFiles("avatars")
      const attachmentsBytes = attachments.reduce(
        (sum, item) => sum + item.size,
        0,
      )
      const avatarsBytes = avatars.reduce((sum, item) => sum + item.size, 0)
      return {
        dbBytes,
        attachmentsCount: attachments.length,
        attachmentsBytes,
        avatarsCount: avatars.length,
        avatarsBytes,
        totalBytes: dbBytes + attachmentsBytes + avatarsBytes,
      }
    },
  })
  ctx.rpc.register({
    method: "storage.clearAttachments",
    handler: async (params: unknown) => {
      const input = z
        .strictObject({ all: z.boolean().optional() })
        .optional()
        .parse(params)
      const referenced = new Set<string>()
      if (!input?.all) {
        for (const row of store.db
          .prepare("SELECT uri FROM artifacts")
          .iterate()) {
          const file = localPath(String(row.uri))
          if (file) referenced.add(path.resolve(file))
        }
      }
      let deletedCount = 0
      let freedBytes = 0
      for (const { file, size } of cacheFiles("attachments")) {
        if (referenced.has(file)) continue
        unlinkSync(file)
        deletedCount++
        freedBytes += size
      }
      return { deletedCount, freedBytes }
    },
  })
  // Browser client plugin entries (BF-4): registered by host plugins
  // into the kernel's generic registry; ids/URLs are opaque here.
  ctx.rpc.register({
    method: "plugin.clientEntries",
    handler: async () => ctx.clientPlugins.list(),
  })
  const hub = new WsHub(logger)
  const botFiles = createBotFiles(store, opts.homeDir, logger)
  const botCheckIns = new BotCheckIns(store, ctx.rpc, openBotHome, logger)
  registerPersistenceRpc(ctx, store, openBotHome, botCheckIns)
  registerPluginManagement(ctx, opts, logger, hub, daemonInstanceId)
  ctx.rpc.register({
    method: "commands.list",
    handler: async () => ctx.commands.list(),
  })
  ctx.rpc.register({
    method: "commands.execute",
    handler: async (params) => {
      const { name, ...input } = z
        .object({
          name: z.string().trim().min(1),
          args: z.string().default(""),
          channelId: z.string().optional(),
          threadId: z.string().optional(),
          workspaceId: z.string().optional(),
        })
        .parse(params)
      return ctx.commands.execute(name, input)
    },
  })
  // Mutating bootstrap RPCs (BF-2): a black-box client (workbench UI,
  // E2E harness) seeds its workspace, agents, channels and threads over
  // authenticated HTTP before any collaboration flow starts. Every call
  // dispatches through the store orchestrator, so all invariants
  // (Channel.leadAgentId NOT NULL + membership, sequence monotonicity)
  // are enforced by the same commands the repos use; Bearer auth gates
  // the whole /api surface, and single-user local-first (Red Line #7)
  // means the daemon owner IS the authorized actor.
  ctx.rpc.register({
    method: "workspace.create",
    inputSchema: z.object({
      name: z.string().min(1),
      rootPath: z.string().min(1),
    }),
    handler: async (params: unknown) =>
      store.workspaces.create(params as { name: string; rootPath: string }),
  })
  ctx.rpc.register({
    method: "workspace.delete",
    inputSchema: z.object({ workspaceId: z.string().min(1) }),
    handler: async (params: unknown) =>
      store.workspaces.delete((params as { workspaceId: string }).workspaceId),
  })
  ctx.rpc.register({
    method: "workspace.update",
    inputSchema: z
      .object({
        id: z.string().min(1),
        name: z.string().trim().min(1),
      })
      .strict(),
    handler: async (params: unknown) => {
      const { id, name } = params as { id: string; name: string }
      return store.workspaces.update(id, { name })
    },
  })
  ctx.rpc.register({
    method: "agent.create",
    inputSchema: AgentCreateSchema,
    handler: async (params) =>
      store.agents.create(params as z.infer<typeof AgentCreateSchema>),
  })
  ctx.rpc.register({
    method: "agent.update",
    inputSchema: AgentPatchSchema.extend({ agentId: z.string().min(1) }),
    handler: async (params) => {
      const { agentId, ...patch } = params as z.infer<
        typeof AgentPatchSchema
      > & { agentId: string }
      return store.agents.update(agentId, patch)
    },
  })
  ctx.rpc.register({
    method: "agent.setPinned",
    inputSchema: AgentSetPinnedInputSchema,
    handler: (params) => {
      const { agentId, pinned } = params as z.infer<
        typeof AgentSetPinnedInputSchema
      >
      return store.agents.setPinned(agentId, pinned)
    },
  })
  function openBotHome(
    agentId: string,
    newChat?: { title?: string },
  ): BotHomeResult {
    const agent = store.agents.get(agentId)
    if (agent?.kind !== "role" || agent.archivedAt) {
      throw new Error("Bot Home requires an active Bot")
    }
    const rootPath = path.join(opts.homeDir, "bots", agent.id)
    mkdirSync(rootPath, { recursive: true, mode: 0o700 })
    const home = store.agents.openHome(agent.id, rootPath, newChat)
    void botFiles.refresh(agent.id)
    return home
  }
  ctx.rpc.register({
    method: "bot.openHome",
    inputSchema: BotOpenHomeInputSchema,
    handler: (params) =>
      openBotHome((params as z.infer<typeof BotOpenHomeInputSchema>).agentId),
  })
  ctx.rpc.register({
    method: "bot.newChat",
    inputSchema: BotNewChatInputSchema,
    handler: (params) => {
      const { agentId, title } = params as z.infer<typeof BotNewChatInputSchema>
      return openBotHome(agentId, { title })
    },
  })
  ctx.rpc.register({
    method: "agent.unarchive",
    inputSchema: z.object({ agentId: z.string().min(1) }),
    handler: async (params) =>
      store.agents.unarchive((params as { agentId: string }).agentId),
  })
  ctx.rpc.register({
    method: "agent.archive",
    inputSchema: z.object({ agentId: z.string().min(1) }),
    handler: async (params: unknown) =>
      store.agents.archive((params as { agentId: string }).agentId),
  })
  ctx.rpc.register({
    method: "agent.remove",
    inputSchema: z.object({ agentId: z.string().min(1) }),
    handler: async (params: unknown) =>
      store.agents.remove((params as { agentId: string }).agentId),
  })
  ctx.rpc.register({
    method: "channel.create",
    inputSchema: z
      .object({
        origin: ThreadOriginSchema.optional(),
        workspaceId: z.string().min(1),
        kind: z.enum(["dm", "channel"]),
        name: z.string().min(1),
        leadAgentId: z.string().min(1),
        memberAgentIds: z.array(z.string().min(1)).min(1),
        maxAutoHops: z.number().int().min(0).optional(),
      })
      .refine((input) => input.memberAgentIds.includes(input.leadAgentId), {
        message: "leadAgentId must be a member of memberAgentIds",
      }),
    handler: (params) => {
      const input = params as Parameters<typeof store.channels.create>[0]
      return store.channels.create({
        ...input,
        maxAutoHops: input.maxAutoHops ?? currentSettings.maxAutoHops,
      })
    },
  })
  ctx.rpc.register({
    method: "channel.rename",
    inputSchema: z.object({
      channelId: z.string().min(1),
      name: z.string().trim().min(1),
    }),
    handler: async (params: unknown) => {
      const { channelId, name } = params as { channelId: string; name: string }
      return store.channels.rename(channelId, name)
    },
  })
  ctx.rpc.register({
    method: "channel.delete",
    inputSchema: z.object({ channelId: z.string().min(1) }),
    handler: async (params: unknown) =>
      store.channels.delete((params as { channelId: string }).channelId),
  })
  ctx.rpc.register({
    method: "channel.addMember",
    inputSchema: z.object({
      channelId: z.string().min(1),
      agentId: z.string().min(1),
    }),
    handler: async (params: unknown) => {
      const { channelId, agentId } = params as {
        channelId: string
        agentId: string
      }
      return store.channels.addMember(channelId, agentId)
    },
  })
  ctx.rpc.register({
    method: "channel.removeMember",
    inputSchema: z.object({
      channelId: z.string().min(1),
      agentId: z.string().min(1),
    }),
    handler: async (params: unknown) => {
      const { channelId, agentId } = params as {
        channelId: string
        agentId: string
      }
      return store.channels.removeMember(channelId, agentId)
    },
  })
  ctx.rpc.register({
    method: "channel.reassignLead",
    inputSchema: z.object({
      channelId: z.string().min(1),
      leadAgentId: z.string().min(1),
    }),
    handler: async (params: unknown) => {
      const { channelId, leadAgentId } = params as {
        channelId: string
        leadAgentId: string
      }
      return store.channels.reassignLead(channelId, leadAgentId)
    },
  })
  ctx.rpc.register({
    method: "thread.delete",
    inputSchema: z.object({ threadId: z.string().min(1) }),
    handler: async (params: unknown) => {
      const { threadId } = params as { threadId: string }
      const host = ctx as HostContext & {
        acp?: { disposeThread(id: string): Promise<void> }
        worktree?: {
          waitForProvisioning(threadIds: string[]): Promise<void>
          removeWorktree(
            id: string,
            options: { orphanOnly: true },
          ): Promise<void>
        }
      }
      const plan = store.orchestrator.beginThreadDeletion(threadId)
      let result: ReturnType<typeof store.threads.delete>
      try {
        // Stop covers the channel ledger and managed delegation. Ordinary
        // forks and completed-but-held descendants need an explicit visit.
        if (ctx.rpc.has("channels.stopThread")) {
          for (const id of plan.ids)
            await ctx.rpc.dispatch("channels.stopThread", { threadId: id })
        }
        if (host.acp)
          await Promise.all(plan.ids.map((id) => host.acp?.disposeThread(id)))
        await host.worktree?.waitForProvisioning(plan.ids)
        result = store.threads.delete(threadId)
      } finally {
        plan.release()
      }

      const retainedWorktreeIds: string[] = []
      for (const id of result.worktreeIds) {
        if (!host.worktree || !plan.eligible.has(id)) {
          retainedWorktreeIds.push(id)
          continue
        }
        try {
          await host.worktree.removeWorktree(id, { orphanOnly: true })
        } catch (error) {
          retainedWorktreeIds.push(id)
          logger(`Retained worktree ${id} for review`, error)
        }
      }
      return { ...result, retainedWorktreeIds }
    },
  })
  ctx.rpc.register({
    method: "thread.create",
    inputSchema: z.object({
      origin: ThreadOriginSchema.optional(),
      channelId: z.string().min(1),
      workspaceId: z.string().min(1),
      title: z.string().optional(),
      activeAgentProfileId: z.string().min(1).optional(),
      permissionPolicyCeiling: PermissionPolicySchema.optional(),
      repoPath: z.string().min(1).optional(),
      originCwd: z.string().min(1).optional(),
    }),
    handler: async (params: unknown) => store.threads.create(params as never),
  })

  for (const entity of ["channel", "thread"] as const) {
    const idField = `${entity}Id`
    for (const [action, field, schema] of [
      ["setPinned", "pinned", z.boolean()],
      ["setArchived", "archived", z.boolean()],
      ["markRead", "lastReadSeq", z.number().int().nonnegative()],
      ["rename", "title", z.string().trim().min(1)],
    ] as const) {
      if (entity === "channel" && action === "rename") continue
      ctx.rpc.register({
        method: `${entity}.${action}`,
        inputSchema: z.object({
          [idField]: z.string().min(1),
          [field]: schema,
        }),
        handler: async (params) => {
          const input = params as Record<string, string>
          return store.orchestrator.dispatch({
            type: "conversation.organize",
            entity,
            id: input[idField],
            [field]: input[field],
          }).value
        },
      })
    }
  }
  const unsubscribeEvents = store.events.subscribe((event) => {
    hub.publish(toEnvelope(event))
    botFiles.onEvent(event)
  })
  // Node removes upgraded sockets from the HTTP server's connection
  // map, so `server.closeAllConnections()` cannot reach them — the
  // daemon tracks every upgrade itself and destroys them on stop, or
  // a still-open plugin WS client (e.g. an attached PTY) would block
  // `server.close()` forever.
  const upgradedSockets = new Set<import("node:stream").Duplex>()

  const router = new RpcRouter(ctx.rpc, logger)
  const server: HttpServer = createServer((req, res) => {
    if (stopping) return sendJson(res, 503, { error: "Daemon stopping" })
    const upload = req.method !== "GET" && req.url?.split("?")[0] !== "/api/rpc"
    if (upload) activeUploads++
    const request = handleRequest(req, res).catch((error) => {
      logger("request handler crashed", error)
      if (!res.headersSent) {
        sendJson(res, 500, { error: "internal error" })
      }
    })
    resources.requests.add(request)
    void request.finally(() => {
      resources.requests.delete(request)
      if (upload) activeUploads--
    })
  })
  server.on("upgrade", (req, socket, head) => {
    if (stopping) return socket.destroy()
    handleUpgrade(req, socket, head).catch((error) => {
      logger("upgrade handler crashed", error)
      socket.destroy()
    })
  })

  function applyCorsHeaders(
    req: IncomingMessage,
    res: ServerResponse,
  ): boolean {
    const origin = req.headers.origin
    if (
      typeof origin === "string" &&
      origin !== "*" &&
      allowedOrigins.has(origin)
    ) {
      res.setHeader("access-control-allow-origin", origin)
      res.setHeader("access-control-allow-credentials", "true")
      res.setHeader("vary", "Origin")
      return true
    }
    return false
  }

  function ensureAuthCookie(
    req: IncomingMessage,
    res: ServerResponse,
    expectedToken: string,
  ): void {
    const presented = cookieToken(req)
    if (presented === null || !constantTimeEquals(presented, expectedToken)) {
      res.setHeader("set-cookie", authCookieValue(expectedToken))
    }
  }

  async function handleRequest(
    req: IncomingMessage,
    res: ServerResponse,
  ): Promise<void> {
    const url = new URL(req.url ?? "/", "http://localhost")
    // Bearer auth gates 100% of the API surface (all `/api/*`) plus every
    // plugin-registered `ctx.http` route, wherever it lives. Static UI
    // assets from `staticDir` (non-API, non-plugin GETs) serve
    // unauthenticated so browser `<script>`/`<link>` subresources — which
    // never carry an Authorization header — load from a `/?token=` page.
    const isApi =
      url.pathname.startsWith("/api/") ||
      url.pathname === "/healthz" ||
      url.pathname === "/ws"
    const isPluginRoute = ctx.http.has(req.method ?? "GET", url.pathname)
    const originAllowed = applyCorsHeaders(req, res)
    if (req.method === "OPTIONS" && (isApi || isPluginRoute)) {
      if (originAllowed) {
        res.setHeader("access-control-allow-methods", "GET, POST, OPTIONS")
        res.setHeader(
          "access-control-allow-headers",
          "Authorization, Content-Type",
        )
        res.setHeader("access-control-max-age", "600")
        res.writeHead(204)
        res.end()
        return
      }
      sendJson(res, 403, { error: "origin not allowed" })
      return
    }
    if (req.method === "POST" && url.pathname === "/api/collab") {
      if (req.headers.origin && !originAllowed)
        return sendJson(res, 403, { error: "origin not allowed" })
      return handleCollab(req, res)
    }
    if (isApi || isPluginRoute) {
      if (!isAuthorized(req, token)) {
        sendJson(res, 401, { error: "unauthorized" })
        return
      }
      // Mint or refresh the session cookie on authorized requests so
      // plugin-served browser pages and same-origin image tags keep
      // working after a token rotation or `/?token=` entry navigation.
      ensureAuthCookie(req, res, token)
    }
    if (
      req.method === "GET" &&
      (url.pathname === "/api/health" || url.pathname === "/healthz")
    )
      return sendJson(res, ready ? 200 : 503, health(false))
    if (url.pathname === "/api/rpc" && req.method === "POST") {
      let body: string
      try {
        body = (await readBody(req, RPC_BODY_LIMIT)).toString("utf8")
      } catch (error) {
        if (error instanceof PayloadTooLargeError) {
          sendJson(res, 413, { error: error.message })
          return
        }
        throw error
      }
      try {
        if (stopping) return sendJson(res, 503, { error: "Daemon stopping" })
        const response = await router.handle(body)
        sendJson(res, 200, response)
      } catch (error) {
        if (error instanceof RpcBadRequestError) {
          sendJson(res, error.status, { error: error.message })
          return
        }
        throw error
      }
      return
    }
    if (url.pathname === "/api/attachments" && req.method === "POST") {
      await handleAttachment(req, res, url)
      return
    }
    if (url.pathname === "/api/avatars" && req.method === "POST") {
      await handleAvatarUpload(req, res)
      return
    }
    if (url.pathname.startsWith(AVATAR_PATH_PREFIX) && req.method === "GET") {
      await handleAvatarGet(res, url)
      return
    }
    if (req.method === "GET") {
      const match = /^\/api\/artifacts\/([^/]+)\/content$/.exec(url.pathname)
      if (match) {
        let id: string
        try {
          id = decodeURIComponent(match[1])
        } catch {
          return sendJson(res, 400, { error: "invalid artifact id" })
        }
        const artifact = store.artifacts.get(id)
        if (!artifact)
          return sendJson(res, 404, { error: "artifact not found" })
        const file = localPath(artifact.uri)
        if (!file)
          return sendJson(res, 404, { error: "artifact has no local file" })
        return serveMedia(
          res,
          file,
          artifactType(file, artifact.metadata),
          attachmentLimit,
          3600,
        )
      }
      if (url.pathname === "/api/local-image") {
        const rawPath = url.searchParams.get("path")?.trim()
        const file = rawPath && !rawPath.includes("\0") && localPath(rawPath)
        if (!file) return sendJson(res, 400, { error: "invalid image path" })
        const type = rasterTypes.get(path.extname(file).toLowerCase())
        if (!type)
          return sendJson(res, 403, { error: "unsupported image type" })
        return serveMedia(res, file, type, attachmentLimit, 300)
      }
    }
    if (url.pathname === "/api/events" || url.pathname === "/ws") {
      sendJson(res, 426, { error: "websocket upgrade required" })
      return
    }
    const handler = ctx.http.lookup(req.method ?? "GET", url.pathname)
    if (handler !== undefined) {
      authenticatedRequests.add(req)
      try {
        const response = await handler(req)
        await sendPluginResponse(req, res, response)
      } finally {
        authenticatedRequests.delete(req)
      }
      return
    }
    if (req.method === "GET") {
      if (isAuthorized(req, token)) {
        ensureAuthCookie(req, res, token)
      }
      if (await serveStatic(url.pathname, res)) {
        return
      }
    }
    sendJson(res, 404, { error: "not found" })
  }

  const collabSecret = randomBytes(32)
  function mintCollabToken({
    threadId,
    agentProfileId,
    isSubagent,
    handleId,
  }: {
    threadId: string
    agentProfileId: string
    isSubagent: boolean
    handleId: string
  }) {
    return (
      "heph_collab_v2." +
      createHmac("sha256", collabSecret)
        .update(
          JSON.stringify([threadId, agentProfileId, isSubagent, handleId]),
        )
        .digest("hex")
    )
  }
  async function handleCollab(req: IncomingMessage, res: ServerResponse) {
    try {
      const body = JSON.parse(
        (await readBody(req, RPC_BODY_LIMIT)).toString("utf8"),
      )
      const { threadId, agentProfileId, isSubagent, handleId, tool, params } =
        body ?? {}
      const session = { threadId, agentProfileId, isSubagent, handleId }
      if (
        typeof threadId !== "string" ||
        typeof agentProfileId !== "string" ||
        typeof isSubagent !== "boolean" ||
        typeof handleId !== "string" ||
        !handleId ||
        !constantTimeEquals(
          req.headers.authorization ?? "",
          `Bearer ${mintCollabToken(session)}`,
        )
      )
        return sendJson(res, 401, { error: "unauthorized" })
      const result =
        body.method === "collab.listTools"
          ? await ctx.rpc.dispatch("collab.listTools", session)
          : await ctx.rpc.dispatch("collab.invoke", {
              tool,
              ...session,
              params,
            })
      sendJson(res, 200, { result: result ?? null })
    } catch (error) {
      if (error instanceof PayloadTooLargeError)
        return sendJson(res, 413, { error: error.message })
      sendJson(res, 400, {
        error: {
          message: error instanceof Error ? error.message : String(error),
        },
      })
    }
  }
  async function handleAttachment(
    req: IncomingMessage,
    res: ServerResponse,
    url: URL,
  ): Promise<void> {
    const contentType = req.headers["content-type"] ?? ""
    let body: Buffer
    try {
      body = await readBody(req, attachmentLimit)
    } catch (error) {
      if (error instanceof PayloadTooLargeError) {
        sendJson(res, 413, { error: error.message })
        return
      }
      throw error
    }
    let filename: string | null = null
    let mimeType = normalizeMimeType(contentType)
    let data = body
    const fields: Record<string, string> = Object.create(null)
    for (const key of ["workspaceId", "threadId", "kind", "label"]) {
      const value = url.searchParams.get(key)
      if (value !== null) {
        fields[key] = value
      }
    }
    if (contentType.toLowerCase().startsWith("multipart/form-data")) {
      const parsed = await uploadForm(body, contentType)
      if (!parsed)
        return sendJson(res, 400, { error: "invalid multipart upload" })
      Object.assign(fields, parsed.fields)
      filename = parsed.filename
      mimeType = normalizeMimeType(parsed.contentType)
      data = parsed.data
    }
    for (const key of ["workspaceId", "threadId", "kind", "label"]) {
      if (!fields[key]) {
        sendJson(res, 400, { error: `missing "${key}"` })
        return
      }
    }
    const dir = path.join(opts.homeDir, "attachments")
    const name = `${randomBytes(16).toString("hex")}${safeExtension(filename)}`
    const filePath = path.join(dir, name)
    await writeFileAtomic(filePath, data)
    let artifact: ReturnType<typeof ctx.artifacts.attach>
    try {
      artifact = ctx.artifacts.attach({
        workspaceId: fields.workspaceId,
        threadId: fields.threadId,
        kind: fields.kind,
        label: fields.label,
        uri: pathToFileURL(filePath).href,
        metadata: {
          size: data.length,
          filename,
          ...(fields.kind === "image" && mimeType?.startsWith("image/")
            ? { mimeType }
            : {}),
        },
      })
    } catch (error) {
      await rm(filePath, { force: true })
      throw error
    }
    sendJson(res, 201, artifact)
  }

  async function handleAvatarUpload(
    req: IncomingMessage,
    res: ServerResponse,
  ): Promise<void> {
    const rawContentType = req.headers["content-type"] ?? ""
    const isMultipart = rawContentType
      .toLowerCase()
      .startsWith("multipart/form-data")
    const readLimit = isMultipart
      ? AVATAR_MAX_BYTES + MULTIPART_OVERHEAD_LIMIT
      : AVATAR_MAX_BYTES
    let body: Buffer
    try {
      body = await readBody(req, readLimit)
    } catch (error) {
      if (error instanceof PayloadTooLargeError) {
        sendJson(res, 413, { error: error.message })
        return
      }
      throw error
    }
    let mimeType: string | null
    let data: Buffer
    if (isMultipart) {
      const parsed = await uploadForm(body, rawContentType)
      if (!parsed) return sendJson(res, 400, { error: "missing avatar file" })
      mimeType = normalizeMimeType(parsed.contentType)
      data = parsed.data
    } else {
      mimeType = normalizeMimeType(rawContentType)
      data = body
    }
    try {
      const stored = await saveAvatar(opts.homeDir, mimeType, data)
      sendJson(res, 201, stored)
    } catch (error) {
      if (error instanceof AvatarError) {
        sendJson(res, error.status, { error: error.message })
        return
      }
      throw error
    }
  }

  async function handleAvatarGet(res: ServerResponse, url: URL): Promise<void> {
    const rawId = url.pathname.slice(AVATAR_PATH_PREFIX.length)
    try {
      const avatar = await loadAvatar(opts.homeDir, rawId)
      if (avatar === null) {
        sendJson(res, 404, { error: "avatar not found" })
        return
      }
      res.writeHead(200, {
        "content-type": avatar.mimeType,
        "content-length": String(avatar.data.length),
        ...AVATAR_SECURITY_HEADERS,
      })
      res.end(avatar.data)
    } catch (error) {
      if (error instanceof AvatarError) {
        sendJson(res, error.status, { error: error.message })
        return
      }
      throw error
    }
  }

  async function serveStatic(pathname: string, res: ServerResponse) {
    if (opts.staticDir === undefined) {
      return false
    }
    const root = path.resolve(opts.staticDir)
    const target = path.resolve(root, `.${pathname}`)
    if (target !== root && !target.startsWith(`${root}${path.sep}`)) {
      sendJson(res, 403, { error: "forbidden" })
      return true
    }
    const candidates = [target, path.join(target, "index.html")]
    for (const candidate of candidates) {
      let data: Buffer
      try {
        data = await readVerifiedRegularFile(
          root,
          path.relative(root, candidate),
          Number.MAX_SAFE_INTEGER,
        )
      } catch {
        continue
      }
      const ext = path.extname(candidate).toLowerCase()
      const headers: Record<string, string> = {
        "content-type": mime.contentType(ext) || "application/octet-stream",
      }
      headers["x-content-type-options"] = "nosniff"
      if (ext === ".svg") headers["content-security-policy"] = "sandbox"
      if (ext === ".html") {
        headers["cache-control"] = "no-store"
      }
      res.writeHead(200, headers)
      res.end(data)
      return true
    }
    return false
  }

  async function handleUpgrade(
    req: IncomingMessage,
    socket: import("node:stream").Duplex,
    head: Buffer,
  ): Promise<void> {
    const url = new URL(req.url ?? "/", "http://localhost")
    const auth = verifyUpgradeAuth(req, token)
    if (!auth.ok) {
      rejectUnauthorizedUpgrade(socket)
      return
    }
    upgradedSockets.add(socket)
    socket.on("close", () => {
      upgradedSockets.delete(socket)
    })
    if (url.pathname === "/api/events" || url.pathname === "/ws") {
      wss.handleUpgrade(req, socket, head, (ws) => {
        hub.add(ws)
      })
      return
    }
    const handler = ctx.http.lookupWs(url.pathname)
    if (handler !== undefined) {
      handler(req, socket, head)
      return
    }
    socket.write("HTTP/1.1 404 Not Found\r\nConnection: close\r\n\r\n")
    socket.destroy()
  }

  const wss = new WebSocketServer({
    noServer: true,
    handleProtocols: (protocols) => {
      for (const protocol of protocols) {
        if (constantTimeEquals(protocol, token)) {
          return protocol
        }
      }
      return false
    },
  })

  await new Promise<void>((resolve, reject) => {
    server.once("error", reject)
    server.listen(opts.port ?? 0, host, () => {
      server.off("error", reject)
      resolve()
    })
  })
  const address = server.address()
  const port =
    typeof address === "object" && address !== null
      ? address.port
      : (opts.port ?? 0)
  // Keep wildcard binds distinct from the local URL used by plugins.
  // Desktop only manages a daemon actually bound to loopback.
  const bindHost =
    host.includes(":") && !host.startsWith("[")
      ? `[${host}]`
      : host || "0.0.0.0"
  const url = `http://${bindHost}:${port}`
  const bridgeHost =
    bindHost === "0.0.0.0"
      ? "127.0.0.1"
      : bindHost === "[::]"
        ? "[::1]"
        : bindHost
  ctx.daemonEndpoint = {
    daemonUrl: `http://${bridgeHost}:${port}`,
    daemonToken: token,
    mintCollabToken,
  }
  try {
    resources.lock.updateAddress(port, url)
    await ctx.start()
    store.orchestrator.replayPending(store.outbox.listPending())
    if (opts.token === undefined) {
      await writeFileAtomic(
        path.join(opts.homeDir, "daemon.json"),
        JSON.stringify({
          url: ctx.daemonEndpoint.daemonUrl,
          port,
          pid: process.pid,
          daemonInstanceId,
        }),
      )
    }
  } catch (error) {
    await closeTransport()
    throw error
  }

  ready = true
  botCheckIns.start()
  scheduleMaintenance()
  let stopPromise: Promise<void> | null = null
  function stop(): Promise<void> {
    if (!stopping) stopAdmission()
    stopPromise ??= Promise.resolve().then(shutdown)
    return stopPromise
  }
  async function shutdown(): Promise<void> {
    try {
      await closeTransport()
    } finally {
      await cleanup()
    }
  }
  async function closeTransport() {
    await botCheckIns.stop()
    hub.close()
    for (const socket of upgradedSockets) {
      socket.destroy()
    }
    server.closeAllConnections()
    await new Promise<void>((resolve) => {
      server.close(() => {
        resolve()
      })
    })
    unsubscribeEvents()
    await botFiles.flush()
  }

  return {
    url,
    port,
    token,
    ctx,
    store,
    stop,
  }
}
