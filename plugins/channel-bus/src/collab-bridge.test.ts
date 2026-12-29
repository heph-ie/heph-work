import { Client } from "@modelcontextprotocol/sdk/client/index.js"
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js"
import { afterEach, expect, it, vi } from "vitest"
import {
  createCollabBridgeServer,
  createCollabInvoke,
} from "./collab-bridge.js"
import { collabMcpServerSpec } from "./collab-mcp.js"

const session = {
  threadId: "child",
  agentProfileId: "writer",
  isSubagent: true,
}
const bridge = { daemonUrl: "http://localhost:8000", daemonToken: "master" }
const params = { question: "Proceed?" }
const payload = { tool: "ask_parent", ...session, params }

afterEach(() => {
  vi.unstubAllGlobals()
})

it("passes only the minted session credential and posts the bound identity", async () => {
  const mintCollabToken = vi.fn(() => "scoped")
  const spec = collabMcpServerSpec(session, { ...bridge, mintCollabToken })
  expect(mintCollabToken).not.toHaveBeenCalled()
  const handleId = "first"
  const env = { ...spec.env, ...spec.bindEnv?.(handleId) }
  expect(mintCollabToken).toHaveBeenCalledWith({ ...session, handleId })
  expect(env).not.toHaveProperty("HEPH_TOKEN")
  expect(Object.values(env)).not.toContain("master")
  const post = vi
    .fn<typeof fetch>()
    .mockResolvedValue(Response.json({ result: "yes" }))
  vi.stubGlobal("fetch", post)
  await expect(createCollabInvoke(env)("ask_parent", params)).resolves.toBe(
    "yes",
  )
  const [url, init] = post.mock.calls[0] ?? []
  expect(url).toBe(`${bridge.daemonUrl}/api/collab`)
  expect(init?.method).toBe("POST")
  expect(new Headers(init?.headers).get("authorization")).toBe("Bearer scoped")
  expect(JSON.parse(String(init?.body))).toEqual({ ...payload, handleId })
})

it("never falls back to master auth on a missing or rejected scoped credential", async () => {
  const mintCollabToken = vi.fn(() => "unused")
  const { env } = collabMcpServerSpec(session, {
    ...bridge,
    mintCollabToken,
    collabToken: "explicit",
  })
  expect(env.HEPH_COLLAB_TOKEN).toBe("explicit")
  expect(mintCollabToken).not.toHaveBeenCalled()
  expect(() =>
    createCollabInvoke({ ...env, HEPH_COLLAB_TOKEN: "", HEPH_TOKEN: "master" }),
  ).toThrow("HEPH_COLLAB_TOKEN")
  const post = vi
    .fn<typeof fetch>()
    .mockResolvedValue(
      Response.json({ error: { message: "denied" } }, { status: 403 }),
    )
  vi.stubGlobal("fetch", post)
  await expect(createCollabInvoke(env)("ask_parent", params)).rejects.toThrow(
    "denied",
  )
  expect(post).toHaveBeenCalledTimes(1)
})

it("wraps legacy harness requests in collab.invoke RPC", async () => {
  const { env } = collabMcpServerSpec(session, bridge)
  const post = vi
    .fn<typeof fetch>()
    .mockResolvedValue(Response.json({ result: true }))
  vi.stubGlobal("fetch", post)
  await createCollabInvoke(env)("ask_parent", params)
  const [url, init] = post.mock.calls[0] ?? []
  expect(url).toBe(`${bridge.daemonUrl}/api/rpc`)
  expect(new Headers(init?.headers).get("authorization")).toBe("Bearer master")
  expect(JSON.parse(String(init?.body))).toEqual({
    id: expect.any(String),
    method: "collab.invoke",
    params: payload,
  })
})

it.each([true, false])(
  "keeps discovered tools within issued delegation scope %s",
  async (canDelegate) => {
    const { env } = collabMcpServerSpec({ ...session, canDelegate }, bridge)
    const { server, listTools, callTool } = await createCollabBridgeServer(
      async (tool) => ({ tool }),
      {
        isSubagent: true,
        canDelegate: env.HEPH_CAN_DELEGATE === "1",
        listTools: async () => ({
          tools: [
            "delegate_task",
            "workspace_search_messages",
            "plugin_read",
          ].map((name) => ({
            name,
            description: name,
            inputSchema: { type: "object" },
          })),
          instructions: "",
        }),
      },
    )
    try {
      expect((await listTools()).map(({ name }) => name)).toEqual(
        canDelegate ? ["delegate_task", "plugin_read"] : ["plugin_read"],
      )
      await expect(callTool("workspace_search_messages", {})).rejects.toThrow(
        /subagent/,
      )
      const delegation = callTool("delegate_task", {})
      if (canDelegate)
        await expect(delegation).resolves.toMatchObject({
          content: [{ text: JSON.stringify({ tool: "delegate_task" }) }],
        })
      else await expect(delegation).rejects.toThrow(/subagent/)
    } finally {
      await server.close()
    }
  },
)

it.each([true, false])(
  "initializes MCP and refreshes tools with initial discovery success=%s",
  async (success) => {
    const spec = collabMcpServerSpec(session, {
      ...bridge,
      mintCollabToken: () => "scoped",
    })
    const handleId = "per-handle"
    const env = { ...spec.env, ...spec.bindEnv?.(handleId) }
    const tools = [
      {
        name: "plugin_read",
        description: "Read",
        inputSchema: { type: "object" },
      },
    ]
    const instructions = "Use plugin_read for a managed lookup."
    const post = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(
        success
          ? Response.json({ result: { tools: [], instructions } })
          : Response.json({ error: "unavailable" }, { status: 503 }),
      )
      .mockResolvedValueOnce(Response.json({ result: { tools, instructions } }))
      .mockResolvedValueOnce(Response.json({ result: 42 }))
    vi.stubGlobal("fetch", post)
    const invoke = createCollabInvoke(env)
    const { server } = await createCollabBridgeServer(invoke, {
      isSubagent: true,
      listTools: invoke.listTools,
    })
    const [local, remote] = InMemoryTransport.createLinkedPair()
    const client = new Client({ name: "test", version: "1" })
    await server.connect(remote)
    try {
      await client.connect(local)
      expect(client.getServerVersion()).toEqual({
        name: "heph-collab",
        version: "0.3.0",
      })
      expect(client.getInstructions()).toBe(success ? instructions : undefined)
      expect((await client.listTools()).tools).toEqual(tools)
      expect(
        await client.callTool({ name: "plugin_read", arguments: {} }),
      ).toMatchObject({
        content: [{ text: "42" }],
      })
    } finally {
      await client.close()
      await server.close()
    }
    expect(
      post.mock.calls.map(([, init]) => JSON.parse(String(init?.body))),
    ).toEqual([
      { method: "collab.listTools", ...session, handleId },
      { method: "collab.listTools", ...session, handleId },
      { tool: "plugin_read", params: {}, ...session, handleId },
    ])
  },
)
