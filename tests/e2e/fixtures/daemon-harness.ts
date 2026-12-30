import { type ChildProcess, spawn } from "node:child_process"
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs"
import net from "node:net"
import os from "node:os"
import path from "node:path"
import { fileURLToPath } from "node:url"
import { parse, stringify } from "yaml"

/**
 * Black-box daemon harness for the E2E suites (BF-1/T15): spawns the
 * BUILT `heph-workd` CLI with a temp home, a fixed test token, an
 * ephemeral port, and a profile overlay (preset overrides
 * pointing every provider at the deterministic mock ACP agent). The
 * suites talk only to the authenticated HTTP/WS surface and the served
 * Web UI — no imports from package internals.
 */

/**
 * Walk up from this module to the workspace root. Playwright's
 * loader can hand `import.meta.url` without the module basename,
 * so a fixed relative jump is not safe here.
 */
function findRepoRoot(): string {
  let dir = path.dirname(fileURLToPath(import.meta.url))
  for (let depth = 0; depth < 8; depth += 1) {
    if (existsSync(path.join(dir, "pnpm-workspace.yaml"))) {
      return dir
    }
    dir = path.dirname(dir)
  }
  return process.cwd()
}

export const REPO_ROOT = findRepoRoot()
const DAEMON_CLI = path.join(REPO_ROOT, "packages/daemon/dist/cli.js")
export const MOCK_AGENT = path.join(
  REPO_ROOT,
  "plugins/acp-runtime/tests/fixtures/mock-acp-agent.mjs",
)

export const TEST_TOKEN = "e2e-daemon-token"

export interface DaemonProcess {
  url: string
  homeDir: string
  proc: ChildProcess
  rpc<T>(method: string, params?: Record<string, unknown>): Promise<T>
  cli(args: string[]): Promise<string>
  stop(): Promise<void>
}

export function tmpRoot(label: string): string {
  return mkdtempSync(path.join(os.tmpdir(), `heph-e2e-${label}-`))
}

/** Pick a free TCP port (closed again immediately; race is negligible). */
export async function freePort(): Promise<number> {
  return await new Promise((resolve, reject) => {
    const server = net.createServer()
    server.listen(0, "127.0.0.1", () => {
      const address = server.address()
      const port =
        typeof address === "object" && address !== null ? address.port : 0
      server.close(() => resolve(port))
    })
    server.on("error", reject)
  })
}

export interface PresetOverride {
  scenario: string
  args?: string[]
}

export interface DaemonOptions {
  profile?: "web" | "desktop" | "headless"
  preload?: string
  env?: NodeJS.ProcessEnv
  homeDir: string
  port: number
  /** Provider id → mock agent scenario flags (written into the overlay). */
  presets?: Record<string, PresetOverride>
  acpConcurrency?: number
  extraOverlayPlugins?: Record<string, Record<string, unknown>>
}

/**
 * Write the selected profile overlay (preset overrides + collab bridge).
 * MERGES into any existing overlay — `heph-workd plugin add` entries
 * written before the daemon starts must survive (deep merge, harness
 * keys win) — otherwise every boot would silently uninstall plugins.
 */
export function writeOverlay(opts: DaemonOptions): void {
  const plugins: Record<string, Record<string, unknown>> = {
    "@core/channel-bus": {
      enabled: true,
      collab: {
        daemonUrl: `http://127.0.0.1:${opts.port}`,
        daemonToken: TEST_TOKEN,
      },
    },
  }
  const overrides: Record<string, unknown> = {}
  for (const [provider, preset] of Object.entries(opts.presets ?? {})) {
    overrides[provider] = {
      command: process.execPath,
      args: [MOCK_AGENT, "--scenario", preset.scenario, ...(preset.args ?? [])],
    }
  }
  plugins["@core/acp-runtime"] = {
    enabled: true,
    ...(opts.acpConcurrency === undefined
      ? {}
      : { acpConcurrency: opts.acpConcurrency }),
    ...(Object.keys(overrides).length > 0
      ? { presetOverrides: overrides }
      : {}),
  }
  for (const [id, entry] of Object.entries(opts.extraOverlayPlugins ?? {})) {
    plugins[id] = entry
  }
  const overlayPath = path.join(
    opts.homeDir,
    "profiles",
    `${opts.profile ?? "web"}.cordis.patch.yml`,
  )
  let existing: Record<string, unknown> = {}
  if (existsSync(overlayPath)) {
    const parsed: unknown = parse(readFileSync(overlayPath, "utf8"))
    if (
      parsed !== null &&
      typeof parsed === "object" &&
      !Array.isArray(parsed)
    ) {
      existing = parsed as Record<string, unknown>
    }
  }
  const mergedPlugins: Record<string, unknown> = {
    ...((typeof existing.plugins === "object" && existing.plugins !== null
      ? existing.plugins
      : {}) as Record<string, unknown>),
  }
  for (const [id, entry] of Object.entries(plugins)) {
    const prior = mergedPlugins[id]
    mergedPlugins[id] =
      prior !== null && typeof prior === "object" && !Array.isArray(prior)
        ? { ...(prior as Record<string, unknown>), ...entry }
        : entry
  }
  const overlayDir = path.dirname(overlayPath)
  mkdirSync(overlayDir, { recursive: true })
  writeFileSync(
    overlayPath,
    stringify({ ...existing, plugins: mergedPlugins }, { lineWidth: 0 }),
    "utf8",
  )
}

