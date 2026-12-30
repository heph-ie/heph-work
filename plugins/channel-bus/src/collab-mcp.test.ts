import { Client } from "@modelcontextprotocol/sdk/client/index.js"
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js"
import { expect, it, vi } from "vitest"
import { createCollabBridgeServer } from "./collab-bridge.js"
import {
  COLLAB_TOOL_INPUT_SCHEMAS,
  type CollabMcpDeps,
  createCollabMcpHandlers,
} from "./collab-mcp.js"

const ctx = {
  workspaceId: "project",
  threadId: "parent",
  turnId: "turn",
  agentProfileId: "agent",
  isSubagent: false,
}

it("advertises the same exclusive selectors the handlers enforce", async () => {
  const handlers = createCollabMcpHandlers({} as CollabMcpDeps)
  for (const [name, fields, base] of [
    [
      "delegate_task",
      ["targetAgent", "targetAgentProfileId", "targetEngine"],
      { task: "work" },
    ],
    ["task_status", ["taskId", "taskIds"], {}],
    ["task_send", ["taskId", "childThreadId"], { message: "hello" }],
  ] as const) {
    expect(COLLAB_TOOL_INPUT_SCHEMAS[name]).toMatchObject({
      oneOf: fields.map((key) => ({ required: [key] })),
    })
    await expect(handlers[name](ctx, base)).rejects.toThrow("exactly one")
    await expect(
      handlers[name](ctx, {
        ...base,
        [fields[0]]: "x",
        [fields[1]]: name === "task_status" ? ["y"] : "y",
      }),
    ).rejects.toThrow("exactly one")
  }
  expect(COLLAB_TOOL_INPUT_SCHEMAS.task_status).toMatchObject({
    properties: { taskIds: { minItems: 1, maxItems: 20 } },
  })
  for (const taskIds of [[], [" "], Array(21).fill("x")]) {
    await expect(handlers.task_status(ctx, { taskIds })).rejects.toThrow(
      "taskIds",
    )
  }
})

it("resolves task IDs in the caller's scope before sending or returning ordered results", async () => {
  const getDelegatedTaskView = vi.fn(
    (parentThreadId: string, taskId: string) => ({
      parentThreadId,
      taskId,
      childThreadId: "child",
    }),
  )
  const sendToDelegatedTask = vi.fn()
  const handlers = createCollabMcpHandlers({
    engine: { getDelegatedTaskView, sendToDelegatedTask },
    store: {
      delegatedTasks: {
        getByChildThread: () => ({ parentThreadId: "parent" }),
      },
      delegatedQuestions: { listPendingByChild: () => [] },
    },
  } as unknown as CollabMcpDeps)
  const taskIds = Array.from({ length: 20 }, (_, index) => String(20 - index))
  await expect(handlers.task_status(ctx, { taskIds })).resolves.toMatchObject({
    tasks: taskIds.map((taskId) => ({ taskId, parentThreadId: "parent" })),
  })
  await handlers.task_send(ctx, { taskId: "a", message: "hello" })
  expect(getDelegatedTaskView).toHaveBeenLastCalledWith("parent", "a")
  expect(sendToDelegatedTask).toHaveBeenCalledWith(
    expect.objectContaining({ childThreadId: "child", message: "hello" }),
  )
})

it("returns actionable MCP errors without leaking daemon messages or stacks", async () => {
  const { server } = await createCollabBridgeServer(async (_name, args) => {
    throw new Error(
      `${(args as { failure: string }).failure} token=private\n at secret/path.ts:1`,
    )
  })
  const [local, remote] = InMemoryTransport.createLinkedPair()
  const client = new Client({ name: "test", version: "1" })
  await server.connect(remote)
  try {
    await client.connect(local)
    for (const [failure, code, retryable] of [
      ["request_conflict: changed fields: body", "request_conflict", false],
      [
        "Nothing was sent: thread x is waiting on a question",
        "task_waiting_for_answer",
        false,
      ],
      [
        "Specify exactly one of targetAgent, targetEngine",
        "invalid_target",
        false,
      ],
      [
        "delegated task abc does not belong to thread xyz",
        "permission_denied",
        false,
      ],
      ["delegated task abc not found", "not_found", false],
      ["fetch failed", "unavailable", true],
      ["unexpected", "tool_error", false],
    ] as const) {
      const result = await client.callTool({
        name: "task_send",
        arguments: { failure },
      })
      expect(result.isError).toBe(true)
      const [{ text }] = result.content as { text: string }[]
      expect(text).not.toMatch(/private|secret|token=/)
      expect(JSON.parse(text)).toMatchObject({
        error: { code, retryable, message: expect.any(String) },
      })
      if (code === "task_waiting_for_answer")
        expect(text).toContain("pending_request")
    }
  } finally {
    await client.close()
    await server.close()
  }
})
