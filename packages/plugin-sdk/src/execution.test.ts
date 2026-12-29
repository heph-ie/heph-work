import { expect, it, vi } from "vitest"
import { type HephHostContext, launchIsolatedExecution } from "./host.js"

it("rejects a missing launch attempt before a prompt can become human input", async () => {
  const dispatch = vi.fn(async (method: string) =>
    method.endsWith(".create")
      ? { id: method.split(".")[0] }
      : { messageId: "", outcome: "queued" },
  )
  await expect(
    launchIsolatedExecution(
      { rpc: { dispatch } } as unknown as HephHostContext,
      {
        origin: { kind: "automation", sourceId: "schedule" },
        signal: new AbortController().signal,
        attemptId: "",
        agentProfileId: "a",
        workspaceId: "ws",
        title: "test",
        isolation: "shared",
        body: "run",
        isNonGitError: () => false,
        async record() {},
      },
    ),
  ).rejects.toThrow(/attempt/i)
  expect(dispatch).not.toHaveBeenCalled()
})

it("binds isolated resources and the posted message to one launch attempt", async () => {
  const attemptId = crypto.randomUUID()
  const dispatch = vi.fn(
    async (method: string, input: Record<string, unknown>) =>
      method.endsWith(".create")
        ? { id: method.split(".")[0] }
        : { messageId: input.executionAttemptId, outcome: "queued" },
  )
  const { posted } = await launchIsolatedExecution(
    { rpc: { dispatch } } as unknown as HephHostContext,
    {
      origin: { kind: "todo", sourceId: "card" },
      signal: new AbortController().signal,
      attemptId,
      agentProfileId: "a",
      workspaceId: "ws",
      title: "test",
      isolation: "shared",
      body: "run",
      isNonGitError: () => false,
      async record() {},
    },
  )
  await expect(posted).resolves.toMatchObject({ messageId: attemptId })
  for (const method of ["channel.create", "thread.create"])
    expect(dispatch).toHaveBeenCalledWith(
      method,
      expect.objectContaining({
        origin: { kind: "todo", sourceId: "card", attemptId },
      }),
    )
})

it.each(["channel.create", "thread.create", "worktree.create", "record"])(
  "releases only owned resources when cancelled during %s",
  async (stage) => {
    const controller = new AbortController()
    const dispatch = vi.fn(async (method: string) => {
      if (method === stage) controller.abort()
      return method === "workspace.resolveRoot"
        ? { rootPath: "/repo" }
        : { id: method.split(".")[0] }
    })
    const ctx = { rpc: { dispatch } } as unknown as HephHostContext
    await expect(
      launchIsolatedExecution(ctx, {
        origin: { kind: "automation", sourceId: "schedule" },
        signal: controller.signal,
        attemptId: crypto.randomUUID(),
        agentProfileId: "a",
        workspaceId: "ws",
        title: "test",
        isolation: "worktree",
        body: "run",
        isNonGitError: () => false,
        async record() {
          if (stage === "record") controller.abort()
        },
      }),
    ).rejects.toMatchObject({ name: "AbortError" })
    const methods = dispatch.mock.calls.map(([method]) => method)
    expect(methods).not.toContain("channels.postHumanMessage")
    const cleanup = dispatch.mock.calls.filter(([method]) =>
      /delete|remove/.test(method),
    )
    expect(cleanup).toEqual(
      [
        ["worktree.remove", { worktreeId: "worktree" }],
        ["thread.delete", { threadId: "thread" }],
        ["channel.delete", { channelId: "channel" }],
      ].slice(
        stage === "channel.create" ? 2 : stage === "thread.create" ? 1 : 0,
      ),
    )
  },
)