/** Spawn the built daemon CLI and wait for readiness. */
export async function startDaemon(opts: DaemonOptions): Promise<DaemonProcess> {
  writeOverlay(opts)
  const proc = spawn(
    process.execPath,
    [
      DAEMON_CLI,
      "--profile",
      opts.profile ?? "web",
      "--host",
      "127.0.0.1",
      "--port",
      String(opts.port),
      "--home",
      opts.homeDir,
      "--token",
      TEST_TOKEN,
    ],
    {
      env: {
        ...process.env,
        ...opts.env,
        ...(opts.preload
          ? {
              NODE_OPTIONS: `${process.env.NODE_OPTIONS ?? ""} --import=${opts.preload}`,
            }
          : {}),
        HOME: opts.homeDir,
        HEPH_HOME: opts.homeDir,
      },
      stdio: ["ignore", "pipe", "pipe"],
    },
  )
  const url = await new Promise<string>((resolve, reject) => {
    const timer = setTimeout(
      () => reject(new Error("daemon did not announce its URL in time")),
      30_000,
    )
    let buffered = ""
    let errBuffered = ""
    const onData = (chunk: Buffer) => {
      buffered += chunk.toString("utf8")
      const match = /heph-workd listening on (http:\/\/\S+)/.exec(buffered)
      if (match !== null) {
        clearTimeout(timer)
        proc.stdout?.off("data", onData)
        resolve(match[1])
      }
    }
    proc.stdout?.on("data", onData)
    proc.stderr?.on("data", (chunk: Buffer) => {
      const text = chunk.toString("utf8")
      errBuffered += text
      // Surface daemon crashes/diagnostics into the Playwright report.
      process.stderr.write(`[heph-workd] ${text}`)
    })
    proc.once("error", (error) => {
      clearTimeout(timer)
      reject(error)
    })
    proc.once("exit", (code) => {
      clearTimeout(timer)
      reject(
        new Error(
          `daemon exited early with code ${code}${errBuffered === "" ? "" : `: ${errBuffered.slice(-2000)}`}`,
        ),
      )
    })
  }).catch(async (error) => {
    await stopDaemon(proc)
    throw error
  })
  const daemon: DaemonProcess = {
    url,
    homeDir: opts.homeDir,
    proc,
    rpc: (method, params) => rpcCall(url, method, params),
    cli: (args) =>
      runCli(opts.homeDir, ["--profile", opts.profile ?? "web", ...args]),
    stop: () => stopDaemon(proc),
  }
  try {
    await rpcCall(url, "daemon.health")
  } catch (error) {
    await daemon.stop()
    throw error
  }
  return daemon
}

export async function rpcCall<T>(
  url: string,
  method: string,
  params?: Record<string, unknown>,
): Promise<T> {
  const response = await fetch(`${url}/api/rpc`, {
    method: "POST",
    headers: {
      authorization: `Bearer ${TEST_TOKEN}`,
      "content-type": "application/json",
    },
    body: JSON.stringify({ id: "1", method, params: params ?? {} }),
  })
  if (response.status !== 200) {
    throw new Error(`rpc ${method} http ${response.status}`)
  }
  const envelope = (await response.json()) as {
    result?: T
    error?: { message: string }
  }
  if (envelope.error !== undefined) {
    throw new Error(`rpc ${method} failed: ${envelope.error.message}`)
  }
  return envelope.result as T
}

/** Run a `heph-workd` subcommand (plugin add/remove) against a home. */
export async function runCli(homeDir: string, args: string[]): Promise<string> {
  return await new Promise((resolve, reject) => {
    const child = spawn(
      process.execPath,
      [DAEMON_CLI, "--home", homeDir, ...args],
      { stdio: ["ignore", "pipe", "pipe"] },
    )
    let out = ""
    let err = ""
    child.stdout?.on("data", (chunk: Buffer) => {
      out += chunk.toString("utf8")
    })
    child.stderr?.on("data", (chunk: Buffer) => {
      err += chunk.toString("utf8")
    })
    child.once("exit", (code) => {
      if (code === 0) resolve(out)
      else reject(new Error(`cli ${args.join(" ")} exited ${code}: ${err}`))
    })
  })
}

