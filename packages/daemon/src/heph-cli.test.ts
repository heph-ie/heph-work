import { once } from "node:events"
import { mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { createServer } from "node:http"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { Readable } from "node:stream"
import { afterEach, beforeEach, expect, it, vi } from "vitest"
import { WebSocketServer } from "ws"
import { DaemonClient, discoverConnection } from "./client-connection.js"
import { runHephCli } from "./heph-cli.js"
import { type DaemonHandle, startDaemon } from "./server.js"

let home: string
let daemon: DaemonHandle | undefined
beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), "heph-cli-"))
  vi.stubEnv("HEPH_HOME", home)
  vi.stubEnv("HEPH_URL", undefined)
  vi.stubEnv("HEPH_TOKEN", undefined)
})
afterEach(async () => {
  vi.unstubAllEnvs()
  await daemon?.stop()
  daemon = undefined
  rmSync(home, { recursive: true, force: true })
})
async function invoke(...args: string[]) {
  let out = "",
    err = ""
  const code = await runHephCli(args, {
    stdin: Readable.from([]),
    stdout: {
      write: (s) => {
        out += s
      },
    },
    stderr: {
      write: (s) => {
        err += s
      },
    },
  })
  return { code, out, err }
}
async function json(...args: string[]) {
  const { code, out, err } = await invoke(...args, "--json")
  expect(code, err).toBe(0)
  expect(out).not.toContain(daemon?.token ?? "unused")
  return JSON.parse(out)
}
it("discovers flags, environment and files independently, without leaking bad input", async () => {
  expect((await invoke("--help")).out).toContain("heph")
  await expect(discoverConnection()).rejects.toThrow("Daemon not found")
  writeFileSync(
    join(home, "daemon.json"),
    JSON.stringify({ url: "http://disk/" }),
  )
  await expect(discoverConnection()).rejects.toThrow("Missing daemon token")
  writeFileSync(join(home, "daemon.token"), "disk-key\n")
  expect(await discoverConnection()).toEqual({
    url: "http://disk",
    token: "disk-key",
  })
  vi.stubEnv("HEPH_HOME", join(home, "other"))
  expect((await discoverConnection({ home })).token).toBe("disk-key")
  vi.stubEnv("HEPH_URL", "https://env")
  vi.stubEnv("HEPH_TOKEN", "env-key")
  expect(await discoverConnection()).toEqual({
    url: "https://env",
    token: "env-key",
  })
  expect(
    await discoverConnection({ url: "http://flag", token: "flag-key" }),
  ).toEqual({ url: "http://flag", token: "flag-key" })
  const result = await invoke(
    "status",
    "--url",
    "http://user:env-key@example.org",
  )
  expect(result.code, result.out).toBe(1)
  expect(result.err).not.toContain("env-key")
})
async function start() {
  writeFileSync(
    join(home, "headless.cordis.patch.yml"),
    "plugins:\n  heph.automations:\n    enabled: true\n  heph.todos:\n    enabled: true\n",
  )
  daemon = await startDaemon({
    homeDir: home,
    profilesDir: home,
    profile: "headless",
    dbPath: ":memory:",
    port: 0,
    host: "127.0.0.1",
  })
  return daemon
}
it("discovers a live daemon, authenticates both transports and reports status", async () => {
  const d = await start()
  const client = new DaemonClient(await discoverConnection())
  const event = Promise.withResolvers<string>()
  const close = await client.subscribeEvents(
    (e) => event.resolve(e.type),
    event.reject,
  )
  try {
    const { id } = d.store.workspaces.create({ name: "demo", rootPath: home })
    expect(await event.promise).toBe("workspace.created")
    const bot = d.store.agents.create({ name: "Planner", providerId: "codex" })
    await client.rpc("bot.openHome", { agentId: bot.id })
    expect((await invoke("todos", "list", "-w", bot.name)).code).toBe(1)
    expect(await json("workspaces")).toEqual([
      { id, name: "demo", rootPath: home },
    ])
    expect(await json("status")).toMatchObject({
      url: d.url,
      health: { status: "ok" },
      workspaces: 1,
      pendingGates: 0,
      activeTurns: 0,
    })
    expect((await invoke("workspaces")).out).toContain(home)
    vi.stubEnv("HEPH_TOKEN", "wrong-key")
    expect((await invoke("status")).code).toBe(1)
    expect((await json("status", "--token", d.token)).workspaces).toBe(1)
  } finally {
    close()
  }
})
it("uses the automation host for workspaces, queues, settings and run history", async () => {
  const d = await start()
  const { id: workspaceId } = d.store.workspaces.create({
    name: "demo",
    rootPath: home,
  })
  const { id: agentProfileId } = d.store.agents.create({
    workspaceId,
    name: "bot",
    providerId: "codex",
    permissionPolicy: "ask",
  })
  const { id } = d.store.automations.create({
    workspaceId,
    agentProfileId,
    name: "review",
    prompt: "check",
    enabled: false,
    isolation: "shared",
    scheduleKind: "manual",
  })
  expect(await json("automations", "list", "-w", "demo")).toMatchObject([
    { id },
  ])
  expect(await json("automations", "enable", id)).toMatchObject({
    enabled: true,
  })
  expect(await json("automations", "disable", id)).toMatchObject({
    enabled: false,
  })
  expect(await json("automations", "runs", id)).toEqual([])
  const task = await json(
    "todos",
    "add",
    "--title",
    "review",
    "-p",
    "check",
    "--priority",
    "high",
    "--isolation",
    "shared",
    "--workspace",
    home,
  )
  expect(task).toMatchObject({
    workspaceId,
    agentProfileId,
    priority: "high",
    isolation: "shared",
    prompt: "check",
    status: "backlog",
  })
  expect(await json("todos", "list", "-w", workspaceId)).toEqual([task])
  expect(
    (await invoke("todos", "add", "--title", "bad", "--priority", "urgent"))
      .code,
  ).toBe(1)
  // The host returns the claimed run before background execution settles.
  for (const [group, key] of [
    ["todos", task.id],
    ["automations", id],
  ]) {
    const result = await invoke(group, "run", key, "--json")
    expect(result.code, result.err).toBe(0)
    expect(JSON.parse(result.out)).toMatchObject({ status: "running" })
  }
  expect(await json("automations", "runs", id)).toMatchObject([
    { automationId: id, trigger: "manual" },
  ])
})

