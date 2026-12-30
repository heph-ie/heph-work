import { type ChildProcess, execFileSync, spawn } from "node:child_process"
import {
  closeSync,
  existsSync,
  mkdirSync,
  openSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs"
import os from "node:os"
import path from "node:path"
import { setTimeout as delay } from "node:timers/promises"
import { fileURLToPath, pathToFileURL } from "node:url"
import type { DaemonOwner } from "@heph/daemon"
import { KeyedSerialExecutor } from "@heph/node-kit"

/**
 * Pure-Node Electron shell launcher (BF-4: no `electron` import here so
 * root `pnpm test` runs headless). Spawns `heph-workd` as a *detached*
 * background process. Minimizing and reloading leave it running. App
 * quit waits for the verified local daemon to release its home lock.
 */

export interface DaemonLauncherOptions {
  homeDir: string
  /** Defaults to 8787; the daemon is spawned with an explicit port so a detached reattach can find it. */
  port?: number
  host?: string
  /** Cordis profile passed to `heph-workd` (defaults to "desktop"). */
  profile?: string
  profilesDir?: string
  /** Test seam: overrides the daemon CLI entry path. */
  daemonEntry?: string
  fetchImpl?: typeof fetch
}

interface DaemonIdentity {
  buildFingerprint?: string
  pid: number
  daemonInstanceId: string
}

export interface DaemonAttachResult extends DaemonIdentity {
  url: string
  token: string
  updatePending?: boolean
  /** True when an already-healthy daemon was adopted instead of spawned. */
  reattached: boolean
}

interface DaemonStateFile extends DaemonIdentity {
  url: string
  port: number
}

type AttachmentState =
  | "idle"
  | "probing"
  | "spawning"
  | "attached"
  | "switching"
  | "stopping"
  | "failed"

const transitions: Record<AttachmentState, readonly AttachmentState[]> = {
  idle: ["probing", "switching", "stopping"],
  probing: ["spawning", "attached", "failed"],
  spawning: ["attached", "failed"],
  attached: ["probing", "switching", "stopping"],
  switching: ["spawning", "attached", "failed"],
  stopping: ["idle", "failed"],
  failed: ["probing", "switching", "stopping"],
}

export function DesktopAttachmentReducer(
  state: AttachmentState,
  next: AttachmentState,
): AttachmentState {
  if (!transitions[state].includes(next)) {
    throw new Error(`Cannot enter ${next} while ${state}`)
  }
  return next
}

const PROBE_TIMEOUT_MS = 2_000
const CONTROL_TIMEOUT_MS = 10_000
const BOOT_CHILD_GRACE_MS = 2_000
const STOP_GRACE_MS = 10_000
export const SHUTDOWN_TIMEOUT_MS = 20_000
const BOOT_TIMEOUT_MS = 90_000
const POLL_INTERVAL_MS = 250
const DEFAULT_PORT = 8787

type Health = DaemonIdentity & {
  status: "ok"
  ownerKind: DaemonOwner["ownerKind"]
  protocolVersion: number
  restartSafe: boolean
}

type Probe =
  | { kind: "absent" | "stale_lock" }
  | { kind: "starting" | "busy_timeout" | "auth_failed"; owner?: DaemonOwner }
  | {
      kind: "healthy" | "version_mismatch"
      owner?: DaemonOwner
      health: Health
    }

export class DaemonLauncherError extends Error {
  constructor(
    readonly code:
      | "starting"
      | "busy_timeout"
      | "auth_failed"
      | "version_mismatch"
      | "unowned"
      | "startup_failed",
    message: string,
    readonly recoverable = false,
  ) {
    super(message)
  }
}

// Electron's packaged runtime lives outside the app module search path.
async function ownershipHelpers() {
  const dir = path.dirname(resolveDaemonEntry())
  const load = (file: string) =>
    import(pathToFileURL(path.join(dir, file)).href)
  const {
    readDaemonLock,
    DAEMON_PROTOCOL_VERSION,
  }: typeof import("@heph/daemon") = await load("daemon-lock.js")
  const { processIdentity }: typeof import("@heph/daemon") = await load(
    "process-identity.js",
  )
  return { readDaemonLock, processIdentity, DAEMON_PROTOCOL_VERSION }
}

export function rotateDaemonLog(file: string) {
  if (!existsSync(file) || statSync(file).size <= 10 * 1024 * 1024) return
  for (let i = 5; i > 0; i--) {
    const prev = i === 1 ? file : `${file}.${i - 1}`
    if (existsSync(prev)) renameSync(prev, `${file}.${i}`)
  }
}

function sameOwner(a: DaemonOwner | undefined, b: DaemonOwner) {
  return (
    a?.daemonInstanceId === b.daemonInstanceId &&
    a.pid === b.pid &&
    a.processStartedAt === b.processStartedAt &&
    a.ownerKind === b.ownerKind &&
    a.url === b.url &&
    a.port === b.port
  )
}

function statePath(homeDir: string): string {
  return path.join(homeDir, "daemon.json")
}

function tokenPath(homeDir: string): string {
  return path.join(homeDir, "daemon.token")
}

/**
 * Resolves the built `heph-workd` CLI entry.
 * 1. Packaged Electron app: `<resourcesPath>/runtime/packages/daemon/dist/cli.js`
 * 2. Development monorepo: workspace-linked `node_modules/@heph/daemon`
 */
export function resolveDaemonEntry(
  from = import.meta.url,
  resourcesPath: string | undefined = (
    process as NodeJS.Process & { resourcesPath?: string }
  ).resourcesPath,
): string {
  if (typeof resourcesPath === "string" && resourcesPath !== "") {
    const packagedEntry = path.join(
      resourcesPath,
      "runtime",
      "packages",
      "daemon",
      "dist",
      "cli.js",
    )
    if (existsSync(packagedEntry)) {
      return realpathSync(packagedEntry)
    }
  }

  // The package `exports` map is ESM-only (no `require` condition), so
  // CJS `require.resolve` cannot see it. Walk the module's ancestor
  // directories for the installed package (pnpm symlinks resolve through
  // plain fs access) and locate the CLI bin beside the main entry.
  let dir = path.dirname(fileURLToPath(from))
  let pkgJsonPath: string | null = null
  for (;;) {
    const candidate = path.join(
      dir,
      "node_modules",
      "@heph",
      "daemon",
      "package.json",
    )
    if (existsSync(candidate)) {
      pkgJsonPath = candidate
      break
    }
    const parent = path.dirname(dir)
    if (parent === dir) {
      break
    }
    dir = parent
  }
  if (pkgJsonPath === null) {
    throw new Error("@heph/daemon is not installed in the workspace")
  }
  const manifest = JSON.parse(readFileSync(pkgJsonPath, "utf8")) as {
    exports?: { ".": { import?: string } }
  }
  const mainEntry = manifest.exports?.["."]?.import
  if (mainEntry === undefined) {
    throw new Error("@heph/daemon package.json has no main export")
  }
  const entry = path.join(
    path.dirname(path.join(path.dirname(pkgJsonPath), mainEntry)),
    "cli.js",
  )
  if (!existsSync(entry)) {
    throw new Error(
      `@heph/daemon build output not found at ${entry} — run "pnpm build" first`,
    )
  }
  // pnpm installs are symlinked; the CLI's direct-run guard compares
  // `process.argv[1]` against the module's realpath, so hand it the
  // canonical path.
  return realpathSync(entry)
}

export { resolveDaemonHomeDir as defaultDaemonHomeDir } from "@heph/node-kit"

/**
 * On macOS/Linux GUI launches (Finder / Spotlight / Dock), `process.env.PATH`
 * only contains `/usr/bin:/bin:/usr/sbin:/sbin`, hiding Homebrew, nvm/fnm,
 * bun, and user-installed ACP CLIs. Merge the user's login-shell PATH so the
 * detached daemon can locate `claude`, `codex`, `opencode`, `agy`, `git`, etc.
 */
function buildDaemonEnv(baseEnv: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...baseEnv, ELECTRON_RUN_AS_NODE: "1" }
  if (process.platform === "win32") {
    return env
  }
  const existing = (env.PATH ?? "").split(":").filter(Boolean)
  const extra: string[] = []
  const shell = env.SHELL || "/bin/zsh"
  try {
    const out = execFileSync(shell, ["-ilc", 'printf "%s" "$PATH"'], {
      timeout: 3000,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
    }).trim()
    if (out !== "") {
      extra.push(...out.split(":").filter(Boolean))
    }
  } catch {
    // Fall through to well-known user/Homebrew tool locations.
  }
  const home = os.homedir()
  const fallbacks = [
    "/opt/homebrew/bin",
    "/opt/homebrew/sbin",
    "/usr/local/bin",
    path.join(home, ".local", "bin"),
    path.join(home, ".bun", "bin"),
    path.join(home, ".cargo", "bin"),
  ]
  const merged = Array.from(new Set([...extra, ...existing, ...fallbacks]))
  env.PATH = merged.join(":")
  return env
}

