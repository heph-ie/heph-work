import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { PassThrough, Readable } from "node:stream"
import { WorkTodoCreateSchema } from "@heph/protocol"
import { afterEach, beforeEach, expect, it, vi } from "vitest"
import { z } from "zod"
import { DaemonClient } from "./client-connection.js"
import { runHephCli } from "./heph-cli.js"
import { createOutsideMcpHandler, serveOutsideMcp } from "./outside-mcp.js"
import { type DaemonHandle, startDaemon } from "./server.js"

const token = "mcp-secret-423902"
let daemon: DaemonHandle
let homeDir: string
let handle: ReturnType<typeof createOutsideMcpHandler>
let workspaceId: string

beforeEach(async () => {
  homeDir = mkdtempSync(join(tmpdir(), "heph-mcp-"))
  daemon = await startDaemon({
    homeDir,
    token,
    profile: "headless",
    dbPath: ":memory:",
  })
  handle = createOutsideMcpHandler(new DaemonClient({ url: daemon.url, token }))
  workspaceId = daemon.store.workspaces.create({
    name: "demo",
    rootPath: homeDir,
  }).id
  daemon.store.agents.create({
    workspaceId,
    name: "Helper",
    providerId: "codex",
    permissionPolicy: "ask",
  })
})

afterEach(async () => {
  await daemon?.stop()
  rmSync(homeDir, { recursive: true, force: true })
})

function request(
  method: string,
  params: unknown = {},
  id: number | string = 1,
) {
  return { jsonrpc: "2.0", id, method, params }
}

async function call(name: string, args: unknown = {}) {
  const response = await handle(
    request("tools/call", { name, arguments: args }),
  )
  expect(JSON.stringify(response)).not.toContain(token)
  const result = z
    .object({
      result: z.object({
        content: z.array(
          z.object({ type: z.literal("text"), text: z.string() }),
        ),
        isError: z.literal(false).optional(),
      }),
    })
    .parse(response)
  return JSON.parse(result.result.content[0].text)
}

it("serves newline-delimited MCP with silent notifications and parse error recovery", async () => {
  const frames = [
    request("initialize", { protocolVersion: "2024-11-05" }),
    { jsonrpc: "2.0", method: "notifications/initialized" },
    request("ping", {}, 0),
    request("tools/list", {}, 2),
    request("tools/call", { name: "heph_list_workspaces" }, "list"),
  ]
  const stdin = Readable.from([
    "{\n",
    ...frames.map((frame) => `${JSON.stringify(frame)}\n`),
  ])
  let output = ""
  const stderr = { write: vi.fn() }
  const exit = await runHephCli(
    ["mcp", "--url", daemon.url, "--token", token],
    {
      stdin,
      stdout: {
        write: (text) => {
          output += text
        },
      },
      stderr,
    },
  )
  expect(exit).toBe(0)
  expect(stderr.write).not.toHaveBeenCalled()
  expect(output).not.toContain(token)
  const responses = output
    .trim()
    .split("\n")
    .map((line) => JSON.parse(line))
  expect(responses).toHaveLength(5)
  const [error, init, ping, list, workspaces] = responses
  expect(error.error.code).toBe(-32700)
  expect(init.result).toMatchObject({
    protocolVersion: "2024-11-05",
    capabilities: { tools: {} },
  })
  expect(ping).toEqual({ id: 0, jsonrpc: "2.0", result: {} })
  expect(
    list.result.tools.map((tool: { name: string }) => tool.name).sort(),
  ).toEqual([
    "heph_create_todo",
    "heph_get_thread",
    "heph_list_automations",
    "heph_list_threads",
    "heph_list_todos",
    "heph_list_workspaces",
    "heph_post_message",
    "heph_run_automation",
    "heph_status",
  ])
  expect(list.result.tools).toContainEqual(
    expect.objectContaining({
      name: "heph_create_todo",
      inputSchema: expect.objectContaining({
        type: "object",
        required: ["title"],
        additionalProperties: false,
        properties: expect.objectContaining({
          priority: { type: "string", enum: ["low", "normal", "high"] },
        }),
      }),
    }),
  )
  expect(workspaces.id).toBe("list")
  expect(JSON.parse(workspaces.result.content[0].text)).toMatchObject([
    { id: workspaceId },
  ])
})

