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

export { MCP_RESULT_MAX_BYTES, toolsForRole }

/**
 * Daemon-invoked tool execution. The stdio entry wires this to an
 * authenticated `collab.invoke` RPC round-trip; tests inject doubles.
 */
export type CollabInvoke = (
  tool: CollabToolName,
  params: unknown,
) => Promise<unknown>

interface ToolResult {
  content: Array<{ type: "text"; text: string }>
  isError?: boolean
}

function boundToolResultJson(text: string, maxBytes: number): string {
  const originalBytes = Buffer.byteLength(text, "utf8")
  if (originalBytes <= maxBytes) return text

  // A UTF-8 byte cap bounds UTF-16 code-unit length (each UTF-16 unit
  // encodes to at least 1 UTF-8 byte), avoiding huge allocations.
  let candidate = text.slice(0, maxBytes)
  const lastUnit = candidate.charCodeAt(candidate.length - 1)
  if (lastUnit >= 0xd800 && lastUnit <= 0xdbff) {
    candidate = candidate.slice(0, -1)
  }
  const codePoints = Array.from(candidate)
  const wrap = (count: number): string =>
    JSON.stringify({
      truncated: true,
      originalBytes,
      preview: codePoints.slice(0, count).join(""),
    })

  if (Buffer.byteLength(wrap(0), "utf8") > maxBytes) {
    return wrap(0)
  }
  let lo = 0
  let hi = codePoints.length
  while (lo < hi) {
    const mid = Math.ceil((lo + hi) / 2)
    if (Buffer.byteLength(wrap(mid), "utf8") <= maxBytes) {
      lo = mid
    } else {
      hi = mid - 1
    }
  }
  return wrap(lo)
}

/**
 * Role-scoped tool whitelist enforced on the agent-facing side of the
 * bridge (BF-4). `gate.resolve`, `gate.cancel`, and any other daemon
 * RPC remain unreachable from MCP, and subagent sessions cannot call
 * Lead-only orchestration tools (nor vice versa).
 */
export async function callCollabTool(
  name: string,
  args: unknown,
  invoke: CollabInvoke,
  opts?: { isSubagent?: boolean },
): Promise<ToolResult> {
  if (!COLLAB_TOOLS.includes(name as CollabToolName)) {
    throw new Error(
      `unknown collab tool "${name}" — allowed: ${COLLAB_TOOLS.join(", ")}`,
    )
  }
  if (opts?.isSubagent !== undefined) {
    const roleTools = toolsForRole(opts.isSubagent)
    if (!roleTools.includes(name as CollabToolName)) {
      throw new Error(
        `collab tool "${name}" is not allowed for ${opts.isSubagent ? "subagent" : "lead"} role`,
      )
    }
  }
  const result = await invoke(name as CollabToolName, args ?? {})
  const serialized = boundToolResultJson(
    JSON.stringify(result ?? {}),
    MCP_RESULT_MAX_BYTES,
  )
  return {
    content: [{ type: "text", text: serialized }],
  }
}

/**
 * Builds the bridge's MCP server. Returns the plain handler functions
 * alongside the SDK server so unit tests can drive role discovery and
 * the whitelist without spawning a stdio process.
 */
export function createCollabBridgeServer(
  invoke: CollabInvoke,
  opts?: { isSubagent?: boolean },
): {
  server: Server
  listTools: () => Promise<
    Array<{
      name: CollabToolName
      description: string
      inputSchema: object
    }>
  >
  callTool: (name: string, args: unknown) => Promise<ToolResult>
} {
  const isSubagent = opts?.isSubagent ?? false
  const roleTools = toolsForRole(isSubagent)
  const listTools = async () =>
    roleTools.map((name) => ({
      name,
      description: COLLAB_TOOL_DESCRIPTIONS[name],
      inputSchema: COLLAB_TOOL_INPUT_SCHEMAS[name],
    }))
  const server = new Server(
    { name: "heph-collab", version: "0.2.0" },
    { capabilities: { tools: {} } },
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
        { isSubagent },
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
    callTool: (name, args) =>
      callCollabTool(name, args, invoke, { isSubagent }),
  }
}

export function createCollabInvoke(
  env: NodeJS.ProcessEnv,
  signal?: AbortSignal,
): CollabInvoke {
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

  return async (tool, params) => {
    const payload = { tool, threadId, agentProfileId, isSubagent, params }
    const response = await fetch(endpoint, {
      method: "POST",
      headers: {
        authorization: `Bearer ${token}`,
        "content-type": "application/json",
      },
      signal: signal ?? null,
      body: JSON.stringify(
        scoped
          ? payload
          : {
              id: randomUUID(),
              method: "collab.invoke",
              params: payload,
            },
      ),
    })
    const body = (await response.json()) as {
      result?: unknown
      error?: { message?: string } | string
    }
    if (!response.ok || body.error) {
      throw new Error(
        typeof body.error === "string"
          ? body.error
          : (body.error?.message ??
              `collab.invoke failed (${response.status})`),
      )
    }
    return body.result
  }
}

export async function runCollabBridgeStdio(): Promise<void> {
  const ac = new AbortController()
  const invoke = createCollabInvoke(process.env, ac.signal)
  const abort = () => ac.abort()
  process.stdin.once("end", abort)
  process.stdin.once("close", abort)
  process.once("SIGTERM", abort)

  const isSubagent = process.env.HEPH_IS_SUBAGENT === "1"
  const { server } = createCollabBridgeServer(invoke, { isSubagent })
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
