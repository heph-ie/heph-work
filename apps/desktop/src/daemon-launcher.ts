import { type ChildProcess, execFileSync, spawn } from "node:child_process"
import {
  closeSync,
  existsSync,
  mkdirSync,
  openSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs"
import os from "node:os"
import path from "node:path"
import { setTimeout as delay } from "node:timers/promises"
import { fileURLToPath, pathToFileURL } from "node:url"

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
  switching: ["attached", "failed"],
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

const RPC_TIMEOUT_MS = 2_000
const BOOT_CHILD_GRACE_MS = 2_000
const STOP_GRACE_MS = 10_000
// Allow both ownership checks, child cleanup, and a final scheduling margin.
export const SHUTDOWN_TIMEOUT_MS =
  STOP_GRACE_MS + 2 * RPC_TIMEOUT_MS + BOOT_CHILD_GRACE_MS + 2_000
const BOOT_TIMEOUT_MS = 60_000
const POLL_INTERVAL_MS = 250
const DEFAULT_PORT = 8787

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

/**
 * Default daemon home directory shared by the Electron shell and `heph-workd`
 * CLI (`~/.heph`, overridable via `HEPH_HOME`).
 */
export function defaultDaemonHomeDir(
  env: NodeJS.ProcessEnv = process.env,
): string {
  const override = env.HEPH_HOME?.trim()
  if (override !== undefined && override !== "") {
    return path.resolve(override)
  }
  return path.join(os.homedir(), ".heph")
}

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

export class DaemonLauncher {
  readonly #opts: Required<
    Omit<DaemonLauncherOptions, "profilesDir" | "daemonEntry" | "fetchImpl">
  > &
    Pick<DaemonLauncherOptions, "profilesDir" | "daemonEntry">
  readonly #fetch: typeof fetch
  #managedBuild?: string
  #state: AttachmentState = "idle"
  #attaching?: Promise<DaemonAttachResult>
  #stopping?: Promise<void>
  #boot?: AbortController
  #startingChild?: ChildProcess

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
  }

  get url(): string {
    return `http://${this.#opts.host}:${this.#opts.port}`
  }

  async #rpc(
    token: string,
    method: "daemon.health" | "daemon.restart",
    signal?: AbortSignal,
  ) {
    const response = await this.#fetch(`${this.url}/api/rpc`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${token}`,
      },
      body: JSON.stringify({ id: method, method, params: {} }),
      signal: signal
        ? AbortSignal.any([signal, AbortSignal.timeout(RPC_TIMEOUT_MS)])
        : AbortSignal.timeout(RPC_TIMEOUT_MS),
      redirect: "error",
    })
    if (!response.ok) throw new Error(`${method} failed (${response.status})`)
    const payload = (await response.json()) as {
      result?: Partial<DaemonIdentity> & {
        status?: string
        restarting?: boolean
      }
    }
    return payload.result
  }

  #token(): string {
    const file = tokenPath(this.#opts.homeDir)
    return existsSync(file) ? readFileSync(file, "utf8").trim() : ""
  }

  async #health(
    token: string,
    signal?: AbortSignal,
  ): Promise<DaemonIdentity | undefined> {
    if (!token) return
    const health = await this.#rpc(token, "daemon.health", signal).catch(
      () => undefined,
    )
    if (health?.status !== "ok") return
    const { pid, daemonInstanceId } = health
    if (
      typeof pid === "number" &&
      Number.isSafeInteger(pid) &&
      pid > 1 &&
      typeof daemonInstanceId === "string" &&
      daemonInstanceId.length > 0
    ) {
      return {
        pid,
        daemonInstanceId,
        buildFingerprint: health.buildFingerprint,
      }
    }
  }

  async probeHealth(token: string): Promise<boolean> {
    return Boolean(await this.#health(token))
  }

  ensureDaemon(): Promise<DaemonAttachResult> {
    if (this.#stopping) return Promise.reject(new Error("Daemon is stopping"))
    this.#attaching ??= this.#attach("probing")
    return this.#attaching
  }

  restartDaemon(): Promise<DaemonAttachResult> {
    if (this.#stopping) return Promise.reject(new Error("Daemon is stopping"))
    if (this.#attaching && this.#state !== "switching") {
      return this.#attaching.then(() => this.restartDaemon())
    }
    this.#attaching ??= this.#attach("switching")
    return this.#attaching
  }

  async #attach(mode: "probing" | "switching"): Promise<DaemonAttachResult> {
    this.#transition(mode)
    this.#boot = new AbortController()
    const { signal } = this.#boot
    try {
      const result = await this.#connect(mode, signal)
      signal.throwIfAborted()
      // A build may be replaced during startup. Keep our own child eligible
      // for cleanup even if we subsequently refuse to show its UI.
      if (!result.reattached) this.#managedBuild = result.buildFingerprint
      const expected = await expectedFingerprint(this.#opts.daemonEntry)
      signal.throwIfAborted()
      if (result.buildFingerprint !== expected) {
        throw new Error(
          `Daemon version mismatch (PID ${result.pid}). Finish any running tasks, quit the previous Heph Work daemon, then reopen this app.`,
        )
      }
      this.#managedBuild = expected
      const { url, pid, daemonInstanceId } = result
      this.#writeState({ url, port: this.#opts.port, pid, daemonInstanceId })
      this.#transition("attached")
      return result
    } catch (error) {
      this.#transition("failed")
      if (this.#startingChild) await terminateStartingChild(this.#startingChild)
      throw error
    } finally {
      this.#startingChild = undefined
      this.#boot = undefined
      this.#attaching = undefined
    }
  }

  async #connect(
    mode: "probing" | "switching",
    signal: AbortSignal,
  ): Promise<DaemonAttachResult> {
    mkdirSync(this.#opts.homeDir, { recursive: true })
    let token = this.#token()
    let previousId: string | undefined
    let spawnedPid: number | undefined
    if (mode === "switching") {
      if (!token) throw new Error("Daemon token missing")
      const previous = await this.#rpc(token, "daemon.restart", signal)
      if (!previous?.restarting || !previous.daemonInstanceId) {
        throw new Error("Daemon did not confirm restart")
      }
      previousId = previous.daemonInstanceId
    } else {
      const existing = await this.#health(token, signal)
      signal.throwIfAborted()
      if (existing)
        return { url: this.url, token, ...existing, reattached: true }
      this.#transition("spawning")
      this.#startingChild = this.#spawnDetached()
      spawnedPid = this.#startingChild.pid
    }

    const deadline = Date.now() + BOOT_TIMEOUT_MS
    while (Date.now() < deadline) {
      await delay(POLL_INTERVAL_MS, undefined, { signal })
      token = this.#token()
      const health = await this.#health(token, signal)
      signal.throwIfAborted()
      if (health && health.daemonInstanceId !== previousId) {
        return {
          url: this.url,
          token,
          ...health,
          reattached: mode === "probing" && health.pid !== spawnedPid,
        }
      }
    }
    throw new Error("Timed out waiting for a new healthy daemon")
  }

  stopDaemon(): Promise<void> {
    this.#stopping ??= this.#stop()
    return this.#stopping
  }

  async #stop(): Promise<void> {
    this.#boot?.abort()
    await this.#attaching?.catch(() => undefined)
    this.#transition("stopping")
    try {
      await this.#stopVerified()
      this.#transition("idle")
    } catch (error) {
      this.#transition("failed")
      throw error
    } finally {
      this.#stopping = undefined
    }
  }

  async #stopVerified(): Promise<void> {
    const state = this.#readState()
    if (
      !this.#managedBuild ||
      state?.url !== this.url ||
      state.port !== this.#opts.port ||
      state.pid === process.pid ||
      !state.daemonInstanceId ||
      !["127.0.0.1", "localhost", "[::1]"].includes(this.#opts.host)
    )
      return

    const token = this.#token()
    const ownsLock = () => {
      try {
        const lock = JSON.parse(
          readFileSync(path.join(this.#opts.homeDir, "daemon.lock"), "utf8"),
        )
        return (
          lock.pid === state.pid &&
          lock.daemonInstanceId === state.daemonInstanceId
        )
      } catch {
        return false
      }
    }
    const sameOwner = async () => {
      const live = await this.#health(token)
      return (
        live?.daemonInstanceId === state.daemonInstanceId &&
        live.pid === state.pid &&
        live.buildFingerprint === this.#managedBuild &&
        ownsLock()
      )
    }
    if (!(await sameOwner())) return
    try {
      process.kill(state.pid, "SIGTERM")
    } catch {
      return
    }
    const deadline = Date.now() + STOP_GRACE_MS
    while (Date.now() < deadline) {
      await delay(POLL_INTERVAL_MS)
      if (!ownsLock()) {
        if (this.#readState()?.daemonInstanceId === state.daemonInstanceId) {
          rmSync(statePath(this.#opts.homeDir), { force: true })
        }
        return
      }
    }
    if (!(await sameOwner())) return
    try {
      process.kill(state.pid, "SIGKILL")
    } catch {
      // Already gone.
    }
  }

  #spawnDetached(): ChildProcess {
    const entry = this.#opts.daemonEntry ?? resolveDaemonEntry()
    const args = [
      entry,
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
    let logFd: number | null = null
    try {
      logFd = openSync(path.join(this.#opts.homeDir, "daemon.log"), "a")
    } catch {
      logFd = null
    }
    try {
      const child = spawn(process.execPath, args, {
        detached: true,
        stdio: logFd !== null ? ["ignore", logFd, logFd] : "ignore",
        env: buildDaemonEnv(process.env),
      })
      child.unref()
      return child
    } finally {
      if (logFd !== null) {
        closeSync(logFd)
      }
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