it("includes the selected agent guard in outside MCP post admission", async () => {
  const agent = daemon.store.agents.listByWorkspace(workspaceId)[0]
  daemon.ctx.rpc.register({
    method: "channels.postHumanMessage",
    inputSchema: z.object({ expectedAgentId: z.literal(agent.id) }),
    handler: async () => ({
      messageId: "guarded",
      queued: true,
      dispatchedTurns: [],
    }),
  })
  expect(
    await call("heph_post_message", {
      workspaceId,
      agentProfileId: agent.id,
      body: "review",
    }),
  ).toMatchObject({ messageId: "guarded" })
})

it("negotiates March MCP, reports status, and limits thread history", async () => {
  expect(
    await handle(request("initialize", { protocolVersion: "2025-03-26" })),
  ).toMatchObject({ result: { protocolVersion: "2025-03-26" } })
  expect(await call("heph_status")).toMatchObject({
    pendingGates: 0,
    workspaces: [{ id: workspaceId }],
  })
  daemon.ctx.rpc.register({
    method: "channels.postHumanMessage",
    inputSchema: z.object({ threadId: z.string(), body: z.string() }),
    handler: async (params) => {
      const { threadId, body } = z
        .object({ threadId: z.string(), body: z.string() })
        .parse(params)
      const message = daemon.store.messages.append({
        threadId,
        body,
        authorType: "human",
        authorLabel: "External",
      })
      return { messageId: message.id, queued: true, dispatchedTurns: [] }
    },
  })
  const { threadId, channelId } = await call("heph_post_message", {
    workspaceId,
    body: "Initial question",
  })
  expect(await call("heph_list_threads", { workspaceId })).toMatchObject({
    channels: [{ id: channelId }],
    threads: [{ id: threadId }],
  })
  await call("heph_post_message", { threadId, body: "Second question" })
  daemon.store.messages.append({
    threadId,
    authorType: "system",
    authorLabel: "System",
    body: `sensitive ${token}`,
  })
  const page = await call("heph_get_thread", { threadId, limit: 2 })
  expect(page).toMatchObject({
    messages: [{ body: "Second question" }, { body: "sensitive [redacted]" }],
    turns: [],
  })
  expect(
    await call("heph_get_thread", {
      threadId,
      limit: 2,
      cursor: page.nextCursor,
    }),
  ).toMatchObject({
    messages: [{ body: "Initial question" }],
    turns: [],
  })

  const body = '中🙂"\\'.repeat(5000)
  daemon.store.messages.append({
    threadId,
    authorType: "human",
    authorLabel: "Tester",
    body: token + body,
  })
  let preview = ""
  let continuation: unknown
  do {
    const chunk = await call("heph_get_thread", {
      threadId,
      limit: 1,
      continuation,
    })
    expect(Buffer.byteLength(JSON.stringify(chunk))).toBeLessThanOrEqual(30_000)
    expect(chunk).toMatchObject({
      truncated: true,
      offsetBytes: Buffer.byteLength(preview),
    })
    expect(chunk.preview.length).toBeGreaterThan(0)
    preview += chunk.preview
    continuation = chunk.continuation
  } while (continuation)
  expect(JSON.parse(preview).messages[0].body).toBe(`[redacted]${body}`)
  expect(preview).not.toContain(token)
})

it("creates, starts and lists to-dos and dispatches an automation by ID", async () => {
  const { rpc } = daemon.ctx
  rpc.register({
    method: "todos.create",
    inputSchema: WorkTodoCreateSchema,
    handler: async (input) =>
      daemon.store.todos.create(WorkTodoCreateSchema.parse(input)),
  })
  rpc.register({
    method: "todos.list",
    inputSchema: z.object({ workspaceId: z.string() }),
    handler: async () => daemon.store.todos.list({ workspaceId }),
  })
  rpc.register({
    method: "todos.start",
    inputSchema: z.object({ id: z.string() }),
    handler: async (input) =>
      daemon.store.todos.update(z.object({ id: z.string() }).parse(input).id, {
        status: "running",
      }),
  })
  const todo = await call("heph_create_todo", {
    workspaceId,
    title: "Review",
    start: true,
    priority: "high",
  })
  expect(todo).toMatchObject({
    status: "running",
    title: "Review",
    priority: "high",
  })
  expect(await call("heph_list_todos", { workspaceId })).toEqual([todo])
  rpc.register({
    method: "automations.list",
    inputSchema: z.object({}),
    handler: async () => [
      { id: "automation", precheckCmd: "secret", prompt: "private template" },
    ],
  })
  rpc.register({
    method: "automations.runNow",
    inputSchema: z.object({ id: z.string() }),
    handler: async (params) => params,
  })
  expect(await call("heph_list_automations")).toEqual([{ id: "automation" }])
  expect(await call("heph_run_automation", { id: "automation" })).toEqual({
    id: "automation",
  })
})

