import { type ChildProcess, execFile, spawn } from "node:child_process"
import { accessSync, constants, readdirSync, statSync } from "node:fs"
import { access, stat } from "node:fs/promises"
import { homedir } from "node:os"
import path from "node:path"

const windows = process.platform === "win32"

function latestNvmBin(root: string) {
  const versions = path.join(root, "versions/node")
  try {
    return readdirSync(versions)
      .filter((version) => /^v?\d+\.\d+\.\d+$/.test(version))
      .sort((a, b) => b.localeCompare(a, "en", { numeric: true }))
      .map((version) => path.join(versions, version, "bin"))
      .find((bin) => statSync(bin, { throwIfNoEntry: false })?.isDirectory())
  } catch {
    return undefined
  }
}

function standardDirs(env: NodeJS.ProcessEnv) {
  const home = (windows ? env.USERPROFILE : env.HOME) || homedir()
  const common = [
    path.join(home, ".local/bin"),
    path.join(home, ".opencode/bin"),
    path.join(home, ".npm-global/bin"),
    path.join(home, ".bun/bin"),
    path.join(home, ".cargo/bin"),
    env.PNPM_HOME,
  ]
  if (windows) {
    const local = env.LOCALAPPDATA || path.join(home, "AppData/Local")
    return [
      ...common,
      path.join(env.APPDATA || path.join(home, "AppData/Roaming"), "npm"),
      path.join(local, "pnpm"),
      path.join(local, "Volta/bin"),
      path.join(local, "Microsoft/WindowsApps"),
    ]
  }
  return [
    ...common,
    "/opt/homebrew/bin",
    "/usr/local/bin",
    path.join(env.XDG_DATA_HOME || path.join(home, ".local/share"), "pnpm"),
    process.platform === "darwin" ? path.join(home, "Library/pnpm") : undefined,
    path.join(home, ".volta/bin"),
    path.join(home, ".fnm/current/bin"),
    path.join(home, ".local/share/fnm/aliases/default/bin"),
    path.join(home, ".local/share/mise/shims"),
    path.join(home, ".asdf/shims"),
    latestNvmBin(env.NVM_DIR || path.join(home, ".nvm")),
  ]
}

/** Keep PATH precedence. Never implicitly search the current workspace. */
export function buildEnrichedPath(
  baseEnv: NodeJS.ProcessEnv = process.env,
  extraDirs: readonly string[] = [],
): string {
  const base = baseEnv.PATH ?? (windows ? baseEnv.Path : "") ?? ""
  const dirs = new Map<string, string>()
  for (const dir of [
    ...base.split(path.delimiter),
    ...extraDirs,
    ...standardDirs(baseEnv),
  ]) {
    if (
      !dir ||
      !path.isAbsolute(dir) ||
      dir.includes("\0") ||
      dir.includes(path.delimiter)
    )
      continue
    const key = path.resolve(dir)
    const id = windows ? key.toLowerCase() : key
    if (!dirs.has(id)) dirs.set(id, dir)
  }
  return [...dirs.values()].join(path.delimiter)
}

export interface ResolveExecutableOptions {
  env?: NodeJS.ProcessEnv
  extraDirs?: readonly string[]
  cwd?: string
}

// Expand PATHEXT directly, without passing command text to a shell or where.exe.
function suffixes(command: string, env: NodeJS.ProcessEnv) {
  if (!windows) return [""]
  const extensions = (env.PATHEXT || ".COM;.EXE;.BAT;.CMD")
    .toLowerCase()
    .split(";")
    .filter((ext) => /^\.[a-z0-9]+$/.test(ext))
  return extensions.includes(path.extname(command).toLowerCase())
    ? [""]
    : extensions
}

function* candidates(
  command: string,
  {
    env = process.env,
    extraDirs,
    cwd = process.cwd(),
  }: ResolveExecutableOptions,
) {
  if (!command.trim() || command.includes("\0")) return
  const explicit = command.includes("/") || command.includes("\\")
  const dirs = explicit
    ? [cwd]
    : buildEnrichedPath(env, extraDirs).split(path.delimiter).filter(Boolean)
  const extensions = suffixes(command, env)
  for (const dir of dirs)
    for (const ext of extensions) yield path.resolve(dir, command + ext)
}

export async function resolveExecutable(
  command: string,
  options: ResolveExecutableOptions = {},
): Promise<string | null> {
  for (const file of candidates(command, options)) {
    try {
      if (!(await stat(file)).isFile()) continue
      await access(file, constants.X_OK)
      return file
    } catch {
      // Missing or inaccessible candidates do not shadow later matches.
    }
  }
  return null
}

export function resolveExecutableSync(
  command: string,
  options: ResolveExecutableOptions = {},
): string | null {
  for (const file of candidates(command, options)) {
    try {
      if (!statSync(file).isFile()) continue
      accessSync(file, constants.X_OK)
      return file
    } catch {
      // Keep searching.
    }
  }
  return null
}

interface SubprocessOptions {
  cwd: string
  env?: NodeJS.ProcessEnv
  shell?: boolean
  windowsHide?: boolean
  timeoutMs: number
  signal?: AbortSignal
  capture: boolean
}

interface SubprocessResult {
  stdout: string
  stderr: string
  code: number | null
  termination: NodeJS.Signals | null
  stopped?: "cancelled" | "timeout"
}

function killTree(child: ChildProcess) {
  if (!child.pid) return
  try {
    if (windows) {
      execFile(
        path.join(
          process.env.SystemRoot ?? "C:\\Windows",
          "System32",
          "taskkill.exe",
        ),
        ["/pid", String(child.pid), "/t", "/f"],
        { windowsHide: true, timeout: 5000 },
        (error) => {
          if (error) child.kill("SIGKILL")
        },
      )
    } else process.kill(-child.pid, "SIGKILL")
  } catch {
    child.kill("SIGKILL")
  }
}

/** Keep ownership through close even on cancellation. Capture only stream tails. */
export function runSubprocess(
  command: string,
  args: readonly string[],
  { signal, timeoutMs, capture, ...options }: SubprocessOptions,
) {
  return new Promise<SubprocessResult>((resolve, reject) => {
    signal?.throwIfAborted()
    const child = spawn(command, args, {
      ...options,
      detached: !windows,
      stdio: capture ? ["ignore", "pipe", "pipe"] : "ignore",
    })
    const output = { stdout: "", stderr: "" }
    for (const stream of ["stdout", "stderr"] as const) {
      child[stream]?.setEncoding("utf8").on("data", (chunk: string) => {
        output[stream] = (output[stream] + chunk).slice(-32768)
      })
    }

    let stopped: SubprocessResult["stopped"]
    let failure: Error | undefined
    function stop(reason: "cancelled" | "timeout") {
      if (stopped || failure) return
      stopped = reason
      killTree(child)
      child.stdout?.destroy()
      child.stderr?.destroy()
    }
    const abort = () => stop("cancelled")
    const timer = setTimeout(() => stop("timeout"), timeoutMs)
    signal?.addEventListener("abort", abort, { once: true })
    child.once("error", (error) => {
      failure = error
    })
    child.once("close", (code, termination) => {
      clearTimeout(timer)
      signal?.removeEventListener("abort", abort)
      if (failure) reject(failure)
      else resolve({ ...output, stopped, code, termination })
    })
  })
}
