import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs"
import os from "node:os"
import path from "node:path"
import { afterEach, describe, expect, it, vi } from "vitest"
import {
  DaemonLauncher,
  defaultDaemonHomeDir,
  expectedFingerprint,
  resolveDaemonEntry,
} from "./daemon-launcher.js"

const buildFingerprint = await expectedFingerprint()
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

  it("shares concurrent attachment and persists the live identity", async () => {
    const homeDir = tmpHome()
    writeFileSync(path.join(homeDir, "daemon.token"), "test-key")
    const identity = { pid: 421, daemonInstanceId: "live" }
    const probe = vi.fn(async () =>
      Response.json({
        result: { status: "ok", buildFingerprint, ...identity },
      }),
    )
    const launcher = new DaemonLauncher({ homeDir, fetchImpl: probe })
    const [first, second] = await Promise.all([
      launcher.ensureDaemon(),
      launcher.ensureDaemon(),
    ])
    expect(probe).toHaveBeenCalledTimes(1)
    expect(first).toBe(second)
    expect(first).toMatchObject(identity)
    expect(
      JSON.parse(readFileSync(path.join(homeDir, "daemon.json"), "utf8")),
    ).toMatchObject(identity)
  })

  it.each(["other-bundle", undefined])(
    "flags a stale build (%s) without adopting or stopping it",
    async (staleBuild) => {
      const homeDir = tmpHome()
      writeFileSync(path.join(homeDir, "daemon.token"), "test-key")
      const identity = { pid: 421, daemonInstanceId: "stale" }
      const launcher = new DaemonLauncher({
        homeDir,
        fetchImpl: async () =>
          Response.json({
            result: { status: "ok", buildFingerprint: staleBuild, ...identity },
          }),
      })
      writeFileSync(
        path.join(homeDir, "daemon.json"),
        JSON.stringify({
          url: launcher.url,
          port: 8787,
          ...identity,
        }),
      )
      writeFileSync(path.join(homeDir, "daemon.lock"), JSON.stringify(identity))
      const kill = vi.spyOn(process, "kill").mockReturnValue(true)
      try {
        await expect(launcher.ensureDaemon()).rejects.toThrow(
          "Daemon version mismatch",
        )
        await launcher.stopDaemon()
        expect(kill).not.toHaveBeenCalled()
      } finally {
        kill.mockRestore()
      }
    },
  )

  it("blocks activation while stopping and retries after a failed restart", async () => {
    const homeDir = tmpHome()
    const launcher = new DaemonLauncher({
      homeDir,
      fetchImpl: async () =>
        Response.json({
          result: {
            status: "ok",
            buildFingerprint,
            pid: 421,
            daemonInstanceId: "new",
          },
        }),
    })
    const stop = launcher.stopDaemon()
    expect(launcher.stopDaemon()).toBe(stop)
    await expect(launcher.ensureDaemon()).rejects.toThrow("stopping")
    await stop
    await expect(launcher.restartDaemon()).rejects.toThrow("token missing")
    writeFileSync(path.join(homeDir, "daemon.token"), "test-key")
    expect(await launcher.ensureDaemon()).toMatchObject({
      daemonInstanceId: "new",
    })
  })

  it.each([
    { pid: 421, daemonInstanceId: "replacement" },
    { pid: 422, daemonInstanceId: "old" },
    null,
  ])(
    "never signals a cached PID on identity mismatch or outage %j",
    async (identity) => {
      const homeDir = tmpHome()
      writeFileSync(path.join(homeDir, "daemon.token"), "test-key")
      let initial = true
      const original = { pid: 421, daemonInstanceId: "old" }
      const launcher = new DaemonLauncher({
        homeDir,
        fetchImpl: async () => {
          if (initial)
            return Response.json({
              result: { status: "ok", buildFingerprint, ...original },
            })
          if (!identity) throw new Error("offline")
          return Response.json({
            result: { status: "ok", buildFingerprint, ...identity },
          })
        },
      })
      await launcher.ensureDaemon()
      initial = false
      writeFileSync(path.join(homeDir, "daemon.lock"), JSON.stringify(original))
      const kill = vi.spyOn(process, "kill").mockImplementation(() => {
        throw new Error("unexpected signal")
      })
      try {
        await launcher.stopDaemon()
        expect(kill).not.toHaveBeenCalled()
      } finally {
        kill.mockRestore()
      }
    },
  )

  it.each(["remote", "unowned"])(
    "does not stop a %s daemon even with matching credentials",
    async (kind) => {
      const homeDir = tmpHome()
      writeFileSync(path.join(homeDir, "daemon.token"), "test-key")
      const identity = { pid: 421, daemonInstanceId: "confirmed" }
      const launcher = new DaemonLauncher({
        homeDir,
        host: kind === "remote" ? "remote.invalid" : "127.0.0.1",
        fetchImpl: async () =>
          Response.json({
            result: { status: "ok", buildFingerprint, ...identity },
          }),
      })
      await launcher.ensureDaemon()
      if (kind === "remote")
        writeFileSync(
          path.join(homeDir, "daemon.lock"),
          JSON.stringify(identity),
        )
      const kill = vi.spyOn(process, "kill").mockImplementation(() => {
        throw new Error("unexpected signal")
      })
      try {
        await launcher.stopDaemon()
        expect(kill).not.toHaveBeenCalled()
      } finally {
        kill.mockRestore()
      }
    },
  )

  it("ignores the old healthy process and transient outages after restart", async () => {
    const homeDir = tmpHome()
    writeFileSync(path.join(homeDir, "daemon.token"), "test-key")
    const results = [
      { restarting: true, pid: 10, daemonInstanceId: "old" },
      { status: "ok", buildFingerprint, pid: 10, daemonInstanceId: "old" },
      null,
      { status: "ok", buildFingerprint, pid: 11, daemonInstanceId: "new" },
    ]
    const methods: string[] = []
    const launcher = new DaemonLauncher({
      homeDir,
      fetchImpl: async (url, init) => {
        expect(String(url)).not.toContain("test-key")
        expect(new Headers(init?.headers).get("authorization")).toBe(
          "Bearer test-key",
        )
        methods.push(JSON.parse(String(init?.body)).method)
        const result = results.shift()
        if (!result) throw new Error("offline")
        return Response.json({ result })
      },
    })
    const restart = launcher.restartDaemon()
    expect(launcher.ensureDaemon()).toBe(restart)
    expect(launcher.restartDaemon()).toBe(restart)
    expect(await restart).toMatchObject({ pid: 11, daemonInstanceId: "new" })
    expect(methods).toEqual([
      "daemon.restart",
      "daemon.health",
      "daemon.health",
      "daemon.health",
    ])
  })

  it.each(["managed", "attached"])(
    "restarts a %s daemon on a new healthy PID",
    {
      timeout: 130_000,
    },
    async (mode) => {
      const homeDir = tmpHome()
      const port = 41_000 + Math.floor(Math.random() * 2_000)
      const launcher = new DaemonLauncher({ homeDir, port })
      launchers.push(launcher)
      const first = await launcher.ensureDaemon()
      expect(first.pid).toBeGreaterThan(1)
      const state = path.join(homeDir, "daemon.json")
      const controller =
        mode === "attached" ? new DaemonLauncher({ homeDir, port }) : launcher
      if (mode === "attached") {
        rmSync(state)
        expect(await controller.ensureDaemon()).toMatchObject({
          pid: first.pid,
          daemonInstanceId: first.daemonInstanceId,
        })
      }
      const next = await controller.restartDaemon()
      expect(next.daemonInstanceId).not.toBe(first.daemonInstanceId)
      expect(next.reattached).toBe(false)
      expect(next.pid).toBeGreaterThan(1)
      expect(next.pid).not.toBe(first.pid)
      expect(() => process.kill(first.pid, 0)).toThrow(
        expect.objectContaining({ code: "ESRCH" }),
      )
      expect(await launcher.probeHealth(next.token)).toBe(true)
    },
  )

  it("spawns one detached daemon, reattaches instead of double-spawning, and survives window close", {
    timeout: 120_000,
  }, async () => {
    const homeDir = tmpHome()
    // Deterministic unassigned ports for the two launcher instances.
    const port = 39_000 + Math.floor(Math.random() * 2_000)
    const entry = resolveDaemonEntry(import.meta.url)

    const first = new DaemonLauncher({ homeDir, port, daemonEntry: entry })
    launchers.push(first)
    const [spawned, concurrent] = await Promise.all([
      first.ensureDaemon(),
      first.ensureDaemon(),
    ])
    expect(concurrent).toBe(spawned)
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

    // Minimizing to the background keeps the daemon healthy.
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