async function namesakes() {
  const d = await start()
  const { id: workspaceId } = d.store.workspaces.create({
    name: "demo",
    rootPath: home,
  })
  const global = d.store.agents.create({
    name: "Alex",
    providerId: "codex",
    permissionPolicy: "full_access",
  })
  const local = d.store.agents.create({
    workspaceId,
    name: "Alex",
    providerId: "codex",
    permissionPolicy: "readonly",
  })
  return { d, workspaceId, global, local }
}

it("requires an explicit ID before running an ambiguous default or name", async () => {
  const { d, workspaceId, local } = await namesakes()
  for (const selector of [[], ["-a", "Alex"], ["-a", "aLeX"]]) {
    const result = await invoke("run", "-p", "review", ...selector)
    expect(result.code).toBe(1)
    expect(result.err).toMatch(/agent.*ID/i)
    expect(d.store.channels.listByWorkspace(workspaceId)).toEqual([])
  }
  d.ctx.rpc.register({
    method: "channels.postHumanMessage",
    handler: () => ({
      messageId: "message",
      queued: false,
      dispatchedTurns: [
        { id: "turn", status: "completed", completedReply: "ok" },
      ],
    }),
  })
  d.store.agents.create({ name: local.id, providerId: "codex" })
  expect(await invoke("run", "-p", "review", "-a", local.id)).toMatchObject({
    code: 0,
  })
  expect(d.store.channels.listByWorkspace(workspaceId)).toMatchObject([
    { leadAgentId: local.id },
  ])
})

it("leaves ambiguous todo defaults unassigned and respects explicit names or IDs", async () => {
  const { d, workspaceId, global, local } = await namesakes()
  const add = (...args: string[]) =>
    json("todos", "add", "--title", "todo", ...args)
  expect(await add()).toMatchObject({ assigneeKind: "unassigned" })
  expect(
    (await invoke("todos", "add", "--title", "bad", "-a", "Alex")).code,
  ).toBe(1)
  expect(
    (await invoke("todos", "add", "--title", "unknown", "-a", "missing")).code,
  ).toBe(1)
  expect(await add("-a", global.id)).toMatchObject({
    agentProfileId: global.id,
  })
  expect(await add("-a", local.id)).toMatchObject({ agentProfileId: local.id })
  d.store.agents.update(global.id, { name: "Zoe" })
  expect(await add("-a", "Zoe")).toMatchObject({ agentProfileId: global.id })
  expect(await add()).toMatchObject({ agentProfileId: local.id })
  expect(await json("todos", "list", "-w", workspaceId)).toHaveLength(5)
})

