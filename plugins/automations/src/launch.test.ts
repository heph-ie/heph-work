import { mkdtemp, rmdir } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { GitError, resolveGitToplevel } from "@heph/node-kit/git"
import type { HephHostContext } from "@heph/plugin-sdk/host"
import type { Automation } from "@heph/protocol"
import { expect, it, vi } from "vitest"
import { launch } from "./launch.js"

const attemptId = "26859312-6ced-440f-b684-b4798b7b8855"
const automation: Automation = {
  id: "auto",
  action: "run_thread",
  workspaceId: "w",
  agentProfileId: "a",
  isolation: "worktree",
  enabled: true,
  scheduleKind: "manual",
  name: "Audit",
  prompt: "Review test results",
  createdAt: new Date().toISOString(),
  updatedAt: new Date().toISOString(),
}

function fixture(create: () => Promise<unknown>) {
  const record = vi.fn(async (_ids: unknown) => {})
  const turn = Promise.withResolvers<unknown>()
  const dispatch = vi.fn(async (method: string) => {
    switch (method) {
      case "workspace.resolveRoot":
        return { rootPath: "/workspace" }
      case "channel.create":
        return { id: "c" }
      case "thread.create":
        return { id: "t" }
      case "worktree.create":
        return create()
      case "channels.postHumanMessage":
        expect(record).toHaveBeenCalledOnce()
        return turn.promise
      default:
        throw new Error(method)
    }
  })
  const ctx = { rpc: { dispatch } } as unknown as HephHostContext
  const start = () =>
    launch(ctx, automation, record, new AbortController().signal, attemptId)
  return { start, dispatch, record, turn }
}

it("records a shared-root note for a non-Git directory before posting", async () => {
  const dir = await mkdtemp(join(tmpdir(), "heph-non-git-"))
  try {
    const { start, record, turn, dispatch } = fixture(() =>
      resolveGitToplevel(dir),
    )
    const { posted } = await start()
    expect(record).toHaveBeenCalledWith({
      channelId: "c",
      threadId: "t",
      note: expect.stringContaining("shared"),
    })
    expect(dispatch).toHaveBeenCalledWith("channels.postHumanMessage", {
      threadId: "t",
      body: automation.prompt,
      executionAttemptId: attemptId,
      expectedAgentId: "a",
    })
    turn.resolve({ dispatchedTurns: [] })
    await expect(posted).rejects.toThrow("No agent turn")
  } finally {
    await rmdir(dir)
  }
})

it("never falls back to shared writes when checkout fails", async () => {
  const { start, dispatch } = fixture(async () => {
    throw new GitError(
      "checkout failed",
      ["worktree", "add"],
      "fatal: not a git repository",
      "",
    )
  })
  await expect(start()).rejects.toThrow("checkout failed")
  expect(dispatch).not.toHaveBeenCalledWith(
    "channels.postHumanMessage",
    expect.anything(),
  )
})
