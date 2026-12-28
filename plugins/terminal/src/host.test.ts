import { once } from "node:events"
import { createServer } from "node:http"
import os from "node:os"
import type { HephHostContext, RpcMethodSpec } from "@heph/plugin-sdk/host"
import { expect, it, vi } from "vitest"
import { WebSocket } from "ws"
import hostPlugin from "./host.js"
import type { PtyHandle } from "./pty-host.js"
import { PtyHost } from "./pty-host.js"

it("passes the login shell to the PTY backend", () => {
  const backend = vi.fn(() => ({
    pid: 1,
    onData: vi.fn(),
    onExit: vi.fn(),
    kill: vi.fn(),
    write: vi.fn(),
    resize: vi.fn(),
  }))
  const host = new PtyHost(backend)
  const opts = { cwd: os.tmpdir(), cols: 80, rows: 24, shell: "/bin/zsh" }
  host.openShellPty(opts)
  expect(backend).toHaveBeenCalledWith(
    opts.shell,
    ["-l"],
    os.tmpdir(),
    80,
    24,
    expect.anything(),
  )
  expect(() => host.openShellPty({ ...opts, shell: "bad\0shell" })).toThrow()
})

it("notifies live and late PTY subscribers and expires exited handles", () => {
  vi.useFakeTimers()
  try {
    let exit: (code: number) => void = () => {}
    const host = new PtyHost(() => ({
      pid: 1,
      write: vi.fn(),
      resize: vi.fn(),
      kill: vi.fn(),
      onData: vi.fn(),
      onExit(listener) {
        exit = listener
      },
    }))
    const { ptyId } = host.openShellPty({ cwd: ".", cols: 80, rows: 24 })
    const live = vi.fn(),
      late = vi.fn()
    host.attach(ptyId, live)
    exit(0)
    exit(0)
    expect(host.list()).toEqual([])
    host.attach(ptyId, late)
    for (const listener of [live, late]) {
      expect(listener).toHaveBeenCalledExactlyOnceWith(
        `[process exited]${os.EOL}`,
      )
    }
    vi.advanceTimersByTime(30_000)
    expect(() => host.attach(ptyId, late)).toThrow(/unknown pty/)
  } finally {
    vi.useRealTimers()
  }
})

function mount(permissions: string[]) {
  const server = createServer()
  const methods = new Map<string, RpcMethodSpec>()
  const rpc: HephHostContext["rpc"] = {
    register(spec) {
      if (!permissions.includes("rpc")) throw new Error("missing rpc")
      methods.set(spec.method, spec)
    },
    async dispatch(method, params) {
      const spec = methods.get(method)
      if (!spec) throw new Error("missing method")
      return spec.handler(spec.inputSchema?.parse(params) ?? params)
    },
  }
  const http: HephHostContext["http"] = {
    register(spec) {
      if (spec.kind !== "ws" || !permissions.includes("ws"))
        throw new Error("missing ws")
      expect(spec.path).toBe("/api/pty")
      server.on("upgrade", spec.handler)
    },
  }
  const dispose = hostPlugin({ rpc, http } as HephHostContext)
  return { rpc, server, dispose }
}

it("requires only rpc and ws to open, reattach and dispose shells", async () => {
  expect(() => mount(["rpc"])).toThrow("missing ws")
  expect(() => mount(["ws"])).toThrow("missing rpc")
  const { rpc, server, dispose } = mount(["rpc", "ws"])
  const open = async () =>
    (await rpc.dispatch("pty.open", {
      shell: "/bin/sh",
      cwd: os.tmpdir(),
      cols: 80,
      rows: 24,
    })) as PtyHandle
  try {
    server.listen(0, "127.0.0.1")
    await once(server, "listening")
    const address = server.address()
    if (!address || typeof address === "string")
      throw new Error("No test server")
    const connect = (id: string) =>
      new WebSocket(`ws://127.0.0.1:${address.port}/api/pty?ptyId=${id}`, [
        "bearer",
        "test-token",
      ])
    const first = await open()
    expect(await rpc.dispatch("pty.list", {})).toEqual([first])
    const resize = vi.spyOn(PtyHost.prototype, "resize")
    const ws = connect(first.ptyId)
    let output = ""
    ws.on("message", (data) => {
      output += String(data)
    })
    await once(ws, "open")
    expect(ws.protocol).toBe("bearer")
    for (const cols of [0, -1, 2.5])
      ws.send(JSON.stringify({ type: "resize", cols, rows: 30 }))
    ws.send(JSON.stringify({ type: "resize", cols: 90, rows: 30 }))
    ws.send("echo pty-replay-one\n")
    await vi.waitFor(() => expect(output).toContain("pty-replay-one"))
    expect(resize).toHaveBeenCalledExactlyOnceWith(first.ptyId, 90, 30)
    resize.mockRestore()
    ws.close()
    await once(ws, "close")
    const reattached = connect(first.ptyId)
    let replay = ""
    reattached.on("message", (data) => {
      replay += String(data)
    })
    await vi.waitFor(() => expect(replay).toContain("pty-replay-one"))
    expect(await rpc.dispatch("pty.close", { ptyId: first.ptyId })).toEqual({
      ok: true,
    })
    reattached.send("late input")
    expect((await once(reattached, "close"))[0]).toBe(4404)
    expect((await once(connect(first.ptyId), "close"))[0]).toBe(4404)
    const live = await open()
    const attached = connect(live.ptyId)
    await once(attached, "open")
    dispose()
    await once(attached, "close")
    for (const { pid } of [first, live]) {
      await vi.waitFor(() =>
        expect(() => process.kill(pid, 0)).toThrow(/ESRCH/),
      )
    }
  } finally {
    dispose()
    server.close()
  }
})

it("isolates broken listeners and keeps a valid UTF-8 tail after oversized writes", () => {
  let emit: (data: string) => void = () => {}
  const host = new PtyHost(() => ({
    pid: 1,
    write: vi.fn(),
    resize: vi.fn(),
    kill: vi.fn(),
    onExit: vi.fn(),
    onData(fn) {
      emit = fn
    },
  }))
  const { ptyId } = host.openShellPty({ cwd: ".", cols: 80, rows: 24 })
  const live = vi.fn()
  host.attach(ptyId, () => {
    throw new Error("gone")
  })
  host.attach(ptyId, live)
  const tail = "x".repeat(65535)
  const chunk = `old😀${tail}`
  emit(chunk)
  expect(live).toHaveBeenCalledWith(chunk)
  expect(host.replayScrollback(ptyId)).toBe(tail)
  emit("yz")
  expect(host.replayScrollback(ptyId)).toBe(`${tail.slice(1)}yz`)
})
