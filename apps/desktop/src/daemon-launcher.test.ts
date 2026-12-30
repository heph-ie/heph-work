import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  truncateSync,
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
  rotateDaemonLog,
} from "./daemon-launcher.js"

const buildFingerprint = await expectedFingerprint()
const tmpDirs: string[] = []
const launchers: DaemonLauncher[] = []

function tmpHome(): string {
  const dir = mkdtempSync(path.join(os.tmpdir(), "heph-desktop-"))
  tmpDirs.push(dir)
  return dir
}

function mockOwner(
  homeDir: string,
  overrides: Partial<import("@heph/daemon").DaemonOwner> = {},
) {
  const owner = {
    pid: process.pid,
    daemonInstanceId: "live",
    processStartedAt: 0,
    url: "http://127.0.0.1:8787",
    port: 8787,
    protocolVersion: 2,
    ownerKind: "standalone",
    appVersion: "2.0.0",
    buildFingerprint,
    ...overrides,
  }
  writeFileSync(path.join(homeDir, "daemon.token"), "test-key")
  writeFileSync(path.join(homeDir, "daemon.lock"), JSON.stringify(owner))
  return owner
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
    const identity = mockOwner(homeDir)
    const probe = vi.fn(async () =>
      Response.json({
        result: { status: "ok", ...identity },
      }),
    )
    const launcher = new DaemonLauncher({ homeDir, fetchImpl: probe })
    const [first, second] = await Promise.all([
      launcher.ensureDaemon(),
      launcher.ensureDaemon(),
    ])
    expect(probe).toHaveBeenCalledTimes(1)
    expect(first).toBe(second)
    const attached = {
      pid: identity.pid,
      daemonInstanceId: identity.daemonInstanceId,
    }
    expect(first).toMatchObject(attached)
    expect(
      JSON.parse(readFileSync(path.join(homeDir, "daemon.json"), "utf8")),
    ).toMatchObject(attached)
  })

  it("discovers an ephemeral standalone port without overriding an explicit port", async () => {
    const homeDir = tmpHome()
    const owner = mockOwner(homeDir, {
      port: 35123,
      url: "http://127.0.0.1:35123",
    })
    const fetchImpl = vi.fn(async () =>
      Response.json({ result: { ...owner, status: "ok" } }),
    )
    const launcher = new DaemonLauncher({ homeDir, fetchImpl })
    await expect(launcher.ensureDaemon()).resolves.toMatchObject({
      url: owner.url,
    })
    expect(launcher.url).toBe(owner.url)
    await launcher.stopDaemon()
    const explicit = new DaemonLauncher({ homeDir, port: 8787, fetchImpl })
    await expect(explicit.ensureDaemon()).rejects.toMatchObject({
      code: "unowned",
    })
    expect(fetchImpl).toHaveBeenCalledOnce()
  })

  it("reports a recoverable busy timeout at the readiness deadline without spawning", async () => {
    const homeDir = tmpHome()
    mockOwner(homeDir, { pid: process.ppid, ownerKind: "desktop-managed" })
    const clock = vi.spyOn(Date, "now")
    try {
      const launcher = new DaemonLauncher({
        homeDir,
        fetchImpl: async () => {
          clock.mockReturnValue(Date.now() + 90_001)
          throw new DOMException("busy", "TimeoutError")
        },
      })
      await expect(launcher.ensureDaemon()).rejects.toMatchObject({
        code: "busy_timeout",
        recoverable: true,
      })
      expect(existsSync(path.join(homeDir, "daemon.log"))).toBe(false)
    } finally {
      clock.mockRestore()
    }
  })

  it("retains a verified child after a non-abort boot timeout and confirms shutdown", async () => {
    const homeDir = tmpHome()
    const daemonEntry = path.join(homeDir, "slow.cjs")
    const lock = path.join(homeDir, "daemon.lock")
    const owner = mockOwner(homeDir, { ownerKind: "desktop-managed" })
    rmSync(lock)
    writeFileSync(
      daemonEntry,
      `
      const fs = require("node:fs")
      const lock = ${JSON.stringify(lock)}
      const owner = ${JSON.stringify(owner)}
      fs.writeFileSync(lock + ".tmp", JSON.stringify({...owner, pid: process.pid}))
      fs.renameSync(lock + ".tmp", lock)
      setInterval(() => { if (!fs.existsSync(lock)) process.exit(0) }, 25)
      setTimeout(() => process.exit(1), 10000)
    `,
    )
    const helper = await import(
      new URL("./process-identity.js", `file://${resolveDaemonEntry()}`).href
    )
    const verify = vi
      .spyOn(helper, "processIdentity")
      .mockReturnValue("verified")
    const now = vi.spyOn(Date, "now")
    const methods: string[] = []
    const launcher = new DaemonLauncher({
      homeDir,
      daemonEntry,
      fetchImpl: async (_, init) => {
        const { method, params } = JSON.parse(String(init?.body))
        methods.push(method)
        if (method === "daemon.health") {
          now.mockReturnValue(Date.now() + 90_001)
          throw new DOMException("busy", "TimeoutError")
        }
        expect(params.daemonInstanceId).toBe(owner.daemonInstanceId)
        const current = JSON.parse(readFileSync(lock, "utf8"))
        rmSync(lock)
        return Response.json({
          result: { ...current, ok: true, stopping: true },
        })
      },
    })
    try {
      await expect(launcher.ensureDaemon()).rejects.toMatchObject({
        code: "busy_timeout",
      })
      now.mockRestore()
      await launcher.stopDaemon()
      expect(methods).toEqual(["daemon.health", "daemon.shutdown"])
      expect(existsSync(lock)).toBe(false)
    } finally {
      now.mockRestore()
      verify.mockRestore()
    }
  }, 15000)

  it("queues a single restart behind an active attach", async () => {
    const homeDir = tmpHome()
    const owner = mockOwner(homeDir)
    const launcher = new DaemonLauncher({
      homeDir,
      fetchImpl: async () =>
        Response.json({ result: { ...owner, status: "ok" } }),
    })
    const attach = launcher.ensureDaemon()
    const restart = launcher.restartDaemon()
    expect(launcher.restartDaemon()).toBe(restart)
    expect(launcher.ensureDaemon()).toBe(restart)
    await expect(attach).resolves.toMatchObject({ pid: owner.pid })
    await expect(restart).rejects.toMatchObject({ code: "unowned" })
  })

  it("cancels queued activation before stop and allows later reattachment", async () => {
    const homeDir = tmpHome()
    const owner = mockOwner(homeDir)
    const probe = vi.fn(async () =>
      Response.json({ result: { ...owner, status: "ok" } }),
    )
    const launcher = new DaemonLauncher({ homeDir, fetchImpl: probe })
    const attach = launcher.ensureDaemon()
    const restart = launcher.restartDaemon()
    await launcher.stopDaemon()
    await expect(attach).rejects.toMatchObject({ name: "AbortError" })
    await expect(restart).rejects.toMatchObject({ name: "AbortError" })
    expect(probe).not.toHaveBeenCalled()
    await expect(launcher.ensureDaemon()).resolves.toMatchObject({
      pid: owner.pid,
    })
  })

  it("fails closed when idle auto-upgrade shutdown is not acknowledged", async () => {
    const homeDir = tmpHome()
    const owner = mockOwner(homeDir, {
      pid: process.ppid,
      ownerKind: "desktop-managed",
      buildFingerprint: "old",
    })
    const launcher = new DaemonLauncher({
      homeDir,
      fetchImpl: async (_, init) => {
        const { method } = JSON.parse(String(init?.body))
        return method === "daemon.health"
          ? Response.json({
              result: { ...owner, status: "ok", restartSafe: true },
            })
          : Response.json({ error: "denied" })
      },
    })
    await expect(launcher.ensureDaemon()).rejects.toMatchObject({
      code: "unowned",
    })
    expect(existsSync(path.join(homeDir, "daemon.log"))).toBe(false)
  })

  it("waits out repeated busy probes without spawning a competing daemon", async () => {
    const homeDir = tmpHome()
    const owner = mockOwner(homeDir)
    const probe = vi
      .fn()
      .mockRejectedValueOnce(new DOMException("busy", "TimeoutError"))
      .mockRejectedValueOnce(new DOMException("busy", "TimeoutError"))
      .mockResolvedValue(Response.json({ result: { ...owner, status: "ok" } }))
    const launcher = new DaemonLauncher({ homeDir, fetchImpl: probe })
    await expect(launcher.ensureDaemon()).resolves.toMatchObject({
      reattached: true,
    })
    expect(probe).toHaveBeenCalledTimes(3)
    expect(existsSync(path.join(homeDir, "daemon.log"))).toBe(false)
  })

  it("blocks activation while stopping and retries after a failed restart", async () => {
    const homeDir = tmpHome()
    const owner = mockOwner(homeDir)
    const launcher = new DaemonLauncher({
      homeDir,
      fetchImpl: async () =>
        Response.json({ result: { status: "ok", ...owner } }),
    })
    const stop = launcher.stopDaemon()
    expect(launcher.stopDaemon()).toBe(stop)
    await expect(launcher.ensureDaemon()).rejects.toThrow("stopping")
    await stop
    await expect(launcher.restartDaemon()).rejects.toMatchObject({
      code: "unowned",
    })
    expect(await launcher.ensureDaemon()).toMatchObject({
      daemonInstanceId: "live",
    })
  })

  it.each(["remote", "standalone"])(
    "never stops or signals a %s daemon with matching credentials",
    async (kind) => {
      const homeDir = tmpHome()
      const owner = mockOwner(homeDir, {
        pid: process.ppid,
        ownerKind: kind === "remote" ? "desktop-managed" : "standalone",
      })
      const probe = vi.fn(async () =>
        Response.json({ result: { status: "ok", ...owner } }),
      )
      const launcher = new DaemonLauncher({
        homeDir,
        host: kind === "remote" ? "remote.invalid" : "127.0.0.1",
        fetchImpl: probe,
      })
      await launcher.ensureDaemon()
      const kill = vi.spyOn(process, "kill").mockReturnValue(true)
      try {
        await expect(launcher.restartDaemon()).rejects.toMatchObject({
          code: "unowned",
        })
        await launcher.stopDaemon()
        expect(kill).not.toHaveBeenCalled()
        expect(probe).toHaveBeenCalledOnce()
      } finally {
        kill.mockRestore()
      }
    },
  )

  it.each([
    { daemonInstanceId: "other" },
    { pid: 422 },
    { processStartedAt: 1 },
    { ownerKind: "standalone" as const },
  ])(
    "leaves the new owner alone when the attached identity changes %j",
    async (replacement) => {
      const homeDir = tmpHome()
      const owner = mockOwner(homeDir, {
        pid: process.ppid,
        ownerKind: "desktop-managed",
      })
      const probe = vi.fn(async () =>
        Response.json({ result: { ...owner, status: "ok" } }),
      )
      const launcher = new DaemonLauncher({ homeDir, fetchImpl: probe })
      await launcher.ensureDaemon()
      mockOwner(homeDir, {
        pid: process.ppid,
        ownerKind: "desktop-managed",
        ...replacement,
      })
      const kill = vi.spyOn(process, "kill").mockReturnValue(true)
      try {
        await launcher.stopDaemon()
        expect(kill).not.toHaveBeenCalled()
        expect(probe).toHaveBeenCalledOnce()
      } finally {
        kill.mockRestore()
      }
    },
  )

  it.each([true, false])(
    "defers a busy compatible upgrade (work admitted after health = %s)",
    async (race) => {
      const homeDir = tmpHome()
      const owner = mockOwner(homeDir, {
        pid: process.ppid,
        ownerKind: "desktop-managed",
        buildFingerprint: "old",
      })
      const probe = vi.fn(async (_url, init) => {
        const { method, params } = JSON.parse(init.body)
        if (method === "daemon.shutdown") {
          expect(params).toEqual({
            force: false,
            daemonInstanceId: owner.daemonInstanceId,
          })
          return Response.json({ result: { ok: false, busy: true } })
        }
        return Response.json({
          result: { ...owner, status: "ok", restartSafe: race },
        })
      })
      const launcher = new DaemonLauncher({ homeDir, fetchImpl: probe })
      await expect(launcher.ensureDaemon()).resolves.toMatchObject({
        updatePending: true,
        reattached: true,
      })
      expect(probe).toHaveBeenCalledTimes(race ? 2 : 1)
      expect(existsSync(path.join(homeDir, "daemon.log"))).toBe(false)
    },
  )

  it("refuses incompatible protocol without stopping an unattached daemon", async () => {
    const homeDir = tmpHome()
    const owner = mockOwner(homeDir, {
      pid: process.ppid,
      ownerKind: "desktop-managed",
      protocolVersion: 1,
    })
    const probe = vi.fn(async () =>
      Response.json({ result: { ...owner, status: "ok", restartSafe: true } }),
    )
    const launcher = new DaemonLauncher({ homeDir, fetchImpl: probe })
    await expect(launcher.ensureDaemon()).rejects.toMatchObject({
      code: "version_mismatch",
      recoverable: true,
    })
    await launcher.stopDaemon()
    expect(probe).toHaveBeenCalledOnce()
  })

  it("rejects authentication failure without fallback spawning", async () => {
    const homeDir = tmpHome()
    mockOwner(homeDir)
    const launcher = new DaemonLauncher({
      homeDir,
      fetchImpl: async () => new Response(null, { status: 401 }),
    })
    await expect(launcher.ensureDaemon()).rejects.toMatchObject({
      code: "auth_failed",
    })
    expect(existsSync(path.join(homeDir, "daemon.log"))).toBe(false)
  })

  it("will not signal unverifiable processes even when shutdown times out", async () => {
    const homeDir = tmpHome()
    mockOwner(homeDir, { pid: process.ppid, ownerKind: "desktop-managed" })
    const launcher = new DaemonLauncher({
      homeDir,
      fetchImpl: async () => {
        throw new DOMException("busy", "TimeoutError")
      },
    })
    const kill = vi.spyOn(process, "kill").mockReturnValue(true)
    try {
      await expect(launcher.restartDaemon()).rejects.toMatchObject({
        code: "unowned",
      })
      expect(kill.mock.calls.every(([, sig]) => sig === 0)).toBe(true)
    } finally {
      kill.mockRestore()
    }
  })

  it("re-verifies lock and process identity before TERM and KILL for a hung daemon", async () => {
    const homeDir = tmpHome()
    const pid = 999_999_999
    mockOwner(homeDir, {
      pid,
      processStartedAt: 42,
      ownerKind: "desktop-managed",
    })
    const helper = await import(
      new URL("./process-identity.js", `file://${resolveDaemonEntry()}`).href
    )
    const verify = vi
      .spyOn(helper, "processIdentity")
      .mockReturnValue("verified")
    const now = vi.spyOn(Date, "now")
    let current = Date.now()
    const kill = vi.spyOn(process, "kill").mockImplementation((_, sig) => {
      if (sig === "SIGKILL") throw new Error("verified kill reached")
      return true
    })
    const launcher = new DaemonLauncher({
      homeDir,
      fetchImpl: async () => {
        throw new DOMException("busy", "TimeoutError")
      },
    })
    try {
      now.mockImplementation(() => {
        current += 11_000
        return current
      })
      await expect(launcher.restartDaemon()).rejects.toThrow(
        "verified kill reached",
      )
      expect(kill.mock.calls).toEqual([
        [pid, "SIGTERM"],
        [pid, "SIGKILL"],
      ])
      expect(verify.mock.calls.length).toBeGreaterThanOrEqual(4)
    } finally {
      kill.mockRestore()
      verify.mockRestore()
      now.mockRestore()
    }
  })

  it("rotates only logs over 10 MiB and keeps five previous files", () => {
    const file = path.join(tmpHome(), "daemon.log")
    writeFileSync(file, "")
    truncateSync(file, 10 * 1024 * 1024)
    rotateDaemonLog(file)
    expect(existsSync(file)).toBe(true)
    truncateSync(file, 10 * 1024 * 1024 + 1)
    for (let i = 1; i <= 5; i++) writeFileSync(`${file}.${i}`, String(i))
    rotateDaemonLog(file)
    expect(existsSync(file)).toBe(false)
    expect(statSync(`${file}.1`).size).toBe(10 * 1024 * 1024 + 1)
    expect(readFileSync(`${file}.5`, "utf8")).toBe("4")
    expect(existsSync(`${file}.6`)).toBe(false)
  })

  it("upgrades an idle managed daemon using non-forced shutdown and a supervised fresh child", async () => {
    const homeDir = tmpHome()
    const port = 43_000 + Math.floor(Math.random() * 2_000)
    const original = new DaemonLauncher({ homeDir, port })
    launchers.push(original)
    const first = await original.ensureDaemon()
    const methods: string[] = []
    const launcher = new DaemonLauncher({
      homeDir,
      port,
      fetchImpl: async (url, init) => {
        const { method, params } = JSON.parse(String(init?.body))
        methods.push(method)
        if (
          method === "daemon.shutdown" &&
          params.daemonInstanceId === first.daemonInstanceId
        )
          expect(params.force).toBe(false)
        const res = await fetch(url, init)
        if (method !== "daemon.health") return res
        const data = await res.json()
        if (data.result?.daemonInstanceId === first.daemonInstanceId)
          data.result.buildFingerprint = "old"
        return Response.json(data, { status: res.status })
      },
    })
    launchers.push(launcher)
    const next = await launcher.ensureDaemon()
    expect(next).toMatchObject({ reattached: false, updatePending: false })
    expect(next.daemonInstanceId).not.toBe(first.daemonInstanceId)
    expect(methods).toContain("daemon.shutdown")
  }, 130_000)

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
        launchers.push(controller)
        rmSync(state)
        expect(await controller.ensureDaemon()).toMatchObject({
          pid: first.pid,
          daemonInstanceId: first.daemonInstanceId,
        })
      }
      const restart = controller.restartDaemon()
      expect(controller.restartDaemon()).toBe(restart)
      expect(controller.ensureDaemon()).toBe(restart)
      const next = await restart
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
