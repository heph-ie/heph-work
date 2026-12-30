import { createHash } from "node:crypto"
import { createInterface } from "node:readline"
import type { Readable } from "node:stream"
import {
  boundSerializedJson,
  boundUtf8Envelope,
  utf8Prefix,
} from "@heph/node-kit/utf8"
import { mcpInputSchema } from "@heph/plugin-sdk/host"
import {
  type Automation,
  AutomationIsolationSchema,
  type Channel,
  type Thread,
  WorkTodoPrioritySchema,
} from "@heph/protocol"
import { z } from "zod"
import type { DaemonClient } from "./client-connection.js"
import {
  createTodo,
  resolveWorkspace,
  status,
  workspaces,
} from "./heph-actions.js"
import { postMessage } from "./heph-run.js"

import { historyParams } from "./thread-history.js"

const maxBytes = 30_000
const continuation = z.strictObject({
  offsetBytes: z.int().positive(),
  digest: z.string().length(64),
})

function threadText(text: string, resume?: z.output<typeof continuation>) {
  const originalBytes = Buffer.byteLength(text)
  if (!resume && originalBytes <= maxBytes) return text
  const digest = createHash("sha256").update(text).digest("hex")
  if (resume && resume.digest !== digest)
    throw new Error("Thread page changed. Read it again without continuation.")
  const offsetBytes = resume?.offsetBytes ?? 0
  const bytes = Buffer.from(text)
  if (offsetBytes >= originalBytes || (bytes[offsetBytes] & 0xc0) === 0x80)
    throw new Error("Invalid continuation offset")
  // Budget metadata and JSON escaping as well as the UTF-8 fragment.
  return boundUtf8Envelope(
    bytes.toString("utf8", offsetBytes),
    maxBytes,
    (preview) => {
      const next = offsetBytes + Buffer.byteLength(preview)
      return {
        truncated: true,
        originalBytes,
        offsetBytes,
        preview,
        continuation:
          next < originalBytes ? { offsetBytes: next, digest } : null,
      }
    },
  )
}

const nonblank = z.string().regex(/\S/)
const workspaceId = nonblank.optional().describe("Workspace ID, name or path")
const scope = z.strictObject({ workspaceId })

function tool<T extends z.ZodObject>(
  name: string,
  description: string,
  schema: T,
  execute: (input: z.output<T>, client: DaemonClient) => Promise<unknown>,
  format: (text: string, input: z.output<T>) => string = (text) =>
    boundSerializedJson(text, maxBytes),
) {
  const inputSchema = mcpInputSchema(z.toJSONSchema(schema, { io: "input" }))
  return {
    definition: { name, description, inputSchema },
    call: async (args: unknown, client: DaemonClient) => {
      const input = schema.parse(args)
      const result = await execute(input, client)
      const text = JSON.stringify(result ?? null, (_key, value) =>
        typeof value === "string" ? client.redact(value) : value,
      )
      return format(client.redact(text), input)
    },
  }
}

function outsideTools() {
  async function filter(client: DaemonClient, selector?: string) {
    return selector
      ? { workspaceId: (await resolveWorkspace(client, selector)).id }
      : {}
  }

  return [
    tool(
      "heph_status",
      "Read daemon health, workspaces and pending gate count",
      z.strictObject({}),
      async (_, client) => ({
        ...(await status(client)),
        workspaces: await workspaces(client),
      }),
    ),
    tool(
      "heph_list_workspaces",
      "List registered workspaces",
      z.strictObject({}),
      (_, client) => workspaces(client),
    ),
    tool(
      "heph_list_threads",
      "List channels and threads in one workspace",
      scope,
      async ({ workspaceId }, client) => {
        const workspace = await resolveWorkspace(client, workspaceId)
        const channels = await client.rpc<Channel[]>("channel.list", {
          workspaceId: workspace.id,
        })
        const threads = await Promise.all(
          channels.map(({ id }) =>
            client.rpc<Thread[]>("thread.list", { channelId: id }),
          ),
        )
        return { channels, threads: threads.flat() }
      },
    ),
    tool(
      "heph_get_thread",
      "Read recent messages and turns oldest first. Pass nextCursor as cursor for older rows. For truncated JSON, repeat with the same arguments and returned continuation until null, then join preview fragments and parse.",
      historyParams.extend({ continuation: continuation.optional() }),
      ({ continuation: _resume, ...params }, client) =>
        client.rpc("thread.historyPage", params),
      (text, input) => threadText(text, input.continuation),
    ),
    tool(
      "heph_post_message",
      "Post a human message to a thread. Omit threadId to create a new thread.",
      scope.extend({
        threadId: nonblank.optional(),
        agentProfileId: nonblank.optional(),
        body: nonblank,
        worktree: z.boolean().optional(),
      }),
      ({ workspaceId, threadId, agentProfileId, body, worktree }, client) =>
        postMessage(client, {
          workspace: workspaceId,
          thread: threadId,
          agent: agentProfileId,
          prompt: body,
          worktree,
        }),
    ),
    tool(
      "heph_list_todos",
      "List unattended to-dos, optionally by workspace",
      scope,
      async ({ workspaceId }, client) =>
        client.rpc("todos.list", await filter(client, workspaceId)),
    ),
    tool(
      "heph_create_todo",
      "Queue an unattended to-do and optionally start it",
      scope.extend({
        title: nonblank,
        prompt: nonblank.optional(),
        priority: WorkTodoPrioritySchema.optional(),
        isolation: AutomationIsolationSchema.optional(),
        start: z.boolean().optional(),
      }),
      ({ workspaceId, ...input }, client) =>
        createTodo(client, { workspace: workspaceId, ...input }),
    ),
    tool(
      "heph_list_automations",
      "List automations, optionally by workspace",
      scope,
      async ({ workspaceId }, client) => {
        const automations = await client.rpc<Automation[]>(
          "automations.list",
          await filter(client, workspaceId),
        )
        // Keep shell prechecks and prompt templates private.
        return automations.map(
          ({
            id,
            workspaceId,
            name,
            scheduleKind,
            enabled,
            lastStatus,
            nextRunAt,
          }) => ({
            id,
            workspaceId,
            name,
            scheduleKind,
            enabled,
            lastStatus,
            nextRunAt,
          }),
        )
      },
    ),
    tool(
      "heph_run_automation",
      "Run an automation now",
      z.strictObject({ id: nonblank }),
      ({ id }, client) => client.rpc("automations.runNow", { id }),
    ),
  ]
}

