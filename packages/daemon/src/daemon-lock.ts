import { randomUUID } from "node:crypto"
import {
  linkSync,
  readFileSync,
  renameSync,
  rmSync,
  unlinkSync,
  writeFileSync,
} from "node:fs"
import path from "node:path"
import { z } from "zod"
import { getProcessStartedAt, processIdentity } from "./process-identity.js"

export const DAEMON_PROTOCOL_VERSION = 2
export const DAEMON_APP_VERSION = "2.0.0"

const Identity = z.object({
  pid: z.int().positive().max(0x7fffffff),
  daemonInstanceId: z.string().min(1),
  // Zero means the OS cannot supply a timestamp. Never signal such a PID.
  processStartedAt: z.int().nonnegative().default(0),
})

const Owner = Identity.extend({
  ownerKind: z.enum(["desktop-managed", "standalone"]),
  buildFingerprint: z.string().min(1),
  appVersion: z.string().min(1),
  protocolVersion: z.int().positive(),
  port: z.int().min(0).max(65535),
  url: z.url({ protocol: /^http$/ }),
})

export type DaemonOwner = z.output<typeof Owner>

export class DaemonLockUnavailableError extends Error {
  constructor(readonly owner?: z.output<typeof Identity>) {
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
    return Identity.loose().parse(JSON.parse(readFileSync(file, "utf8")))
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined
    throw new DaemonLockUnavailableError()
  }
}

export function readDaemonLock(homeDir: string): DaemonOwner | undefined {
  const identity = readOwner(path.join(homeDir, "daemon.lock"))
  if (!identity) return
  const parsed = Owner.safeParse(identity)
  if (parsed.success) return parsed.data
  // An incomplete record can only be reclaimed after confirming owner death.
  if (processIdentity(identity) !== "stale")
    throw new DaemonLockUnavailableError(identity)
}

export function acquireDaemonLock(
  homeDir: string,
  daemonInstanceId: string,
  options: Pick<DaemonOwner, "ownerKind" | "buildFingerprint" | "port"> & {
    host: string
  },
) {
  const file = path.join(homeDir, "daemon.lock")
  const { host, ...metadata } = options
  const hostname =
    host.includes(":") && !host.startsWith("[") ? `[${host}]` : host
  const owner: DaemonOwner = {
    ...metadata,
    pid: process.pid,
    processStartedAt: getProcessStartedAt(process.pid) ?? 0,
    daemonInstanceId,
    appVersion: DAEMON_APP_VERSION,
    protocolVersion: DAEMON_PROTOCOL_VERSION,
    url: `http://${hostname || "127.0.0.1"}:${metadata.port}`,
  }
  // Publish fully written records. A crash during serialization must never
  // leave an empty, permanently unreadable lock at the discovery path.
  function publish(replace: boolean) {
    const temporary = `${file}.${randomUUID()}`
    writeFileSync(temporary, JSON.stringify(owner), { flag: "wx", mode: 0o600 })
    try {
      if (replace) renameSync(temporary, file)
      else linkSync(temporary, file)
    } finally {
      rmSync(temporary, { force: true })
    }
  }
  const existing = readOwner(file)
  if (existing) {
    if (processIdentity(existing) !== "stale")
      throw new DaemonLockUnavailableError(existing)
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
    publish(false)
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "EEXIST")
      throw new DaemonLockUnavailableError(readOwner(file))
    throw error
  }
  return Object.assign(owner, {
    updateAddress(port: number, url: string) {
      if (readOwner(file)?.daemonInstanceId !== daemonInstanceId)
        throw new DaemonLockUnavailableError()
      if (owner.port === port && owner.url === url) return
      Object.assign(owner, { port, url })
      publish(true)
    },
    release() {
      if (readOwner(file)?.daemonInstanceId === daemonInstanceId)
        unlinkSync(file)
    },
  })
}
