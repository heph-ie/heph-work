import { runSubprocess } from "@heph/node-kit/exec"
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

export async function precheck(
  command: string,
  cwd: string,
  signal: AbortSignal,
) {
  signal.throwIfAborted()
  try {
    const { stopped, code, termination } = await runSubprocess(command, [], {
      cwd,
      shell: true,
      signal,
      timeoutMs: 60_000,
      capture: false,
    })
    if (stopped === "cancelled") return "Precheck cancelled"
    if (stopped === "timeout") return "Precheck timed out after 60s"
    if (code !== 0) return `Precheck exited with ${code ?? termination}`
  } catch (error) {
    return error instanceof Error ? error.message : String(error)
  }
}
