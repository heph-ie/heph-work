import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import os from "node:os"
import path from "node:path"
import { afterEach, describe, expect, it, vi } from "vitest"
import { DaemonLauncher, resolveDaemonEntry } from "./daemon-launcher.js"
import { QuitController } from "./lifecycle.js"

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

    const app = { quit: vi.fn() }
    const controller = new QuitController(launcher, app)
    const event = { preventDefault: vi.fn() }
    const stop = vi.spyOn(launcher, "stopDaemon")
    expect(await launcher.probeHealth(daemon.token)).toBe(true)
    const shutdown = controller.beforeQuit(event)
    await controller.beforeQuit(event)
    expect(controller.quitting).toBe(true)
    expect(app.quit).not.toHaveBeenCalled()
    await shutdown
    await controller.beforeQuit(event)
    expect(event.preventDefault).toHaveBeenCalledTimes(2)
    expect(stop).toHaveBeenCalledOnce()
    expect(app.quit).toHaveBeenCalledOnce()
    expect(await launcher.probeHealth(daemon.token)).toBe(false)
  })

  it("cancels boot and reaps the detached child before quitting", async () => {
    const homeDir = tmpHome()
    const daemonEntry = path.join(homeDir, "slow.cjs")
    const pidFile = path.join(homeDir, "started")
    writeFileSync(
      daemonEntry,
      `
      process.on("SIGTERM", () => {})
      require("node:fs").writeFileSync(${JSON.stringify(pidFile)}, String(process.pid))
      setTimeout(() => process.exit(1), 30000)
    `,
    )
    const launcher = new DaemonLauncher({ homeDir, daemonEntry })
    launchers.push(launcher)
    const startup = expect(launcher.ensureDaemon()).rejects.toMatchObject({
      name: "AbortError",
    })
    const pid = await vi.waitFor(() => Number(readFileSync(pidFile, "utf8")), {
      timeout: 5000,
    })
    expect(pid).toBeGreaterThan(1)
    const app = { quit: vi.fn() }
    await new QuitController(launcher, app).beforeQuit({
      preventDefault: vi.fn(),
    })
    expect(app.quit).toHaveBeenCalledOnce()
    expect(() => process.kill(pid, 0)).toThrow(
      expect.objectContaining({ code: "ESRCH" }),
    )
    await startup
  }, 12000)

  it("allows Electron to exit if shutdown stalls", async () => {
    vi.useFakeTimers()
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {})
    try {
      const app = { quit: vi.fn() }
      const controller = new QuitController(
        { stopDaemon: () => new Promise<void>(() => {}) },
        app,
      )
      const done = controller.beforeQuit({ preventDefault: vi.fn() })
      await vi.advanceTimersByTimeAsync(18_000)
      await done
      expect(app.quit).toHaveBeenCalledOnce()
      expect(warn).toHaveBeenCalledOnce()
    } finally {
      vi.useRealTimers()
      warn.mockRestore()
    }
  })
})