it("rejects unsupported RPCs and malformed tool arguments without leaking credentials", async () => {
  expect(await handle(null)).toMatchObject({ error: { code: -32600 } })
  expect(await handle(request("shutdown"))).toMatchObject({
    error: { code: -32601 },
  })
  expect(
    await handle(request("tools/call", { name: "settings.get" })),
  ).toMatchObject({ error: { code: -32602 } })
  const error = await handle(
    request(
      "tools/call",
      { name: "heph_post_message", arguments: { body: " ", token } },
      token,
    ),
  )
  expect(error).toMatchObject({ result: { isError: true } })
  expect(JSON.stringify(error)).not.toContain(token)
  daemon.ctx.rpc.register({
    method: "todos.list",
    inputSchema: z.object({}),
    handler: async () => {
      throw new Error(token)
    },
  })
  const failure = await handle(
    request("tools/call", { name: "heph_list_todos" }),
  )
  expect(failure).toMatchObject({ result: { isError: true } })
  expect(JSON.stringify(failure)).not.toContain(token)
})

it("returns ping and status while a post is pending, then drains on EOF", async () => {
  const started = Promise.withResolvers<void>()
  const release = Promise.withResolvers<void>()
  daemon.ctx.rpc.register({
    method: "channels.postHumanMessage",
    inputSchema: z.object({}),
    handler: async () => {
      started.resolve()
      await release.promise
      return { messageId: "slow", queued: true, dispatchedTurns: [] }
    },
  })
  const stdin = new PassThrough()
  const responses: (string | number)[] = []
  const serving = serveOutsideMcp(
    new DaemonClient({ url: daemon.url, token }),
    stdin,
    {
      write(line) {
        responses.push(JSON.parse(line).id)
      },
    },
  )
  const send = (frame: unknown) => stdin.write(`${JSON.stringify(frame)}\n`)
  send(
    request(
      "tools/call",
      { name: "heph_post_message", arguments: { workspaceId, body: "wait" } },
      "slow",
    ),
  )
  try {
    await started.promise
    send(request("ping", {}, 0))
    send(request("tools/call", { name: "heph_status" }, "status"))
    stdin.end()
    await vi.waitFor(() => expect(responses).toEqual([0, "status"]))
  } finally {
    release.resolve()
    await serving
  }
  expect(responses).toEqual([0, "status", "slow"])
})

it("bounds active requests and accepts cancellation at saturation", async () => {
  const release = Promise.withResolvers<void>()
  let calls = 0
  daemon.ctx.rpc.register({
    method: "todos.list",
    inputSchema: z.object({}),
    handler: async () => {
      calls++
      await release.promise
      return []
    },
  })
  const stdin = new PassThrough()
  const responses: number[] = []
  const serving = serveOutsideMcp(
    new DaemonClient({ url: daemon.url, token }),
    stdin,
    {
      write(line) {
        responses.push(JSON.parse(line).id)
      },
    },
  )
  for (let i = 0; i < 9; i++)
    stdin.write(
      `${JSON.stringify(request("tools/call", { name: "heph_list_todos" }, i))}\n`,
    )
  try {
    await vi.waitFor(() => expect(calls).toBe(8))
    stdin.end(
      `${JSON.stringify({ jsonrpc: "2.0", method: "notifications/cancelled", params: { requestId: 0 } })}\n`,
    )
    await vi.waitFor(() => expect(calls).toBe(9))
  } finally {
    release.resolve()
    stdin.end()
    await serving
  }
  expect(responses.sort()).toEqual([1, 2, 3, 4, 5, 6, 7, 8])
})
