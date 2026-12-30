import { randomUUID } from "node:crypto"
import { pathToFileURL } from "node:url"
import { Server } from "@modelcontextprotocol/sdk/server/index.js"
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js"
import {
  CallToolRequestSchema,
  type CallToolResult,
  ListToolsRequestSchema,
} from "@modelcontextprotocol/sdk/types.js"
import {
  COLLAB_TOOL_DESCRIPTIONS,
  COLLAB_TOOL_INPUT_SCHEMAS,
  COLLAB_TOOLS,
  type CollabToolName,
  MCP_RESULT_MAX_BYTES,
  toolsForRole,
} from "./collab-mcp.js"
import { boundToolResultJson, isToolFailure } from "./tool-result.js"

export { MCP_RESULT_MAX_BYTES, toolsForRole }

/**
 * Daemon-invoked tool execution. The stdio entry wires this to an
 * authenticated `collab.invoke` RPC round-trip; tests inject doubles.
 */
export type CollabInvoke = (tool: string, params: unknown) => Promise<unknown>

interface ToolDescriptor {
  name: string
  description: string
  inputSchema: object
}

type DiscoverTools = (signal?: AbortSignal) => Promise<{
  tools: ToolDescriptor[]
  instructions: string
}>

interface ToolResult {
  content: Array<{ type: "text"; text: string }>
  isError?: boolean
}

// Built-ins can be prefiltered locally. Plugin eligibility is daemon-owned.
export async function callCollabTool(
  name: string,
  args: unknown,
  invoke: CollabInvoke,
  opts?: { isSubagent?: boolean; canDelegate?: boolean },
): Promise<ToolResult> {
  if (!/^[a-z][a-z0-9_]{1,63}$/.test(name)) {
    throw new Error(
      `unknown collab tool "${name}" — allowed: ${COLLAB_TOOLS.join(", ")}`,
    )
  }
  if (
    opts?.isSubagent !== undefined &&
    COLLAB_TOOLS.includes(name as CollabToolName)
  ) {
    const roleTools = toolsForRole(opts.isSubagent, opts.canDelegate)
    if (!roleTools.includes(name as CollabToolName)) {
      throw new Error(
        `collab tool "${name}" is not allowed for ${opts.isSubagent ? "subagent" : "lead"} role`,
      )
    }
  }
  const result = await invoke(name, args ?? {})
  const serialized = boundToolResultJson(
    JSON.stringify(result ?? {}),
    MCP_RESULT_MAX_BYTES,
  )
  return {
    content: [{ type: "text", text: serialized }],
    ...(isToolFailure(result) ? { isError: true } : {}),
  }
}

/**
 * Builds the bridge's MCP server. Returns the plain handler functions
 * alongside the SDK server so unit tests can drive role discovery and
 * the whitelist without spawning a stdio process.
 */
export async function createCollabBridgeServer(
  invoke: CollabInvoke,
  opts?: {
    isSubagent?: boolean
    canDelegate?: boolean
    listTools?: DiscoverTools
  },
): Promise<{
  server: Server
  listTools: () => Promise<ToolDescriptor[]>
  callTool: (name: string, args: unknown) => Promise<ToolResult>
}> {
  const isSubagent = opts?.isSubagent ?? false
  const discover = opts?.listTools
  // Discovery can narrow the issued tools, including nested delegation.
  const role = { isSubagent, canDelegate: opts?.canDelegate }
  const core = toolsForRole(isSubagent, role.canDelegate)
  // Initialization is best effort. Always recheck eligibility on tools/list.
  const initial = await discover?.(AbortSignal.timeout(3000)).catch(
    () => undefined,
  )
  const listTools = async () =>
    discover
      ? (await discover()).tools.filter(
          ({ name }) =>
            !COLLAB_TOOLS.includes(name as CollabToolName) ||
            core.includes(name as CollabToolName),
        )
      : core.map((name) => ({
          name,
          description: COLLAB_TOOL_DESCRIPTIONS[name],
          inputSchema: COLLAB_TOOL_INPUT_SCHEMAS[name],
        }))
  const server = new Server(
    { name: "heph-collab", version: "0.3.0" },
    { capabilities: { tools: {} }, instructions: initial?.instructions },
  )
  server.setRequestHandler(ListToolsRequestSchema, async () => ({
    tools: await listTools(),
  }))
  server.setRequestHandler(CallToolRequestSchema, async (request) => {
    const name = request.params.name
    const toolError = (message: string): CallToolResult => ({
      content: [{ type: "text", text: message }],
      isError: true,
    })
    try {
      const result = await callCollabTool(
        name,
        request.params.arguments,
        invoke,
        role,
      )
      const toolResult: CallToolResult = {
        content: result.content,
        ...(result.isError === true ? { isError: true } : {}),
      }
      return toolResult
    } catch (error) {
      return toolError(error instanceof Error ? error.message : String(error))
    }
  })
  return {
    server,
    listTools,
    callTool: (name, args) => callCollabTool(name, args, invoke, role),
  }
}

