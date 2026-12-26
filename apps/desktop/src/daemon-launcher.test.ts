import { mkdtempSync, rmSync } from "node:fs"
import os from "node:os"
import path from "node:path"
import { afterEach, describe, expect, it } from "vitest"
import { DaemonLauncher, resolveDaemonEntry } from "./daemon-launcher.js"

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
  it("resolves the built heph-workd entry from the workspace", () => {
    const entry = resolveDaemonEntry(import.meta.url)
    expect(entry.endsWith(path.join("dist", "cli.js"))).toBe(true)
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
