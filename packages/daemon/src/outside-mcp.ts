import { createInterface } from "node:readline"
import type { Readable } from "node:stream"
import {
  type Automation,
  AutomationIsolationSchema,
  type Channel,
  type Message,
  type Thread,
  type Turn,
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

const nonblank = z.string().regex(/\S/)
const workspaceId = nonblank.optional().describe("Workspace ID, name or path")
const scope = z.strictObject({ workspaceId })

function tool<T extends z.ZodObject>(
  name: string,
  description: string,
  schema: T,
  execute: (input: z.output<T>) => Promise<unknown>,
) {
  const { $schema, ...inputSchema } = z.toJSONSchema(schema, { io: "input" })
  return {
    definition: { name, description, inputSchema },
    call: (args: unknown) => execute(schema.parse(args)),
  }
}

function outsideTools(client: DaemonClient) {
  async function filter(selector?: string) {
    return selector
      ? { workspaceId: (await resolveWorkspace(client, selector)).id }
      : {}
  }

  return [
    tool(
      "heph_status",
      "Read daemon health, workspaces and pending gate count",
      z.strictObject({}),
      async () => ({
        ...(await status(client)),
        workspaces: await workspaces(client),
      }),
    ),
    tool(
      "heph_list_workspaces",
      "List registered workspaces",
      z.strictObject({}),
      () => workspaces(client),
    ),
    tool(
      "heph_list_threads",
      "List channels and threads in one workspace",
      scope,
      async ({ workspaceId }) => {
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
      "Read recent messages and turns, oldest first",
      z.strictObject({
        threadId: nonblank,
        limit: z.int().min(1).max(100).default(20),
      }),
      async ({ threadId, limit }) => {
        const [messages, turns] = await Promise.all([
          client.rpc<Message[]>("message.listByThread", { threadId }),
          client.rpc<Turn[]>("turn.listByThread", { threadId }),
        ])
        return {
          threadId,
          messages: messages
            .slice(-limit)
            .map(
              ({ id, sequence, authorType, authorLabel, body, createdAt }) => ({
                id,
                sequence,
                authorType,
                authorLabel,
                body,
                createdAt,
              }),
            ),
          turns: turns
            .slice(-limit)
            .map(
              ({
                id,
                status,
                agentProfileId,
                triggerMessageId,
                completedReply,
              }) => ({
                id,
                status,
                agentProfileId,
                triggerMessageId,
                completedReply,
              }),
            ),
        }
      },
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
      ({ workspaceId, threadId, agentProfileId, body, worktree }) =>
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
      async ({ workspaceId }) =>
        client.rpc("todos.list", await filter(workspaceId)),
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
      ({ workspaceId, ...input }) =>
        createTodo(client, { workspace: workspaceId, ...input }),
    ),
    tool(
      "heph_list_automations",
      "List automations, optionally by workspace",
      scope,
      async ({ workspaceId }) => {
        const automations = await client.rpc<Automation[]>(
          "automations.list",
          await filter(workspaceId),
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
      ({ id }) => client.rpc("automations.runNow", { id }),
    ),
  ]
}

const request = z.object({
  jsonrpc: z.literal("2.0"),
  id: z.union([z.string(), z.number()]).optional(),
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
  const tools = outsideTools(client)
  return async (input: unknown) => {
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
          const result = await tool.call(
            call.data.arguments === undefined ? {} : call.data.arguments,
          )
          const text = JSON.stringify(result ?? null, (_key, value) =>
            typeof value === "string" ? client.redact(value) : value,
          )
          return ok({ content: [{ type: "text", text: client.redact(text) }] })
        } catch (error) {
          const message =
            error instanceof z.ZodError
              ? z.prettifyError(error)
              : error instanceof Error
                ? error.message
                : "Tool failed"
          return ok({
            isError: true,
            content: [{ type: "text", text: client.redact(message) }],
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
  for await (const line of createInterface({
    input: stdin,
    crlfDelay: Infinity,
  })) {
    let input: unknown
    try {
      input = JSON.parse(line)
    } catch {
      stdout.write(`${JSON.stringify(failure(null, -32700, "Parse error"))}\n`)
      continue
    }
    const response = await handle(input)
    if (response) stdout.write(`${JSON.stringify(response)}\n`)
  }
}
