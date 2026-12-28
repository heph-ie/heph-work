import { randomUUID } from "node:crypto"
import { readFileSync, unlinkSync, writeFileSync } from "node:fs"
import path from "node:path"
import { z } from "zod"

const Owner = z.object({
  pid: z.number().int().positive(),
  daemonInstanceId: z.string().min(1),
  startedAt: z.union([z.number(), z.string()]),
})

export class DaemonLockUnavailableError extends Error {
  constructor(readonly owner?: z.infer<typeof Owner>) {
    super(
      owner
        ? `Daemon already running (pid ${owner.pid})`
        : "Daemon lock unavailable",
    )
    this.name = "DaemonLockUnavailableError"
  }
}

function readOwner(file: string) {
  try {
    return Owner.parse(JSON.parse(readFileSync(file, "utf8")))
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined
    throw new DaemonLockUnavailableError()
  }
}

function isAlive(pid: number) {
  try {
    process.kill(pid, 0)
    return true
  } catch (error) {
    return (error as NodeJS.ErrnoException).code !== "ESRCH"
  }
}

export function acquireDaemonLock(
  homeDir: string,
  daemonInstanceId: string = randomUUID(),
) {
  const file = path.join(homeDir, "daemon.lock")
  const owner = { pid: process.pid, daemonInstanceId, startedAt: Date.now() }
  const create = () =>
    writeFileSync(file, JSON.stringify(owner), { flag: "wx", mode: 0o600 })
  try {
    create()
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error
    const existing = readOwner(file)
    if (existing) {
      if (isAlive(existing.pid)) throw new DaemonLockUnavailableError(existing)
      // Serialize competing stale-owner removals, then recheck identity.
      const guard = `${file}.reclaim`
      try {
        writeFileSync(guard, "", { flag: "wx" })
      } catch {
        throw new DaemonLockUnavailableError(existing)
      }
      try {
        if (readOwner(file)?.daemonInstanceId === existing.daemonInstanceId)
          unlinkSync(file)
      } finally {
        unlinkSync(guard)
      }
    }
    try {
      create()
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "EEXIST")
        throw new DaemonLockUnavailableError(readOwner(file))
      throw error
    }
  }
  return {
    ...owner,
    release() {
      if (readOwner(file)?.daemonInstanceId === daemonInstanceId)
        unlinkSync(file)
    },
  }
}
