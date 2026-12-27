import { execFileSync, spawn } from "node:child_process"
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
import { fileURLToPath } from "node:url"

/**
 * Pure-Node Electron shell launcher (BF-4: no `electron` import here so
 * root `pnpm test` runs headless). Spawns `heph-workd` as a *detached*
 * background process, reattaches to an already-healthy daemon, and —
 * crucially — never kills the daemon when the Electron window closes
 * or reloads (Red Line #5): teardown happens only via explicit
 * `stopDaemon()` (test cleanup / tray quit).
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

export interface DaemonAttachResult {
  url: string
  token: string
  pid: number | null
  /** True when an already-healthy daemon was adopted instead of spawned. */
  reattached: boolean
}

interface DaemonStateFile {
  url: string
  pid: number | null
  port: number
}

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

async function delay(ms: number): Promise<void> {
  await new Promise((resolve) => setTimeout(resolve, ms))
}

export class DaemonLauncher {
  readonly #opts: Required<
    Omit<DaemonLauncherOptions, "profilesDir" | "daemonEntry" | "fetchImpl">
  > &
    Pick<DaemonLauncherOptions, "profilesDir" | "daemonEntry">
  readonly #fetch: typeof fetch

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

  async #rpc(token: string, method: "daemon.health" | "daemon.restart") {
    const response = await this.#fetch(`${this.url}/api/rpc`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${token}`,
      },
      body: JSON.stringify({ id: method, method, params: {} }),
      signal: AbortSignal.timeout(2000),
    })
    if (!response.ok) throw new Error(`${method} failed (${response.status})`)
    const payload = (await response.json()) as {
      result?: { status?: string; restarting?: boolean; pid?: number }
    }
    return payload.result
  }

  async probeHealth(token: string): Promise<boolean> {
    try {
      return (await this.#rpc(token, "daemon.health"))?.status === "ok"
    } catch {
      return false
    }
  }

  /**
   * Reattach when a healthy daemon answers on the target port with the
   * persisted token; otherwise spawn `heph-workd` detached (survives
   * window close/refresh) and wait for boot.
   */
  async ensureDaemon(): Promise<DaemonAttachResult> {
    const homeDir = this.#opts.homeDir
    mkdirSync(homeDir, { recursive: true })

    const state = this.#readState()
    const token = existsSync(tokenPath(homeDir))
      ? readFileSync(tokenPath(homeDir), "utf8").trim()
      : ""

    if (token !== "" && (await this.probeHealth(token))) {
      // Adopt the running daemon; do NOT own its lifecycle.
      const pid =
        state?.url === this.url && state.port === this.#opts.port
          ? state.pid
          : null
      return { url: this.url, token, pid, reattached: true }
    }

    if (token === "") {
      // Fresh home: spawn; the daemon generates and persists the token.
      const pid = this.#spawnDetached()
      await this.#waitForBoot()
      const spawnedToken = existsSync(tokenPath(homeDir))
        ? readFileSync(tokenPath(homeDir), "utf8").trim()
        : ""
      if (spawnedToken === "") {
        throw new Error("daemon booted but did not persist a Bearer token")
      }
      return { url: this.url, token: spawnedToken, pid, reattached: false }
    }

    // Token exists but the port is dead: respawn on the same home.
    const pid = this.#spawnDetached()
    await this.#waitForBoot()
    return { url: this.url, token, pid, reattached: false }
  }

  async restartDaemon(): Promise<DaemonAttachResult> {
    // The launcher file can be absent or stale after an external restart.
    const token = readFileSync(tokenPath(this.#opts.homeDir), "utf8").trim()
    const previous = await this.#rpc(token, "daemon.restart")
    if (!previous?.restarting || !previous.pid) {
      throw new Error("Daemon did not confirm restart")
    }
    const deadline = Date.now() + BOOT_TIMEOUT_MS
    while (Date.now() < deadline) {
      await delay(POLL_INTERVAL_MS)
      const health = await this.#rpc(token, "daemon.health").catch(
        () => undefined,
      )
      const pid = health?.pid
      if (
        health?.status === "ok" &&
        pid &&
        Number.isSafeInteger(pid) &&
        pid > 1 &&
        pid !== previous.pid
      ) {
        this.#writeState({ url: this.url, port: this.#opts.port, pid })
        return { url: this.url, token, pid, reattached: false }
      }
    }
    throw new Error("Timed out waiting for a new healthy daemon")
  }

  async stopDaemon(): Promise<void> {
    const state = this.#readState()
    const pid = state?.pid
    if (
      state?.url !== this.url ||
      state.port !== this.#opts.port ||
      typeof pid !== "number" ||
      !Number.isSafeInteger(pid) ||
      pid <= 1 ||
      pid === process.pid
    ) {
      return
    }
    try {
      process.kill(pid, "SIGTERM")
    } catch {
      return
    }
    const token = existsSync(tokenPath(this.#opts.homeDir))
      ? readFileSync(tokenPath(this.#opts.homeDir), "utf8").trim()
      : ""
    const deadline = Date.now() + 10_000
    while (Date.now() < deadline) {
      if (!(await this.probeHealth(token))) {
        rmSync(statePath(this.#opts.homeDir), { force: true })
        return
      }
      await delay(POLL_INTERVAL_MS)
    }
    try {
      process.kill(pid, "SIGKILL")
    } catch {
      // Already gone.
    }
  }

  #spawnDetached(): number {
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
      this.#writeState({
        url: this.url,
        pid: child.pid ?? null,
        port: this.#opts.port,
      })
      return child.pid ?? -1
    } finally {
      if (logFd !== null) {
        closeSync(logFd)
      }
    }
  }

  async #waitForBoot(): Promise<void> {
    const deadline = Date.now() + BOOT_TIMEOUT_MS
    while (Date.now() < deadline) {
      const token = existsSync(tokenPath(this.#opts.homeDir))
        ? readFileSync(tokenPath(this.#opts.homeDir), "utf8").trim()
        : ""
      if (token !== "" && (await this.probeHealth(token))) {
        return
      }
      await delay(POLL_INTERVAL_MS)
    }
    throw new Error(`daemon did not become healthy within ${BOOT_TIMEOUT_MS}ms`)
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