async function stopDaemon(proc: ChildProcess): Promise<void> {
  if (!proc.pid || proc.exitCode !== null || proc.signalCode !== null) return
  await new Promise<void>((resolve) => {
    // 'close' also fires when stdio drains after exit; belt and braces.
    proc.once("exit", () => resolve())
    proc.once("close", () => resolve())
    proc.kill("SIGTERM")
    setTimeout(() => {
      if (proc.exitCode === null && proc.signalCode === null) {
        proc.kill("SIGKILL")
      }
    }, 8_000)
  })
}

/** Remove a temp root created with `tmpRoot`; tolerates late writers. */
export function rmTmp(root: string): void {
  try {
    rmSync(root, { recursive: true, force: true })
  } catch {
    setTimeout(() => {
      try {
        rmSync(root, { recursive: true, force: true })
      } catch {
        // A straggling child still holds the dir; the OS tmp cleans up.
      }
    }, 2000).unref()
  }
}

/** Init a minimal git repo the worktree plugin can branch from. */
export async function initGitRepo(dir: string): Promise<void> {
  mkdirSync(dir, { recursive: true })
  writeFileSync(path.join(dir, "README.md"), "# e2e\n", "utf8")
  const { execFile } = await import("node:child_process")
  const { promisify } = await import("node:util")
  const run = promisify(execFile)
  await run("git", ["init", "-b", "main"], { cwd: dir })
  await run("git", ["config", "user.email", "e2e@example.com"], { cwd: dir })
  await run("git", ["config", "user.name", "e2e"], { cwd: dir })
  await run("git", ["add", "."], { cwd: dir })
  await run("git", ["commit", "-m", "init"], { cwd: dir })
}

/** Seed one git workspace + agents + channels/threads over the RPC API. */
export interface SeedInput {
  daemonUrl: string
  repoPath: string
  agents: Array<{
    name: string
    providerId: string
    permissionPolicy?: "readonly" | "ask" | "accept_edits" | "full_access"
  }>
}

export interface SeedOutput {
  workspaceId: string
  agentIds: Record<string, string>
  dmChannelIds: Record<string, string>
  dmThreadIds: Record<string, string>
  channel: { id: string; threadId: string }
}

export async function seedWorkbench(input: SeedInput): Promise<SeedOutput> {
  const workspace = await rpcCall<{ id: string }>(
    input.daemonUrl,
    "workspace.create",
    {
      name: "e2e",
      rootPath: input.repoPath,
    },
  )
  const agentIds: Record<string, string> = {}
  for (const agent of input.agents) {
    const created = await rpcCall<{ id: string }>(
      input.daemonUrl,
      "agent.create",
      {
        workspaceId: workspace.id,
        name: agent.name,
        providerId: agent.providerId,
        // "ask" everywhere: only a human-escalation policy guarantees the
        // mock's permission request lands in Needs you (full_access would
        // auto-allow it before any gate is raised).
        permissionPolicy: agent.permissionPolicy ?? "ask",
      },
    )
    agentIds[agent.name] = created.id
  }
  const dmChannelIds: Record<string, string> = {}
  const dmThreadIds: Record<string, string> = {}
  for (const agent of input.agents) {
    const channel = await rpcCall<{ id: string }>(
      input.daemonUrl,
      "channel.create",
      {
        workspaceId: workspace.id,
        kind: "dm",
        name: `dm:${agent.name}`,
        leadAgentId: agentIds[agent.name],
        memberAgentIds: [agentIds[agent.name]],
      },
    )
    dmChannelIds[agent.name] = channel.id
    const thread = await rpcCall<{ id: string }>(
      input.daemonUrl,
      "thread.create",
      {
        channelId: channel.id,
        workspaceId: workspace.id,
        repoPath: input.repoPath,
      },
    )
    dmThreadIds[agent.name] = thread.id
  }
  const channel = await rpcCall<{ id: string }>(
    input.daemonUrl,
    "channel.create",
    {
      workspaceId: workspace.id,
      kind: "channel",
      name: "build",
      leadAgentId: agentIds[input.agents[0].name],
      memberAgentIds: input.agents.map((agent) => agentIds[agent.name]),
    },
  )
  const thread = await rpcCall<{ id: string }>(
    input.daemonUrl,
    "thread.create",
    {
      channelId: channel.id,
      workspaceId: workspace.id,
    },
  )
  return {
    workspaceId: workspace.id,
    agentIds,
    dmChannelIds,
    dmThreadIds,
    channel: { id: channel.id, threadId: thread.id },
  }
}

/** Wait until `predicate` holds (polls every 100ms, bounded). */
export async function waitFor(
  predicate: () => boolean | Promise<boolean>,
  timeoutMs = 30_000,
  label = "condition",
): Promise<void> {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (await predicate()) return
    await new Promise((resolve) => setTimeout(resolve, 100))
  }
  throw new Error(`timeout waiting for ${label}`)
}
