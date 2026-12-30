import { randomBytes } from "node:crypto"
import { once } from "node:events"
import { chmod, mkdtemp, rm, writeFile } from "node:fs/promises"
import { createServer, type Socket } from "node:net"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { GitError, parseGitRemote, runGit } from "@heph/node-kit"
import type {
  GitCredentialProvider,
  GitCredentialRequest,
  GitTransport,
} from "@heph/plugin-sdk/host"
import type { GitTransportCode } from "@heph/protocol"

type Options = Parameters<GitTransport["run"]>[2]

export class GitTransportError extends Error {
  constructor(readonly code: GitTransportCode) {
    super(code)
  }
}

// Git appends the verb to this helper's command line. Never forward store/erase
// payloads (which can contain a plaintext password) to the daemon.
const helperSource = `
if (process.argv[2] === "get") {
  const input = require("node:fs").readFileSync(0, "utf8")
  const socket = require("node:net").connect(process.env.HEPH_GIT_SOCKET)
  socket.on("error", () => { process.exitCode = 1 })
  socket.setTimeout(5000, () => socket.destroy())
  socket.pipe(process.stdout)
  socket.end(JSON.stringify([process.env.HEPH_GIT_OPERATION, input]))
}
`

function matches(
  input: string,
  request: GitCredentialRequest,
  username: string,
) {
  const fields = new Map<string, string>()
  for (const line of input.split(/\r?\n/)) {
    if (!line) break
    const pos = line.indexOf("=")
    if (pos < 1) return false
    const key = line.slice(0, pos)
    if (key.endsWith("[]")) continue
    if (fields.has(key)) return false
    fields.set(key, line.slice(pos + 1))
  }
  const host = request.host + (request.port ? `:${request.port}` : "")
  return (
    fields.get("protocol") === "https" &&
    fields.get("host") === host &&
    fields.get("path") === request.path &&
    (!fields.has("username") || fields.get("username") === username)
  )
}

function quote(path: string) {
  return `'${path.replaceAll("'", "'\\''")}'`
}

async function withBroker(
  request: GitCredentialRequest,
  username: string,
  secret: string,
  run: (
    helper: string,
    env: Record<string, string>,
  ) => ReturnType<GitTransport["run"]>,
) {
  const token = randomBytes(32).toString("hex")
  const clients = new Set<Socket>()
  let used = false
  const server = createServer({ allowHalfOpen: true }, (socket) => {
    clients.add(socket)
    socket.on("close", () => clients.delete(socket))
    socket.on("error", () => socket.destroy())
    socket.setTimeout(5_000, () => socket.destroy())
    let data = ""
    socket.setEncoding("utf8")
    socket.on("data", (chunk) => {
      data += chunk
      if (data.length > 16_384) socket.destroy()
    })
    socket.on("end", () => {
      try {
        const packet: unknown = JSON.parse(data)
        if (
          !used &&
          !request.signal.aborted &&
          Array.isArray(packet) &&
          packet[0] === token &&
          typeof packet[1] === "string" &&
          matches(packet[1], request, username)
        ) {
          used = true
          socket.write(`username=${username}\npassword=${secret}\n\n`)
        }
      } catch {
        // Malformed requests are denied without reflecting any input.
      } finally {
        socket.end()
      }
    })
  })
  // Keep POSIX socket paths below sockaddr_un.sun_path on macOS/Linux.
  const windows = process.platform === "win32"
  const dir = await mkdtemp(join(windows ? tmpdir() : "/tmp", "heph-git-"))
  try {
    await chmod(dir, 0o700)
    const helper = join(dir, "helper.cjs")
    await writeFile(helper, helperSource, { mode: 0o600, flag: "wx" })
    const endpoint = windows
      ? `\\\\.\\pipe\\heph-git-${randomBytes(24).toString("hex")}`
      : join(dir, "broker.sock")
    server.listen(endpoint)
    await once(server, "listening")
    request.signal.throwIfAborted()
    return await run(`!${quote(process.execPath)} ${quote(helper)}`, {
      HEPH_GIT_SOCKET: endpoint,
      HEPH_GIT_OPERATION: token,
    })
  } finally {
    used = true
    for (const socket of clients) socket.destroy()
    if (server.listening)
      await new Promise<void>((resolve) => server.close(() => resolve()))
    await rm(dir, { recursive: true, force: true })
  }
}

async function configuration(cwd: string, args: string[], signal: AbortSignal) {
  try {
    const { stdout } = await runGit(cwd, ["config", "-z", ...args], {
      rawMachineOutput: true,
      signal,
    })
    return stdout.slice(0, -1)
  } catch (error) {
    if (error instanceof GitError && error.exitCode === 1) return undefined
    throw error
  }
}