const requestId = z.union([z.string(), z.number()])
const cancellation = z.object({ requestId })
const request = z.object({
  jsonrpc: z.literal("2.0"),
  id: requestId.optional(),
  method: z.string(),
  params: z.unknown().optional(),
})
const callParams = z.object({
  name: z.string(),
  arguments: z.unknown().optional(),
})
const initializeParams = z.object({ protocolVersion: z.string() })

function failure(id: string | number | null, code: number, message: string) {
  return { jsonrpc: "2.0", id, error: { code, message } }
}

export function createOutsideMcpHandler(client: DaemonClient) {
  const tools = outsideTools()
  return async (input: unknown, signal?: AbortSignal) => {
    const parsed = request.safeParse(input)
    if (!parsed.success) return failure(null, -32600, "Invalid request")
    const { method, params } = parsed.data
    if (parsed.data.id === undefined) return
    const id =
      typeof parsed.data.id === "string"
        ? client.redact(parsed.data.id)
        : parsed.data.id
    const ok = (result: unknown) => ({ jsonrpc: "2.0", id, result })
    switch (method) {
      case "initialize": {
        const init = initializeParams.safeParse(params)
        if (!init.success)
          return failure(id, -32602, "Expected protocolVersion")
        return ok({
          protocolVersion:
            init.data.protocolVersion === "2024-11-05"
              ? "2024-11-05"
              : "2025-03-26",
          capabilities: { tools: {} },
          serverInfo: { name: "heph", version: "0.0.0" },
        })
      }
      case "ping":
        return ok({})
      case "tools/list":
        return ok({ tools: tools.map(({ definition }) => definition) })
      case "tools/call": {
        const call = callParams.safeParse(params)
        if (!call.success) return failure(id, -32602, "Expected a tool name")
        const tool = tools.find(
          ({ definition }) => definition.name === call.data.name,
        )
        if (!tool) return failure(id, -32602, "Unknown tool")
        try {
          const text = await tool.call(
            call.data.arguments === undefined ? {} : call.data.arguments,
            signal ? client.withCancellation(signal) : client,
          )
          return ok({ content: [{ type: "text", text }] })
        } catch (error) {
          const message =
            error instanceof z.ZodError
              ? z.prettifyError(error)
              : error instanceof Error
                ? error.message
                : "Tool failed"
          return ok({
            isError: true,
            content: [
              {
                type: "text",
                text: utf8Prefix(client.redact(message), maxBytes),
              },
            ],
          })
        }
      }
      default:
        return failure(id, -32601, "Method not found")
    }
  }
}

export async function serveOutsideMcp(
  client: DaemonClient,
  stdin: Readable,
  stdout: { write(s: string): unknown },
) {
  const handle = createOutsideMcpHandler(client)
  const pending = new Map<string | number, AbortController>()
  const queue: (() => Promise<void>)[] = []
  let active = 0
  const workers = new Set<Promise<void>>()
  const write = (frame: unknown) => stdout.write(`${JSON.stringify(frame)}\n`)
  async function drain() {
    active++
    try {
      while (queue.length) await queue.shift()?.()
    } finally {
      active--
    }
  }

  for await (const line of createInterface({
    input: stdin,
    crlfDelay: Infinity,
  })) {
    let input: unknown
    try {
      input = JSON.parse(line)
    } catch {
      write(failure(null, -32700, "Parse error"))
      continue
    }
    const frame = request.safeParse(input)
    if (!frame.success) {
      write(failure(null, -32600, "Invalid request"))
      continue
    }
    const { id, method, params } = frame.data
    if (id === undefined) {
      if (method === "notifications/cancelled") {
        const cancel = cancellation.safeParse(params)
        if (cancel.success) pending.get(cancel.data.requestId)?.abort()
      }
      continue
    }
    const safeId = typeof id === "string" ? client.redact(id) : id
    if (pending.has(id)) {
      write(failure(safeId, -32600, "Duplicate request ID"))
      continue
    }
    // Keep reading cancellation notifications even when all slots are busy.
    if (queue.length >= 64) {
      write(failure(safeId, -32000, "Request queue full"))
      continue
    }
    const controller = new AbortController()
    pending.set(id, controller)
    queue.push(async () => {
      const { signal } = controller
      try {
        if (signal.aborted) return
        const response = await handle(input, signal)
        if (response && !signal.aborted) write(response)
      } finally {
        pending.delete(id)
      }
    })
    if (active < 8) {
      const worker = drain().finally(() => workers.delete(worker))
      workers.add(worker)
    }
  }
  await Promise.all(workers)
}
