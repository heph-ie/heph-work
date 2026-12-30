import { execFile, spawn } from "node:child_process"
import {
  closeSync,
  constants,
  fstatSync,
  lstatSync,
  openSync,
  readSync,
} from "node:fs"
import { join } from "node:path"
import { type ProjectConfig, ProjectConfigSchema } from "@heph/protocol"

const MAX_BYTES = 256 * 1024

export function readProjectFile(
  root: string,
  name: "heph.json" | ".worktreeinclude",
): { present: boolean; text?: string; warnings: string[] } {
  const path = join(root, name)
  try {
    const stat = lstatSync(path, { throwIfNoEntry: false })
    if (!stat) return { present: false, warnings: [] }
    if (!stat.isFile()) throw new Error("expected a regular file")
    const fd = openSync(
      path,
      constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
    )
    try {
      const file = fstatSync(fd)
      if (!file.isFile() || file.ino !== stat.ino || file.dev !== stat.dev)
        throw new Error("file changed during read")
      const limit = "exceeds 256 KiB limit"
      if (file.size > MAX_BYTES) throw new Error(limit)
      const buffer = Buffer.allocUnsafe(MAX_BYTES + 1)
      let size = 0
      while (size <= MAX_BYTES) {
        const bytes = readSync(fd, buffer, size, buffer.length - size, null)
        if (!bytes) break
        size += bytes
      }
      if (size > MAX_BYTES) throw new Error(limit)
      return {
        present: true,
        text: new TextDecoder("utf-8", { fatal: true }).decode(
          buffer.subarray(0, size),
        ),
        warnings: [],
      }
    } finally {
      closeSync(fd)
    }
  } catch (error) {
    return { present: true, warnings: [`${name}: ${String(error)}`] }
  }
}

export function parseProjectConfig(repoPath: string): {
  present: boolean
  config?: ProjectConfig
  warnings: string[]
} {
  const { present, text, warnings } = readProjectFile(repoPath, "heph.json")
  if (text === undefined) return { present, warnings }
  let raw: unknown
  try {
    raw = JSON.parse(text)
  } catch {
    return { present, warnings: ["heph.json: invalid JSON"] }
  }
  const result = ProjectConfigSchema.safeParse(raw)
  if (result.success) return { present, config: result.data, warnings }
  return {
    present,
    warnings: result.error.issues
      .slice(0, 10)
      .map(
        (issue) =>
          `heph.json ${issue.path.join(".")}: ${issue.message.slice(0, 240)}`,
      ),
  }
}

interface HookEnv {
  HEPH_ROOT_PATH: string
  HEPH_WORKTREE_PATH: string
  HEPH_WORKSPACE_NAME: string
}

export function runWorktreeHook(
  script: string,
  env: HookEnv,
  cwd: string,
  timeoutMs = 180_000,
  signal?: AbortSignal,
) {
  return new Promise<{ stdout: string; stderr: string }>((resolve, reject) => {
    signal?.throwIfAborted()
    const windows = process.platform === "win32"
    const child = spawn(
      windows ? "cmd.exe" : "bash",
      windows ? ["/d", "/s", "/c", script] : ["-e", "-c", script],
      {
        cwd,
        env: { ...process.env, ...env },
        detached: !windows,
        stdio: ["ignore", "pipe", "pipe"],
        windowsHide: true,
      },
    )
    const output = { stdout: "", stderr: "" }
    for (const stream of ["stdout", "stderr"] as const) {
      child[stream].setEncoding("utf8").on("data", (chunk: string) => {
        output[stream] = (output[stream] + chunk).slice(-32768)
      })
    }
    const finish = () => {
      clearTimeout(timer)
      signal?.removeEventListener("abort", abort)
    }
    let stopped: Error | undefined
    function stop(reason: string) {
      stopped = new Error(reason)
      finish()
      try {
        if (windows && child.pid) {
          execFile(
            join(
              process.env.SystemRoot ?? "C:\\Windows",
              "System32",
              "taskkill.exe",
            ),
            ["/pid", String(child.pid), "/t", "/f"],
            {
              windowsHide: true,
              timeout: 5000,
            },
            (error) => {
              if (error) child.kill("SIGKILL")
            },
          )
        } else if (child.pid) process.kill(-child.pid, "SIGKILL")
      } catch {
        child.kill("SIGKILL")
      }
      child.stdout.destroy()
      child.stderr.destroy()
      // Keep ownership until close confirms that the child has exited.
    }
    const abort = () => stop("Hook cancelled")
    const timer = setTimeout(
      () => stop(`Hook timed out after ${timeoutMs} ms`),
      timeoutMs,
    )
    signal?.addEventListener("abort", abort, { once: true })
    child.once("error", (error) => {
      finish()
      reject(error)
    })
    child.once("close", (code, termination) => {
      finish()
      if (stopped) reject(stopped)
      else if (code === 0) resolve(output)
      else reject(new Error(`Hook exited with ${code ?? termination}`))
    })
  })
}
