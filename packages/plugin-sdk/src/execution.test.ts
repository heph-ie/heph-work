import { expect, it, vi } from "vitest"
import { type HephHostContext, launchIsolatedExecution } from "./host.js"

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
        origin: { kind: "automation" },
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
