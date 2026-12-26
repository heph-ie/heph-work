import { mkdtempSync, rmSync } from "node:fs"
import os from "node:os"
import path from "node:path"
import { afterEach, describe, expect, it, vi } from "vitest"
import { DaemonLauncher, resolveDaemonEntry } from "./daemon-launcher.js"
import { onWindowAllClosed, quitAndStopDaemon } from "./lifecycle.js"

const tmpDirs: string[] = []
const launchers: DaemonLauncher[] = []

function tmpHome(): string {
  const dir = mkdtempSync(path.join(os.tmpdir(), "heph-lifecycle-"))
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

describe("Electron window/daemon lifecycle policy (BF-5)", () => {
  it("keeps the daemon alive across window close and stops only on explicit quit", {
    timeout: 120_000,
  }, async () => {
    const homeDir = tmpHome()
    const port = 41_000 + Math.floor(Math.random() * 2_000)
    const entry = resolveDaemonEntry(import.meta.url)
    const launcher = new DaemonLauncher({ homeDir, port, daemonEntry: entry })
    launchers.push(launcher)
    const daemon = await launcher.ensureDaemon()

    // Window close: the policy quits the app but must NOT stop the
    // daemon — it stays healthy on every platform.
    const app = { quit: vi.fn() }
    onWindowAllClosed(app)
    expect(app.quit).toHaveBeenCalledTimes(1)
    expect(await launcher.probeHealth(daemon.token)).toBe(true)

    // Even after the "app" quits, the detached daemon persists.
    await new Promise((resolve) => setTimeout(resolve, 300))
    expect(await launcher.probeHealth(daemon.token)).toBe(true)

    // Explicit "Quit & Stop Daemon" is the only daemon-stopping path.
    await quitAndStopDaemon(launcher, app)
    expect(app.quit).toHaveBeenCalledTimes(2)
    expect(await launcher.probeHealth(daemon.token)).toBe(false)
  })
})