// Compare the actual Git destination (including pushInsteadOf) with the
// configured one before resolving an account. A single lease cannot cover
// multiple endpoints or a rewrite to an unexpected host.
async function endpointFor(cwd: string, options: Options, signal: AbortSignal) {
  const { operation, remote, url } = options
  const push = operation === "push"
  let raw: string | undefined
  let args: string[]
  if (url) {
    raw = url
    args = ["ls-remote", "--get-url", "--", url]
  } else {
    if (!remote || remote.startsWith("-") || /[\r\n\0]/.test(remote))
      throw new GitTransportError("INVALID_REMOTE")
    const value = (field: string) =>
      configuration(cwd, ["--get-all", `remote.${remote}.${field}`], signal)
    raw = (push ? await value("pushurl") : undefined) ?? (await value("url"))
    args = [
      "remote",
      "get-url",
      ...(push ? ["--push"] : []),
      "--all",
      "--",
      remote,
    ]
  }
  const identity = raw && parseGitRemote(raw)
  if (!identity || identity.hasCredentials)
    throw new GitTransportError("INVALID_REMOTE")
  const { stdout } = await runGit(cwd, args, { rawMachineOutput: true, signal })
  if (stdout.replace(/\n$/, "") !== raw)
    throw new GitTransportError("REMOTE_REWRITTEN")
  return identity
}

// Providers may perform asynchronous keychain access and cannot be relied
// upon to implement cancellation. Detach late resolutions on abort.
async function bounded<T>(resolve: () => Promise<T>, signal: AbortSignal) {
  let abort: () => void = () => {}
  try {
    signal.throwIfAborted()
    const pending = resolve()
    pending.catch(() => {})
    return await Promise.race([
      pending,
      new Promise<never>((_, reject) => {
        abort = () => reject(new GitTransportError("SECRET_UNAVAILABLE"))
        signal.addEventListener("abort", abort, { once: true })
        if (signal.aborted) abort()
      }),
    ])
  } catch {
    throw new GitTransportError("SECRET_UNAVAILABLE")
  } finally {
    signal.removeEventListener("abort", abort)
  }
}

export class GitTransportService implements GitTransport {
  constructor(
    private readonly registry: Pick<GitCredentialProvider, "resolve">,
  ) {}

  async run(cwd: string, args: string[], options: Options) {
    const timeout = AbortSignal.timeout(options.timeoutMs ?? 120_000)
    const signal = options.signal
      ? AbortSignal.any([options.signal, timeout])
      : timeout
    try {
      signal.throwIfAborted()
      const { operation, workspaceId, accountId } = options
      const target = options.url ?? options.remote
      const sep = args.indexOf("--")
      if (
        !target ||
        args[0] !== operation ||
        sep < 1 ||
        args[sep + 1] !== target
      )
        throw new GitTransportError("INVALID_REMOTE")
      const endpoint = await endpointFor(cwd, options, signal)
      const env = { GIT_TERMINAL_PROMPT: "0" }
      const fallback = () =>
        runGit(cwd, args, { signal, env, suppressOutput: true })
      if (endpoint.protocol !== "https") return await fallback()
      const request: GitCredentialRequest = Object.freeze({
        operation,
        workspaceId,
        accountId,
        signal,
        protocol: "https",
        host: endpoint.host,
        port: endpoint.port ?? undefined,
        path: endpoint.path,
      })
      const match = await bounded(() => this.registry.resolve(request), signal)
      if (match.kind === "none") return await fallback()
      if (match.kind === "error") throw new GitTransportError(match.code)
      if (accountId && accountId !== match.lease.accountId)
        throw new GitTransportError("ACCOUNT_MISSING")
      const header = await configuration(
        cwd,
        ["--get-urlmatch", "http.extraHeader", endpoint.url],
        signal,
      )
      if (header) throw new GitTransportError("AUTH_INVALID")
      const username = match.lease.username
      const secret = await bounded(() => match.lease.readSecret(), signal)
      if (
        ![username, secret].every(
          (value) =>
            typeof value === "string" && value && !/[\r\n\0]/.test(value),
        )
      )
        throw new GitTransportError("SECRET_UNAVAILABLE")
      return await withBroker(request, username, secret, (helper, brokerEnv) =>
        runGit(
          cwd,
          [
            "-c",
            "credential.helper=",
            "-c",
            `credential.helper=${helper}`,
            "-c",
            "credential.useHttpPath=true",
            "-c",
            "http.followRedirects=false",
            // URL-specific config outranks the global override, even with -c.
            "-c",
            `http.${endpoint.url.replaceAll("=", "%3D")}.followRedirects=false`,
            "-c",
            "http.extraHeader=",
            "-c",
            "core.askPass=",
            ...args,
          ],
          {
            signal,
            suppressOutput: true,
            env: {
              ...env,
              ...brokerEnv,
              GIT_ASKPASS: undefined,
              SSH_ASKPASS: undefined,
              NODE_OPTIONS: undefined,
              ELECTRON_RUN_AS_NODE: "1",
              GIT_TRACE: "0",
              GIT_TRACE_CURL: "0",
              GIT_CURL_VERBOSE: undefined,
              GIT_TRACE_PACKET: "0",
              GIT_TRACE2: "0",
              GIT_TRACE2_EVENT: "0",
              GIT_TRACE2_PERF: "0",
            },
          },
        ),
      )
    } catch (error) {
      if (signal.aborted)
        throw new GitTransportError(timeout.aborted ? "TIMEOUT" : "CANCELLED")
      if (error instanceof GitTransportError) throw error
      if (error instanceof GitError) {
        if (/fast-forward|fetch first/i.test(error.stderr))
          throw new GitTransportError("NON_FAST_FORWARD")
        if (
          /authentication|could not read|401|403|permission denied/i.test(
            error.stderr,
          )
        )
          throw new GitTransportError("AUTH_INVALID")
      }
      throw new GitTransportError("GIT_FAILED")
    }
  }
}