// The packaged daemon lives alongside Resources/app, outside its module
// search path. Load the same dependency-free helper as the server.
export async function expectedFingerprint(
  entry = resolveDaemonEntry(),
): Promise<string> {
  const helper = path.join(path.dirname(entry), "runtime-fingerprint.js")
  const { runtimeFingerprint } = await import(pathToFileURL(helper).href)
  return runtimeFingerprint(entry)
}

// During startup there is no verified daemon identity yet. Only signal
// the direct child we spawned, never a PID from disk or a health response.
async function terminateStartingChild(child: ChildProcess) {
  if (!child.pid || child.exitCode !== null || child.signalCode !== null) return
  await new Promise<void>((resolve) => {
    const force = setTimeout(() => child.kill("SIGKILL"), BOOT_CHILD_GRACE_MS)
    child.once("exit", () => {
      clearTimeout(force)
      resolve()
    })
    child.kill("SIGTERM")
  })
}

type DaemonOwnership =
  | { kind: "none" }
  | { kind: "starting"; child: ChildProcess }
  | { kind: "managed"; owner: DaemonOwner }

type AttachMode = "probing" | "switching"

export class DaemonLauncher {
  readonly #opts: Required<
    Omit<DaemonLauncherOptions, "profilesDir" | "daemonEntry" | "fetchImpl">
  > &
    Pick<DaemonLauncherOptions, "profilesDir" | "daemonEntry">
  readonly #fetch: typeof fetch
  readonly #discoverPort: boolean
  #ownership: DaemonOwnership = { kind: "none" }
  #helpers!: Awaited<ReturnType<typeof ownershipHelpers>>
  #state: AttachmentState = "idle"
  readonly #queue = new KeyedSerialExecutor<"daemon">()
  #attaching?: { mode: AttachMode; result: Promise<DaemonAttachResult> }
  #stopping?: Promise<void>
  #boot?: AbortController

