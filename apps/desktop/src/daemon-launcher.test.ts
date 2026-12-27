import {
  mkdirSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs"
import os from "node:os"
import path from "node:path"
import { afterEach, describe, expect, it } from "vitest"
import {
  DaemonLauncher,
  defaultDaemonHomeDir,
  resolveDaemonEntry,
} from "./daemon-launcher.js"

const tmpDirs: string[] = []
const launchers: DaemonLauncher[] = []

function tmpHome(): string {
  const dir = mkdtempSync(path.join(os.tmpdir(), "heph-desktop-"))
  tmpDirs.push(dir)
  return dir
}

afterEach(async () => {
  for (const launcher of launchers.splice(0)) {
    await launcher.stopDaemon()
  }
  for (const dir of tmpDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true })
  }
})

describe("Electron thin shell DaemonLauncher", () => {
  it("defaults daemon home to ~/.heph and respects HEPH_HOME", () => {
    expect(defaultDaemonHomeDir({})).toBe(path.join(os.homedir(), ".heph"))
    expect(defaultDaemonHomeDir({ HEPH_HOME: "/tmp/custom-heph" })).toBe(
      path.resolve("/tmp/custom-heph"),
    )
  })

  it("prefers packaged runtime cli.js when resourcesPath contains runtime", () => {
    const fakeResources = tmpHome()
    const packagedCli = path.join(
      fakeResources,
      "runtime",
      "packages",
      "daemon",
      "dist",
      "cli.js",
    )
    mkdirSync(path.dirname(packagedCli), { recursive: true })
    writeFileSync(packagedCli, "// packaged cli\n")
    expect(resolveDaemonEntry(import.meta.url, fakeResources)).toBe(
      realpathSync(packagedCli),
    )
  })

  it("resolves the built heph-workd entry from the workspace", () => {
    const entry = resolveDaemonEntry(import.meta.url, undefined)
    expect(entry.endsWith(path.join("dist", "cli.js"))).toBe(true)
  })

  it("restarts the recorded daemon on a new healthy PID", {
    timeout: 130_000,
  }, async () => {
    const launcher = new DaemonLauncher({
      homeDir: tmpHome(),
      port: 41_000 + Math.floor(Math.random() * 2_000),
    })
    launchers.push(launcher)
    const first = await launcher.ensureDaemon()
    expect(first.pid).toBeGreaterThan(1)
    const next = await launcher.restartDaemon()
    expect(next.reattached).toBe(false)
    expect(next.pid).toBeGreaterThan(1)
    expect(next.pid).not.toBe(first.pid)
    expect(() => process.kill(first.pid as number, 0)).toThrow(
      expect.objectContaining({ code: "ESRCH" }),
    )
    expect(await launcher.probeHealth(next.token)).toBe(true)
  })

  it("spawns one detached daemon, reattaches instead of double-spawning, and survives window close", {
    timeout: 120_000,
  }, async () => {
    const homeDir = tmpHome()
    // Deterministic unassigned ports for the two launcher instances.
    const port = 39_000 + Math.floor(Math.random() * 2_000)
    const entry = resolveDaemonEntry(import.meta.url)

    const first = new DaemonLauncher({ homeDir, port, daemonEntry: entry })
    launchers.push(first)
    const spawned = await first.ensureDaemon()
    expect(spawned.reattached).toBe(false)
    expect(spawned.pid).not.toBeNull()

    // A second launcher pointing at the same home dir must adopt the
    // same daemon (no duplicate spawn), per the reattach contract.
    const second = new DaemonLauncher({ homeDir, port, daemonEntry: entry })
    const reattached = await second.ensureDaemon()
    expect(reattached.reattached).toBe(true)
    expect(reattached.url).toBe(spawned.url)
    expect(reattached.pid).toBe(spawned.pid)
    expect(await second.probeHealth(spawned.token)).toBe(true)

    // "Window close": nobody stops the daemon — it must stay healthy.
    await new Promise((resolve) => setTimeout(resolve, 500))
    const stillAlive = await new DaemonLauncher({
      homeDir,
      port,
      daemonEntry: entry,
    }).probeHealth(spawned.token)
    expect(stillAlive).toBe(true)

    // Explicit teardown remains the only way to kill it.
    await first.stopDaemon()
    const afterStop = await second.probeHealth(spawned.token)
    expect(afterStop).toBe(false)
  })
})
