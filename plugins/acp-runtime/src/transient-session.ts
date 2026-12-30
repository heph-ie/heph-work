import type { ActiveSession, ClientConnection } from "@agentclientprotocol/sdk"
import {
  cloneSessionMeta,
  closeAcpTransport,
  createAcpApp,
  extractSessionMetaFromNewSession,
  isRecord,
  parseConfigOptions,
  spawnAcpConnection,
} from "./acp-client.js"
import type { AcpSessionMeta } from "./contract.js"
import type { ResolvedPreset } from "./presets.js"

interface TransientOptions {
  preset: ResolvedPreset
  cwd: string
  modelId?: string
  timeoutMs: number
  signal?: AbortSignal
  activeProbes?: Set<() => Promise<void>>
}

export interface TransientSession {
  connection: ClientConnection
  session: ActiveSession
  meta: AcpSessionMeta
}

/** Probe model-dependent options via the modern API, falling back to legacy agents. */
async function selectModel(
  { connection, session, meta }: TransientSession,
  modelId: string,
): Promise<AcpSessionMeta> {
  const sessionId = session.sessionId
  const option = meta.configOptions.find(
    (o) => o.category === "model" || o.id === "model",
  )
  const legacy = () =>
    connection.agent.request("session/set_model", { sessionId, modelId })
  try {
    const result: unknown = option
      ? await connection.agent
          .request("session/set_config_option", {
            sessionId,
            configId: option.id,
            value: modelId,
          })
          .catch(legacy)
      : await legacy()
    const configOptions =
      isRecord(result) && Array.isArray(result.configOptions)
        ? parseConfigOptions(result.configOptions)
        : meta.configOptions.map((o) =>
            o === option ? { ...o, currentValue: modelId } : o,
          )
    return {
      ...meta,
      configOptions,
      models:
        meta.models || !option
          ? {
              currentModelId: modelId,
              availableModels: meta.models?.availableModels ?? [],
            }
          : null,
    }
  } catch {
    // Model selection is best-effort. Preserve the agent's default options.
    return meta
  }
}

/** One unpooled ACP connection. With no permission target, every request is cancelled. */
export async function runTransientSession<T>(
  opts: TransientOptions,
  run: (ctx: TransientSession) => Promise<T>,
): Promise<T> {
  opts.signal?.throwIfAborted()
  const timeout = AbortSignal.timeout(opts.timeoutMs)
  const { child, connection } = spawnAcpConnection(
    createAcpApp({}),
    opts.preset,
    opts.cwd,
  )
  const close = () => closeAcpTransport(child, connection)
  opts.activeProbes?.add(close)
  const signal = opts.signal ? AbortSignal.any([timeout, opts.signal]) : timeout
  const cancelled = Promise.withResolvers<never>()
  let sessionId: string | undefined
  const onAbort = () => {
    cancelled.reject(
      timeout.aborted
        ? new Error(`ACP session timed out after ${opts.timeoutMs}ms`)
        : signal.reason,
    )
    if (sessionId)
      connection.agent.notify("session/cancel", { sessionId }).catch(() => {})
  }
  signal.addEventListener("abort", onAbort, { once: true })
  if (signal.aborted) onAbort()
  try {
    const task = (async () => {
      signal.throwIfAborted()
      await connection.agent.request("initialize", {
        protocolVersion: 1,
        clientCapabilities: {
          fs: { readTextFile: false, writeTextFile: false },
          terminal: false,
        },
      })
      signal.throwIfAborted()
      const session = await connection.agent
        .buildSession({ cwd: opts.cwd, mcpServers: [] })
        .start()
      signal.throwIfAborted()
      sessionId = session.sessionId
      let meta = extractSessionMetaFromNewSession(
        opts.preset.presetId,
        session.newSessionResponse,
        undefined,
        session.sessionId,
      )
      if (opts.modelId !== undefined) {
        meta = await selectModel({ connection, session, meta }, opts.modelId)
      }
      signal.throwIfAborted()
      return run({ connection, session, meta })
    })()
    return await Promise.race([
      task,
      cancelled.promise,
      connection.closed.then(() => {
        throw new Error("Transient ACP transport closed")
      }),
    ])
  } finally {
    signal.removeEventListener("abort", onAbort)
    try {
      await close()
    } finally {
      opts.activeProbes?.delete(close)
    }
  }
}

export function probeTransientAcpSession(
  opts: TransientOptions,
): Promise<AcpSessionMeta> {
  return runTransientSession(opts, async ({ meta }) => cloneSessionMeta(meta))
}

// Never send provider exception text (which can include argv, paths or
// credentials) across the RPC boundary.
export function probeFailure(error: unknown) {
  const message = error instanceof Error ? error.message : ""
  return {
    available: false as const,
    error: /^ACP session timed out after [0-9]+ms$/.test(message)
      ? "ACP options probe timed out"
      : message === "Transient ACP transport closed"
        ? "ACP connection closed during options probe"
        : "ACP options handshake failed",
  }
}
