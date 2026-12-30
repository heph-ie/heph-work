import {
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs"
import { tmpdir } from "node:os"
import path from "node:path"
import { afterEach, expect, it, vi } from "vitest"
import {
  acquireDaemonLock,
  DAEMON_APP_VERSION,
  DAEMON_PROTOCOL_VERSION,
  DaemonLockUnavailableError,
  readDaemonLock,
} from "./daemon-lock.js"
import { getProcessStartedAt, processIdentity } from "./process-identity.js"

const ps = vi.hoisted(() => vi.fn())
vi.mock("node:child_process", () => ({ execFileSync: ps }))

const options = {
  ownerKind: "desktop-managed",
  buildFingerprint: "build",
  host: "::1",
  port: 0,
} as const

function setup() {
  const home = mkdtempSync(path.join(tmpdir(), "daemon-owner-"))
  const file = path.join(home, "daemon.lock")
  ps.mockReturnValue("Wed Dec 30 12:03:07 2026  \n")
  vi.spyOn(process, "platform", "get").mockReturnValue("darwin")
  return { home, file }
}

afterEach(() => {
  vi.restoreAllMocks()
  ps.mockReset()
})

it("reports the same app version as the desktop packager", () => {
  const manifest = new URL("../../../package.json", import.meta.url)
  expect(DAEMON_APP_VERSION).toBe(
    JSON.parse(readFileSync(manifest, "utf8")).version,
  )
})

it("publishes a private lock and updates ephemeral ports without relinquishing ownership", ({
  onTestFinished,
}) => {
  const { home, file } = setup()
  onTestFinished(() => rmSync(home, { recursive: true }))
  const lock = acquireDaemonLock(home, "first", options)
  const owner = {
    pid: process.pid,
    processStartedAt: Date.UTC(2026, 11, 30, 12, 3, 7),
    daemonInstanceId: "first",
    ownerKind: "desktop-managed",
    buildFingerprint: "build",
    appVersion: DAEMON_APP_VERSION,
    protocolVersion: DAEMON_PROTOCOL_VERSION,
    port: 0,
    url: "http://[::1]:0",
  }
  expect(readDaemonLock(home)).toEqual(owner)
  expect(processIdentity(owner)).toBe("verified")
  lock.updateAddress(3333, "http://[::1]:3333")
  expect(readDaemonLock(home)).toEqual({
    ...owner,
    port: 3333,
    url: "http://[::1]:3333",
  })
  expect(statSync(file).mode & 0o777).toBe(0o600)
  expect(() => acquireDaemonLock(home, "second", options)).toThrow(
    DaemonLockUnavailableError,
  )
  lock.release()
  lock.release()
  expect(readDaemonLock(home)).toBeUndefined()
})

it("recognizes reused PIDs and preserves the replacement lock on late release", ({
  onTestFinished,
}) => {
  const { home } = setup()
  onTestFinished(() => rmSync(home, { recursive: true }))
  const old = acquireDaemonLock(home, "old", options)
  ps.mockReturnValue("Wed Dec 30 12:03:08 2026")
  expect(processIdentity(old)).toBe("stale")
  const fresh = acquireDaemonLock(home, "new", options)
  expect(() => old.updateAddress(123, "http://localhost:123")).toThrow(
    DaemonLockUnavailableError,
  )
  old.release()
  expect(readDaemonLock(home)?.daemonInstanceId).toBe("new")
  fresh.release()
})

it("refuses to reclaim or verify an uninspectable live owner", ({
  onTestFinished,
}) => {
  const { home, file } = setup()
  onTestFinished(() => rmSync(home, { recursive: true }))
  const lock = acquireDaemonLock(home, "owner", options)
  ps.mockImplementation(() => {
    throw new Error("access denied")
  })
  expect(getProcessStartedAt(process.pid)).toBeUndefined()
  expect(processIdentity(lock)).toBe("unknown")
  expect(() => acquireDaemonLock(home, "second", options)).toThrow(
    DaemonLockUnavailableError,
  )
  lock.release()
  const fallback = acquireDaemonLock(home, "unknown", options)
  expect(fallback.processStartedAt).toBe(0)
  expect(processIdentity(fallback)).toBe("unknown")
  fallback.release()
  writeFileSync(file, "{}")
  expect(() => readDaemonLock(home)).toThrow(DaemonLockUnavailableError)
  expect(() => acquireDaemonLock(home, "second", options)).toThrow(
    DaemonLockUnavailableError,
  )
})

it("distinguishes missing processes from permission failures", () => {
  const owner = { pid: 123, processStartedAt: 1 }
  const kill = vi
    .spyOn(process, "kill")
    .mockImplementationOnce(() => {
      throw Object.assign(new Error("permission denied"), { code: "EPERM" })
    })
    .mockImplementationOnce(() => {
      throw Object.assign(new Error("no such process"), { code: "ESRCH" })
    })
  expect(processIdentity(owner)).toBe("unknown")
  expect(processIdentity(owner)).toBe("stale")
  expect(processIdentity({ ...owner, pid: -1 })).toBe("unknown")
  expect(kill.mock.calls).toEqual([
    [123, 0],
    [123, 0],
  ])
})
