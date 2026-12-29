import { spawn } from "node:child_process"
import type { AutomationCreate } from "@heph/protocol"
import { Cron } from "croner"

export function nextRun({
  scheduleKind,
  cronExpr,
  timezone,
  enabled,
}: Pick<AutomationCreate, "scheduleKind" | "enabled"> & {
  cronExpr?: string | null
  timezone?: string | null
}) {
  if (timezone) {
    try {
      if (/^[+-]/.test(timezone)) throw new Error()
      new Intl.DateTimeFormat("en", { timeZone: timezone })
    } catch {
      throw new Error("Invalid IANA timezone")
    }
  }
  if (scheduleKind === "manual") return
  try {
    // Croner also accepts one-shot ISO timestamps. Only recurring rules belong here.
    if (!cronExpr || /^\s*\d{4}-\d{2}-\d{2}/.test(cronExpr)) throw new Error()
    const next = new Cron(cronExpr.trim(), {
      paused: true,
      timezone: timezone ?? undefined,
    }).nextRun()
    if (!next) throw new Error()
    return enabled ? next.toISOString() : undefined
  } catch {
    throw new Error("Invalid cron expression or no future occurrence")
  }
}

export function precheck(command: string, cwd: string, signal: AbortSignal) {
  return new Promise<string | undefined>((resolve) => {
    signal.throwIfAborted()
    const group = process.platform !== "win32"
    const child = spawn(command, {
      cwd,
      shell: true,
      detached: group,
      stdio: "ignore",
    })
    function finish(reason?: string) {
      clearTimeout(timer)
      signal.removeEventListener("abort", abort)
      resolve(reason)
    }
    function stop(reason: string) {
      try {
        if (group && child.pid) process.kill(-child.pid, "SIGKILL")
        else child.kill("SIGKILL")
      } catch {
        /* Process already exited. */
      }
      finish(reason)
    }
    const abort = () => stop("Precheck cancelled")
    const timer = setTimeout(() => stop("Precheck timed out after 60s"), 60000)
    signal.addEventListener("abort", abort, { once: true })
    child.once("error", (err) => finish(err.message))
    child.once("exit", (code, sig) =>
      finish(code === 0 ? undefined : `Precheck exited with ${code ?? sig}`),
    )
  })
}