async function run(status: string, ...args: string[]) {
  const calls: { method: string; params: Record<string, unknown> }[] = []
  const workspace = { id: "w", name: "repo", rootPath: "/repo" }
  const thread = { id: "t", workspaceId: "w", channelId: "c" }
  const responses: Record<string, unknown> = {
    "workspace.list": [workspace],
    "agent.list": [{ id: "a", name: "Alice" }],
    "channel.create": { id: "c" },
    "thread.create": thread,
    "thread.switchAgent": {},
    "worktree.create": {},
    "workbench.snapshot": {
      workspaces: [workspace],
      threads: [thread],
      channels: [{ id: "c", leadAgentId: "old" }],
    },
  }
  const headers: string[] = []
  const server = createServer(async (req, res) => {
    headers.push(req.headers.authorization ?? "")
    const { id, method, params } = JSON.parse(
      await req.toArray().then((chunks) => Buffer.concat(chunks).toString()),
    )
    calls.push({ method, params })
    if (method !== "channels.postHumanMessage") {
      res.end(JSON.stringify({ id, result: responses[method] }))
      return
    }
    const message = { id: "m", authorLabel: params.authorName }
    const turn = {
      id: "turn",
      threadId: "t",
      triggerMessageId: "m",
      status: "running",
    }
    const socket = [...ws.clients][0]
    let seq = 0
    function emit(type: string, payload: unknown, turnId?: string) {
      socket.send(
        JSON.stringify({
          type,
          id: String(++seq),
          seq,
          threadId: "t",
          turnId,
          workspaceId: "w",
          createdAt: new Date().toISOString(),
          payload,
        }),
      )
    }
    if (status === "timeout") return
    if (status === "cancelled") {
      res.end(
        JSON.stringify({
          id,
          result: { messageId: message.id, queued: true, dispatchedTurns: [] },
        }),
      )
    } else {
      // Like synchronous dispatch, hold the HTTP response while WS streams.
      emit("message.appended", { message })
    }
    setTimeout(() => {
      emit(
        "turn.completed",
        {
          turn: {
            ...turn,
            id: "other",
            triggerMessageId: "old",
            status: "failed",
          },
        },
        "other",
      )
      emit("turn.started", { turn }, "turn")
      emit("turn_event.appended", { turnEvent: { kind: "text_delta" } }, "turn")
      emit(
        "turn.completed",
        { turn: { ...turn, status, completedReply: "done" } },
        "turn",
      )
    }, 20)
  })
  const ws = new WebSocketServer({ server, path: "/ws" })
  ws.on("connection", (_, request) =>
    headers.push(request.headers.authorization ?? ""),
  )
  server.listen(0, "127.0.0.1")
  await once(server, "listening")
  try {
    const address = server.address()
    if (!address || typeof address === "string") throw new Error("No address")
    let stdout = "",
      stderr = ""
    const code = await runHephCli(
      [
        "run",
        "--url",
        `http://127.0.0.1:${address.port}`,
        "--token",
        "secret-token",
        "--timeout",
        status === "timeout" ? "0.25" : "3",
        ...args,
      ],
      {
        stdin: Readable.from(["diff --git ...\n"]),
        stdout: {
          write(s) {
            stdout += s
          },
        },
        stderr: {
          write(s) {
            stderr += s
          },
        },
      },
    )
    expect(headers).toHaveLength(calls.length + 1)
    expect(new Set(headers)).toEqual(new Set(["Bearer secret-token"]))
    return { stdout, stderr, code, calls }
  } finally {
    for (const socket of ws.clients) socket.terminate()
    ws.close()
    server.closeAllConnections()
    server.close()
  }
}

it("prepares an isolated thread and combines piped input with the prompt", async () => {
  const { stdout, code, calls } = await run(
    "completed",
    "-w",
    "repo",
    "-a",
    "Alice",
    "--worktree",
    "-p",
    "Review",
  )
  expect(code).toBe(0)
  expect(stdout).toBe("done\n")
  expect(calls.slice(-2)).toMatchObject([
    {
      method: "worktree.create",
      params: { workspaceId: "w", threadId: "t", repoPath: "/repo" },
    },
    {
      method: "channels.postHumanMessage",
      params: {
        threadId: "t",
        deliveryMode: "queue",
        expectedAgentId: "a",
        body: expect.stringContaining("Review"),
      },
    },
  ])
  expect(calls.at(-1)?.params.body).toContain("diff --git")
})

it("binds dispatch to the requested agent even when switching an existing thread", async () => {
  const { code, calls } = await run("completed", "-t", "t", "-a", "Alice")
  expect(code).toBe(0)
  expect(calls.slice(-2)).toMatchObject([
    {
      method: "thread.switchAgent",
      params: { threadId: "t", agentProfileId: "a" },
    },
    {
      method: "channels.postHumanMessage",
      params: { threadId: "t", expectedAgentId: "a" },
    },
  ])
})

it.each(["completed", "failed", "cancelled"])(
  "streams only the target turn and summarizes %s",
  async (status) => {
    const { stdout, code, calls } = await run(status, "-t", "t", "--json")
    expect(calls.at(-1)?.params.body).toContain("diff --git")
    expect(calls.at(-1)?.params.expectedAgentId).toBe("old")
    expect(code).toBe(status === "completed" ? 0 : 1)
    const lines = stdout
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line))
    expect(lines.map((line) => line.type)).toEqual([
      "turn.started",
      "turn_event.appended",
      "turn.completed",
      "summary",
    ])
    expect(lines.at(-1)).toMatchObject({
      turnId: "turn",
      threadId: "t",
      status,
    })
  },
)

it("times out even when the post RPC is still pending", async () => {
  const { code, stderr, stdout } = await run("timeout", "-t", "t", "--json")
  expect(JSON.parse(stdout)).toMatchObject({
    type: "summary",
    status: "timeout",
    threadId: "t",
  })
  expect(code).toBe(1)
  expect(stderr).toMatch(/timed out/i)
})