  get #managed() {
    return this.#ownership.kind === "managed"
      ? this.#ownership.owner
      : undefined
  }

  get #startingChild() {
    return this.#ownership.kind === "starting"
      ? this.#ownership.child
      : undefined
  }

  #transition(next: AttachmentState): void {
    this.#state = DesktopAttachmentReducer(this.#state, next)
  }

  constructor(opts: DaemonLauncherOptions) {
    this.#opts = {
      homeDir: opts.homeDir,
      port: opts.port ?? DEFAULT_PORT,
      host: opts.host ?? "127.0.0.1",
      profile: opts.profile ?? "desktop",
      profilesDir: opts.profilesDir,
      daemonEntry: opts.daemonEntry,
    }
    this.#fetch = opts.fetchImpl ?? fetch
    this.#discoverPort = opts.port === undefined
  }

  get url(): string {
    return `http://${this.#opts.host}:${this.#opts.port}`
  }

  #isLocal() {
    return ["127.0.0.1", "localhost", "[::1]"].includes(this.#opts.host)
  }

  #readLock() {
    if (!this.#isLocal()) return
    try {
      return this.#helpers.readDaemonLock(this.#opts.homeDir)
    } catch {
      throw new DaemonLauncherError(
        "unowned",
        "Cannot identify the daemon lock owner. Check daemon.log and quit the previous daemon before retrying.",
      )
    }
  }

  #managedLocal(owner: DaemonOwner | undefined): owner is DaemonOwner {
    return (
      this.#isLocal() &&
      owner?.ownerKind === "desktop-managed" &&
      owner.url === this.url &&
      owner.port === this.#opts.port &&
      owner.pid > 1 &&
      owner.pid !== process.pid
    )
  }

  async #rpc(
    token: string,
    method: "daemon.health" | "daemon.shutdown",
    signal?: AbortSignal,
    params: object = {},
  ) {
    const timeout = AbortSignal.timeout(
      method === "daemon.health" ? PROBE_TIMEOUT_MS : CONTROL_TIMEOUT_MS,
    )
    const response = await this.#fetch(`${this.url}/api/rpc`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${token}`,
      },
      body: JSON.stringify({ id: method, method, params }),
      signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
      redirect: "error",
    })
    if (response.status === 401 || response.status === 403)
      throw new DaemonLauncherError(
        "auth_failed",
        "Daemon authentication failed. Verify daemon.token and retry.",
      )
    if (!response.ok) throw new Error(`${method} failed (${response.status})`)
    return (await response.json()).result
  }

  #token(): string {
    const file = tokenPath(this.#opts.homeDir)
    return existsSync(file) ? readFileSync(file, "utf8").trim() : ""
  }

  async #probe(token: string, signal?: AbortSignal): Promise<Probe> {
    const owner = this.#readLock()
    if (this.#isLocal() && !owner) return { kind: "absent" }
    if (owner) {
      if (this.#helpers.processIdentity(owner) === "stale")
        return { kind: "stale_lock" }
      // A standalone CLI can bind an ephemeral port. Keep the configured
      // host fixed so a lock can never redirect credentials to a remote URL.
      if (
        this.#discoverPort &&
        owner.port > 0 &&
        owner.url === `http://${this.#opts.host}:${owner.port}`
      )
        this.#opts.port = owner.port
      if (owner.port === 0) return { kind: "starting", owner }
      if (owner.url !== this.url || owner.port !== this.#opts.port)
        throw new DaemonLauncherError(
          "unowned",
          "Another daemon owns this home. Check the configured host and port.",
        )
    }
    if (!token) return { kind: "starting", owner }
    let health: Health
    try {
      health = await this.#rpc(token, "daemon.health", signal)
    } catch (error) {
      signal?.throwIfAborted()
      if (error instanceof DaemonLauncherError)
        return { kind: "auth_failed", owner }
      return {
        kind:
          error instanceof Error && error.name === "TimeoutError"
            ? "busy_timeout"
            : "starting",
        owner,
      }
    }
    if (
      health?.status !== "ok" ||
      !Number.isSafeInteger(health.pid) ||
      health.pid <= 1 ||
      typeof health.daemonInstanceId !== "string" ||
      !health.daemonInstanceId ||
      (owner &&
        (health.pid !== owner.pid ||
          health.daemonInstanceId !== owner.daemonInstanceId ||
          health.ownerKind !== owner.ownerKind ||
          !sameOwner(this.#readLock(), owner)))
    )
      return { kind: "starting", owner }
    const expected = await expectedFingerprint(this.#opts.daemonEntry)
    return {
      kind:
        health.buildFingerprint === expected &&
        health.protocolVersion === this.#helpers.DAEMON_PROTOCOL_VERSION
          ? "healthy"
          : "version_mismatch",
      health,
      owner,
    }
  }

  async probeHealth(token: string): Promise<boolean> {
    this.#helpers ??= await ownershipHelpers()
    const probe = await this.#probe(token)
    return probe.kind === "healthy" || probe.kind === "version_mismatch"
  }

  ensureDaemon(): Promise<DaemonAttachResult> {
    return this.#enqueueAttach("probing")
  }

  restartDaemon(): Promise<DaemonAttachResult> {
    return this.#enqueueAttach("switching")
  }

  #enqueueAttach(mode: AttachMode): Promise<DaemonAttachResult> {
    if (this.#stopping) return Promise.reject(new Error("Daemon is stopping"))
    // Probes can join either operation. A restart must run after a probe,
    // even if the probe is already spawning its child.
    if (
      this.#attaching &&
      (mode === "probing" || this.#attaching.mode === mode)
    )
      return this.#attaching.result
    const result = this.#queue.run("daemon", async () => {
      try {
        if (this.#stopping)
          throw new DOMException("Daemon is stopping", "AbortError")
        return await this.#attach(mode)
      } finally {
        if (this.#attaching?.result === result) this.#attaching = undefined
      }
    })
    this.#attaching = { mode, result }
    return result
  }

  async #attach(mode: AttachMode): Promise<DaemonAttachResult> {
    this.#transition(mode)
    this.#boot = new AbortController()
    const { signal } = this.#boot
    try {
      this.#helpers ??= await ownershipHelpers()
      signal.throwIfAborted()
      const result = await this.#connect(mode, signal)
      signal.throwIfAborted()
      const { url, pid, daemonInstanceId } = result
      this.#writeState({ url, port: this.#opts.port, pid, daemonInstanceId })
      this.#transition("attached")
      return result
    } catch (error) {
      this.#transition("failed")
      const child = this.#startingChild
      if (child) {
        this.#ownership = { kind: "none" }
        const owner = this.#readLock()
        if (!owner) await terminateStartingChild(child)
        else if (this.#managedLocal(owner) && owner.pid === child.pid) {
          const identity = this.#helpers.processIdentity(owner)
          // The lock can precede HTTP readiness. Retain verified owners on
          // timeout. On platforms without start times, preserve authenticated
          // quit during boot cancellation. Signals still require verification.
          if (
            identity === "verified" ||
            (identity === "unknown" &&
              signal.aborted &&
              child.exitCode === null &&
              child.signalCode === null)
          )
            this.#ownership = { kind: "managed", owner }
        }
      }
      throw error
    } finally {
      this.#boot = undefined
    }
  }

  async #connect(
    mode: AttachMode,
    signal: AbortSignal,
  ): Promise<DaemonAttachResult> {
    mkdirSync(this.#opts.homeDir, { recursive: true })
    let previousId: string | undefined
    let deadline = Date.now() + BOOT_TIMEOUT_MS
    if (mode === "switching") {
      const owner = this.#readLock() ?? this.#managed
      if (
        !this.#managedLocal(owner) ||
        (this.#managed && !sameOwner(this.#managed, owner))
      )
        throw new DaemonLauncherError(
          "unowned",
          "Restart the standalone daemon from its terminal.",
        )
      if (this.#helpers.processIdentity(owner) !== "stale") {
        await this.#shutdown(owner, "restart", signal)
        previousId = owner.daemonInstanceId
      }
      this.#ownership = { kind: "none" }
      deadline = Date.now() + BOOT_TIMEOUT_MS
    }
    for (;;) {
      const token = this.#token()
      const probe = await this.#probe(token, signal)
      signal.throwIfAborted()
      if (probe.kind === "absent" || probe.kind === "stale_lock") {
        if (!this.#startingChild) {
          this.#ownership = { kind: "none" }
          this.#transition("spawning")
          this.#ownership = { kind: "starting", child: this.#spawnDetached() }
          deadline = Date.now() + BOOT_TIMEOUT_MS
        } else if (
          this.#startingChild.exitCode !== null ||
          this.#startingChild.signalCode !== null
        ) {
          throw new DaemonLauncherError(
            "startup_failed",
            "Daemon exited during startup. Check daemon.log and retry.",
          )
        }
      } else if (probe.kind === "auth_failed") {
        throw new DaemonLauncherError(
          "auth_failed",
          "Daemon authentication failed. Verify daemon.token and retry.",
        )
      } else if (
        "health" in probe &&
        probe.health.daemonInstanceId !== previousId
      ) {
        const { owner, health } = probe
        const managed = this.#managedLocal(owner) ? owner : undefined
        if (probe.kind === "version_mismatch") {
          if (
            !managed ||
            this.#startingChild ||
            health.protocolVersion !== this.#helpers.DAEMON_PROTOCOL_VERSION ||
            typeof health.restartSafe !== "boolean"
          )
            throw new DaemonLauncherError(
              "version_mismatch",
              "Daemon version mismatch. Finish running tasks and restart the previous daemon.",
              !!managed,
            )
          // Shutdown re-checks the workload atomically with the admission barrier.
          if (
            !previousId &&
            health.restartSafe &&
            (await this.#shutdown(managed, "upgrade", signal)) === "confirmed"
          ) {
            previousId = managed.daemonInstanceId
            this.#ownership = { kind: "none" }
            deadline = Date.now() + BOOT_TIMEOUT_MS
            continue
          }
        }
        const reattached = health.pid !== this.#startingChild?.pid
        this.#ownership = managed
          ? { kind: "managed", owner: managed }
          : { kind: "none" }
        return {
          url: this.url,
          token,
          pid: health.pid,
          daemonInstanceId: health.daemonInstanceId,
          buildFingerprint: health.buildFingerprint,
          reattached,
          updatePending: probe.kind === "version_mismatch",
        }
      }
      if (Date.now() >= deadline) {
        const managed = "owner" in probe && this.#managedLocal(probe.owner)
        throw new DaemonLauncherError(
          probe.kind === "busy_timeout" ? "busy_timeout" : "starting",
          "Daemon is not responding. Check daemon.log, retry or force restart.",
          managed,
        )
      }
      await delay(POLL_INTERVAL_MS, undefined, { signal })
    }
  }

  stopDaemon(): Promise<void> {
    if (this.#stopping) return this.#stopping
    this.#stopping = this.#queue.run("daemon", () => this.#stop())
    this.#boot?.abort()
    return this.#stopping
  }

  async #stop(): Promise<void> {
    this.#transition("stopping")
    try {
      if (this.#managed && sameOwner(this.#readLock(), this.#managed)) {
        const owner = this.#managed
        await this.#shutdown(owner, "quit")
        if (this.#readState()?.daemonInstanceId === owner.daemonInstanceId)
          rmSync(statePath(this.#opts.homeDir), { force: true })
      }
      this.#ownership = { kind: "none" }
      this.#transition("idle")
    } catch (error) {
      this.#transition("failed")
      throw error
    } finally {
      this.#stopping = undefined
    }
  }

  async #shutdown(
    owner: DaemonOwner,
    reason: "restart" | "upgrade" | "quit",
    signal?: AbortSignal,
  ): Promise<"confirmed" | "busy"> {
    const identity = () => {
      const lock = this.#readLock()
      if (!this.#managedLocal(lock) || !sameOwner(lock, owner))
        return "released"
      return this.#helpers.processIdentity(owner)
    }
    const released = async (deadline: number) => {
      while (sameOwner(this.#readLock(), owner)) {
        if (Date.now() >= deadline) return identity() === "stale"
        await delay(POLL_INTERVAL_MS, undefined, { signal })
      }
      return true
    }
    const signalOwner = (sig: NodeJS.Signals) => {
      const state = identity()
      if (state === "released" || state === "stale") return
      if (state !== "verified" || !sameOwner(this.#readLock(), owner))
        throw new DaemonLauncherError(
          "unowned",
          "Cannot verify daemon process. Stop it manually and retry.",
        )
      try {
        process.kill(owner.pid, sig)
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "ESRCH") throw error
      }
    }
    const initial = identity()
    if (initial === "released" || initial === "stale") return "confirmed"
    const token = this.#token()
    if (!token)
      throw new DaemonLauncherError("auth_failed", "Daemon token missing")
    // Reserve 10s TERM + 2s KILL and a scheduling margin under the quit watchdog.
    const quitDeadline = Date.now() + 7_000
    const rpcSignal = reason === "quit" ? AbortSignal.timeout(7_000) : signal
    let reply:
      | (Partial<DaemonIdentity> & {
          busy?: boolean
          stopping?: boolean
          ok?: boolean
        })
      | undefined
    try {
      reply = await this.#rpc(token, "daemon.shutdown", rpcSignal, {
        force: reason !== "upgrade",
        daemonInstanceId: owner.daemonInstanceId,
      })
      if (!reply)
        throw new DaemonLauncherError(
          "unowned",
          "Daemon did not acknowledge shutdown. Verify its version and retry.",
        )
    } catch (error) {
      signal?.throwIfAborted()
      if (error instanceof DaemonLauncherError) throw error
      if (reason === "upgrade")
        throw new DaemonLauncherError(
          "busy_timeout",
          "Daemon upgrade timed out. Retry or restart manually.",
          true,
        )
    }
    if (reply?.busy && reason === "upgrade") return "busy"
    if (
      reply &&
      !(
        reply.stopping &&
        reply.ok &&
        reply.pid === owner.pid &&
        reply.daemonInstanceId === owner.daemonInstanceId
      )
    )
      throw new DaemonLauncherError(
        "unowned",
        "Shutdown was refused. Verify the daemon owner and retry.",
      )
    if (
      reply &&
      (await released(
        reason === "quit" ? quitDeadline : Date.now() + STOP_GRACE_MS,
      ))
    )
      return "confirmed"
    signalOwner("SIGTERM")
    if (await released(Date.now() + STOP_GRACE_MS)) return "confirmed"
    signalOwner("SIGKILL")
    if (await released(Date.now() + BOOT_CHILD_GRACE_MS)) return "confirmed"
    throw new DaemonLauncherError(
      "busy_timeout",
      "Daemon did not stop. Check daemon.log and retry.",
      true,
    )
  }

  #spawnDetached(): ChildProcess {
    const entry = this.#opts.daemonEntry ?? resolveDaemonEntry()
    const args = [
      entry,
      "--owner",
      "desktop-managed",
      "--home",
      this.#opts.homeDir,
      "--host",
      this.#opts.host,
      "--port",
      String(this.#opts.port),
      "--profile",
      this.#opts.profile,
    ]
    if (this.#opts.profilesDir !== undefined) {
      args.push("--profiles-dir", this.#opts.profilesDir)
    }
    const file = path.join(this.#opts.homeDir, "daemon.log")
    rotateDaemonLog(file)
    const logFd = openSync(file, "a", 0o600)
    try {
      const child = spawn(process.execPath, args, {
        detached: true,
        stdio: ["ignore", logFd, logFd],
        env: buildDaemonEnv(process.env),
      })
      child.once("error", () => {
        this.#boot?.abort(
          new DaemonLauncherError(
            "startup_failed",
            "Unable to launch daemon. Verify the application installation.",
          ),
        )
      })
      child.unref()
      return child
    } finally {
      closeSync(logFd)
    }
  }

  #readState(): DaemonStateFile | null {
    const file = statePath(this.#opts.homeDir)
    if (!existsSync(file)) {
      return null
    }
    try {
      return JSON.parse(readFileSync(file, "utf8")) as DaemonStateFile
    } catch {
      return null
    }
  }

  #writeState(state: DaemonStateFile): void {
    writeFileSync(statePath(this.#opts.homeDir), JSON.stringify(state), {
      mode: 0o600,
    })
  }
}
