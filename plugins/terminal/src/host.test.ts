import { once } from "node:events"
import { mkdirSync, mkdtempSync, rmSync, symlinkSync } from "node:fs"
import { createServer } from "node:http"
import os from "node:os"
import { join } from "node:path"
import type {
  AgentToolCallerContext,
  AgentToolSpec,
  HephHostContext,
  RpcMethodSpec,
} from "@heph/plugin-sdk/host"
import ptyModule from "@lydell/node-pty"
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
    expect(host.readScrollback(ptyId).exitCode).toBe(0)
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
  const tools = new Map<string, AgentToolSpec>()
  const agentTools = {
    register(spec: AgentToolSpec) {
      if (!permissions.includes("agentTools"))
        throw new Error("missing agentTools")
      tools.set(spec.name, spec)
    },
  }
  const dispose = hostPlugin({ rpc, http, agentTools } as HephHostContext)
  return { rpc, server, dispose, tools }
}

it("requires rpc, ws and agentTools to register the terminal plugin", async () => {
  expect(() => mount(["rpc"])).toThrow("missing ws")
  expect(() => mount(["ws"])).toThrow("missing rpc")
  expect(() => mount(["rpc", "ws"])).toThrow("missing agentTools")
  const { rpc, server, dispose } = mount(["rpc", "ws", "agentTools"])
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
    ws.send(JSON.stringify({ type: "stdin", data: "echo pty-replay-one\n" }))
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
    reattached.send(JSON.stringify({ type: "stdin", data: "late input" }))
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

it("writes resize-shaped pastes verbatim and only resizes on tagged control frames", async ({
  onTestFinished,
}) => {
  const write = vi.fn()
  const resize = vi.fn()
  const onExit = vi.fn()
  const spawn = vi.spyOn(ptyModule, "spawn").mockReturnValue({
    pid: 1,
    kill: vi.fn(),
    onData: vi.fn(),
    onExit,
    write,
    resize,
  } as unknown as ReturnType<typeof ptyModule.spawn>)
  onTestFinished(() => spawn.mockRestore())
  const { rpc, server, dispose } = mount(["rpc", "ws", "agentTools"])
  onTestFinished(() => {
    dispose()
    server.close()
  })
  server.listen(0, "127.0.0.1")
  await once(server, "listening")
  const address = server.address()
  if (!address || typeof address === "string") throw new Error("No test server")
  const { ptyId } = (await rpc.dispatch("pty.open", {
    cwd: os.tmpdir(),
    cols: 80,
    rows: 24,
  })) as PtyHandle
  const ws = new WebSocket(
    `ws://127.0.0.1:${address.port}/api/pty?ptyId=${ptyId}`,
  )
  await once(ws, "open")
  const paste = '{"type":"resize","cols":80,"rows":24}'
  ws.send("untagged input")
  ws.send(JSON.stringify({ type: "stdin", data: 12 }))
  ws.send(JSON.stringify({ type: "stdin", data: paste }))
  ws.send(JSON.stringify({ type: "resize", cols: 90, rows: 30 }))
  await vi.waitFor(() => expect(resize).toHaveBeenCalledExactlyOnceWith(90, 30))
  expect(write).toHaveBeenCalledExactlyOnceWith(paste)
  onExit.mock.calls[0][0]({ exitCode: 0 })
  expect((await once(ws, "close"))[0]).toBe(4404)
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
  emit("中".repeat(6000))
  expect(host.readScrollback(ptyId)).toMatchObject({
    output: "中".repeat(Math.floor(16384 / 3)),
    truncated: true,
  })
  emit(`\n${"x\n".repeat(401)}`)
  expect(host.readScrollback(ptyId).output).toBe("x\n".repeat(120))
  expect(host.readScrollback(ptyId, { maxLines: 500 }).output).toBe(
    "x\n".repeat(400),
  )
})

it("limits terminal reads to explicit ownership or canonical workspace and active worktree paths", async ({
  onTestFinished,
}) => {
  const base = mkdtempSync(join(os.tmpdir(), "terminal-scope-"))
  onTestFinished(() => rmSync(base, { recursive: true, force: true }))
  const [root, outside, tree, inactive] = [
    "project",
    "project-other",
    "tree",
    "inactive",
  ].map((name) => join(base, name))
  for (const path of [root, outside, tree, inactive]) mkdirSync(path)
  const nested = join(root, "nested")
  mkdirSync(nested)
  const outsideLink = join(root, "link")
  symlinkSync(outside, outsideLink)
  const onData = vi.fn(),
    onExit = vi.fn()
  const spawn = vi.spyOn(ptyModule, "spawn").mockReturnValue({
    pid: 1,
    kill: vi.fn(),
    onData,
    onExit,
  } as unknown as ReturnType<typeof ptyModule.spawn>)
  onTestFinished(() => spawn.mockRestore())
  const { tools, rpc, dispose } = mount(["rpc", "ws", "agentTools"])
  onTestFinished(() => dispose())
  rpc.register({
    method: "workspace.resolveRoot",
    handler: (input) => ({
      rootPath:
        (input as { workspaceId: string }).workspaceId === "other"
          ? nested
          : root,
    }),
  })
  rpc.register({
    method: "worktree.listByWorkspace",
    handler: () => [
      { path: tree, status: "active" },
      { path: inactive, status: "removed" },
    ],
  })
  const open = async (cwd: string, workspaceId?: string) =>
    (await rpc.dispatch("pty.open", {
      cwd,
      workspaceId,
      cols: 80,
      rows: 24,
    })) as PtyHandle
  await expect(open(outside, "ws")).rejects.toThrow(/outside workspace/)
  await expect(open(outsideLink, "ws")).rejects.toThrow(/outside workspace/)
  expect(spawn).not.toHaveBeenCalled()
  const tagged = await open(nested, "ws")
  onData.mock.calls[0][0]("old\r\n\x1b[31")
  onData.mock.calls[0][0]("mred\x1b[0m\r\n")
  onExit.mock.calls[0][0]({ exitCode: 17 })
  const main = await open(root),
    active = await open(tree)
  const foreign = [
    await open(nested, "other"),
    await open(outsideLink),
    await open(inactive),
  ]
  expect([...tools.keys()]).toEqual(["terminal_list", "terminal_read"])
  for (const tool of tools.values())
    expect(tool).toMatchObject({ risk: "read", roleScope: "all" })
  const caller = { workspaceId: "ws" } as AgentToolCallerContext
  const list = tools.get("terminal_list")
  const read = tools.get("terminal_read")
  if (!list || !read) throw new Error("missing tools")
  await expect(
    list.handler({}, { ...caller, workspaceId: "" }),
  ).rejects.toThrow(/workspace/)
  expect(await list.handler({}, caller)).toEqual([
    expect.objectContaining({
      ptyId: tagged.ptyId,
      exitCode: 17,
      exited: true,
    }),
    expect.objectContaining({ ptyId: main.ptyId }),
    expect.objectContaining({ ptyId: active.ptyId }),
  ])
  for (const { ptyId } of foreign)
    await expect(read.handler({ ptyId }, caller)).rejects.toThrow(/Unknown/)
  const { ptyId } = tagged
  await expect(
    read.handler({ ptyId }, { ...caller, workspaceId: "other" }),
  ).rejects.toThrow(/Unknown/)
  expect(read.parseInput?.({ ptyId })).toEqual({
    ptyId,
    maxLines: 120,
    stripAnsi: true,
  })
  expect(() => read.parseInput?.({ ptyId, maxLines: 401 })).toThrow()
  expect(await read.handler({ ptyId, maxLines: 1 }, caller)).toMatchObject({
    _untrustedData: true,
    output: "red\r\n",
    truncated: true,
    exitCode: 17,
  })
  expect(await read.handler({ ptyId, stripAnsi: false }, caller)).toMatchObject(
    { output: "old\r\n\x1b[31mred\x1b[0m\r\n", truncated: false },
  )
})