export function createCollabInvoke(
  env: NodeJS.ProcessEnv,
  signal?: AbortSignal,
): CollabInvoke & { listTools: DiscoverTools } {
  function required(key: string): string {
    const value = env[key]
    if (!value) throw new Error(`collab bridge requires env ${key}`)
    return value
  }

  const threadId = required("HEPH_THREAD_ID")
  const agentProfileId = required("HEPH_AGENT_PROFILE_ID")
  const isSubagent = env.HEPH_IS_SUBAGENT === "1"
  const scoped = env.HEPH_COLLAB_ENDPOINT !== undefined
  const endpoint = scoped
    ? required("HEPH_COLLAB_ENDPOINT")
    : `${required("HEPH_DAEMON_URL")}/api/rpc`
  const token = required(scoped ? "HEPH_COLLAB_TOKEN" : "HEPH_TOKEN")

  async function post<T>(
    method: "collab.invoke" | "collab.listTools",
    args: object,
    timeout?: AbortSignal,
  ): Promise<T> {
    const payload = {
      threadId,
      agentProfileId,
      isSubagent,
      handleId: env.HEPH_COLLAB_HANDLE_ID,
      ...args,
    }
    const response = await fetch(endpoint, {
      method: "POST",
      headers: {
        authorization: `Bearer ${token}`,
        "content-type": "application/json",
      },
      signal:
        timeout && signal
          ? AbortSignal.any([signal, timeout])
          : (timeout ?? signal ?? null),
      body: JSON.stringify(
        scoped
          ? method === "collab.invoke"
            ? payload
            : { ...payload, method }
          : {
              id: randomUUID(),
              method,
              params: payload,
            },
      ),
    })
    const body = (await response.json()) as {
      result: T
      error?: { message?: string } | string
    }
    if (!response.ok || body.error) {
      throw new Error(
        typeof body.error === "string"
          ? body.error
          : (body.error?.message ?? `${method} failed (${response.status})`),
      )
    }
    return body.result
  }
  const invoke: CollabInvoke = (tool, params) =>
    post("collab.invoke", { tool, params })
  const listTools: DiscoverTools = (timeout) =>
    post("collab.listTools", {}, timeout)
  return Object.assign(invoke, { listTools })
}

export async function runCollabBridgeStdio(): Promise<void> {
  const ac = new AbortController()
  const invoke = createCollabInvoke(process.env, ac.signal)
  const abort = () => ac.abort()
  process.stdin.once("end", abort)
  process.stdin.once("close", abort)
  process.once("SIGTERM", abort)

  const isSubagent = process.env.HEPH_IS_SUBAGENT === "1"
  const { server } = await createCollabBridgeServer(invoke, {
    isSubagent,
    canDelegate: process.env.HEPH_CAN_DELEGATE === "1",
    listTools: invoke.listTools,
  })
  await server.connect(new StdioServerTransport())
}

const invokedDirectly =
  process.argv[1] !== undefined &&
  import.meta.url === pathToFileURL(process.argv[1]).href

if (invokedDirectly) {
  runCollabBridgeStdio().catch((error) => {
    console.error(error)
    process.exit(1)
  })
}
