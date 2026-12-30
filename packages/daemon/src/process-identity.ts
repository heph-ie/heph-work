import { execFileSync } from "node:child_process"

export function getProcessStartedAt(pid: number): number | undefined {
  if (process.platform !== "darwin" && process.platform !== "linux") return
  try {
    // Fix locale and timezone so a desktop and CLI in different sessions
    // agree on the OS timestamp. Never look up ps on a plugin-modified PATH.
    const start = execFileSync(
      "/bin/ps",
      ["-p", String(pid), "-o", "lstart="],
      {
        encoding: "utf8",
        env: { LC_ALL: "C", TZ: "UTC0" },
        timeout: 1_000,
        stdio: ["ignore", "pipe", "ignore"],
      },
    ).trim()
    const timestamp = Date.parse(`${start} UTC`)
    if (Number.isFinite(timestamp)) return timestamp
  } catch {
    // A sandbox may allow signal 0 but deny process inspection.
  }
}

export function processIdentity(owner: {
  pid: number
  processStartedAt: number
}): "verified" | "unknown" | "stale" {
  const { pid, processStartedAt } = owner
  if (!Number.isInteger(pid) || pid <= 0 || pid > 0x7fffffff) return "unknown"
  try {
    process.kill(pid, 0)
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "ESRCH"
      ? "stale"
      : "unknown"
  }
  if (!processStartedAt) return "unknown"
  const actual = getProcessStartedAt(pid)
  if (actual === undefined) return "unknown"
  return actual === processStartedAt ? "verified" : "stale"
}
