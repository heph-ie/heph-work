import { fileURLToPath } from "node:url"
import { AcpRuntimePlugin } from "@core/acp-runtime"
import { ChannelBusPlugin } from "@core/channel-bus"
import { WorktreePlugin } from "@core/worktree"
import { type DaemonHandle, startDaemon } from "@heph/daemon"
import { describe, expect, it } from "vitest"
import { DshCompatPlugin } from "./host-plugin.js"

/**
 * Sibling-fiber assembly regression (Blocker 1 / Rev 3): all four host
 * plugins mount as SIBLING fibers on the root context with NO manual
 * config getters — the lazy resolvers must reach `ctx.acp` /
 * `ctx.worktree` through the realm root. Proves a dispatched
 * `channels.postHumanMessage` turn completes and `dsh.sessions.fork`
 * resolves the fork host, the two flows that silently returned
 * `undefined` under cordis 4 rc sibling access.
 */

const MOCK_AGENT = fileURLToPath(
  new URL(
    "../../acp-runtime/tests/fixtures/mock-acp-agent.mjs",
    import.meta.url,
  ),
)

async function startSiblingDaemon(dbPath: string): Promise<DaemonHandle> {
  const { mkdirSync, writeFileSync } = await import("node:fs")
  const path = await import("node:path")
  const { tmpdir } = await import("node:os")
  const home = path.join(
    tmpdir(),
    `heph-sibling-${Math.random().toString(36).slice(2)}`,
  )
  const profiles = path.join(home, "profiles")
  mkdirSync(profiles, { recursive: true })
  writeFileSync(
    path.join(profiles, "headless.cordis.patch.yml"),
    [
      "plugins:",
      '  "@core/worktree":',
      "    enabled: true",
      '  "@core/acp-runtime":',
      "    enabled: true",
      "    presetOverrides:",
      '      "claude-code":',
      '        command: "node"',
      `        args: [${JSON.stringify(MOCK_AGENT)}]`,
      '  "@core/channel-bus":',
      "    enabled: true",
      '  "@core/dsh-compat":',
      "    enabled: true",
    ].join("\n"),
    "utf8",
  )
  return await startDaemon({
    host: "127.0.0.1",
    port: 0,
    token: "secret-tok",
    dbPath,
    profile: "headless",
    homeDir: home,
    profilesDir: profiles,
    resolvePlugin: (id) => {
      switch (id) {
        case "@core/worktree":
          return WorktreePlugin
        case "@core/acp-runtime":
          return AcpRuntimePlugin
        case "@core/channel-bus":
          return ChannelBusPlugin
        case "@core/dsh-compat":
          return DshCompatPlugin
        default:
          return undefined
      }
    },
    logger: () => {},
  })
}

async function rpc(
  daemon: DaemonHandle,
  method: string,
  params: unknown,
): Promise<Record<string, unknown>> {
  const response = await fetch(`${daemon.url}/api/rpc`, {
    method: "POST",
    headers: {
      authorization: "Bearer secret-tok",
      "content-type": "application/json",
    },
    body: JSON.stringify({ id: "1", method, params }),
  })
  expect(response.status).toBe(200)
  const envelope = (await response.json()) as {
    result?: unknown
    error?: { message: string }
  }
  if (envelope.error !== undefined) {
    throw new Error(`rpc ${method} failed: ${envelope.error.message}`)
  }
  return envelope as Record<string, unknown>
}

async function waitFor(
  predicate: () => boolean,
  timeoutMs = 20_000,
): Promise<void> {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (predicate()) return
    await new Promise((resolve) => setTimeout(resolve, 100))
  }
  throw new Error("condition not met within timeout")
}

describe("four-sibling plugin assembly (no manual getters)", () => {
  it("dispatches a channel turn and forks a session across siblings", async () => {
    const daemon = await startSiblingDaemon(":memory:")
    try {
      // A real cwd: the ACP child process spawns with it.
      const { mkdtempSync } = await import("node:fs")
      const { tmpdir } = await import("node:os")
      const path = await import("node:path")
      const cwd = mkdtempSync(path.join(tmpdir(), "heph-sib-cwd-"))
      const ws = daemon.store.workspaces.create({
        name: "sib",
        rootPath: cwd,
      })
      const agent = daemon.store.agents.create({
        workspaceId: ws.id,
        name: "claude",
        providerId: "claude-code",
        permissionPolicy: "full_access",
      })
      const channel = daemon.store.channels.create({
        workspaceId: ws.id,
        kind: "dm",
        name: "dm:claude",
        leadAgentId: agent.id,
        memberAgentIds: [agent.id],
      })
      const thread = daemon.store.threads.create({
        channelId: channel.id,
        workspaceId: ws.id,
        repoPath: cwd,
      })

      const posted = await rpc(daemon, "channels.postHumanMessage", {
        threadId: thread.id,
        body: "say hello",
      })
      const dispatched = posted.result as {
        dispatchedTurns: Array<{ id: string }>
      }
      expect(dispatched.dispatchedTurns).toHaveLength(1)

      // channel-bus -> acp/worktree sibling resolution: the turn runs to
      // completion against the mock ACP agent.
      await waitFor(() => {
        const turn = daemon.store.turns.get(dispatched.dispatchedTurns[0].id)
        return (
          turn !== undefined &&
          (turn.status === "completed" ||
            turn.status === "failed" ||
            turn.status === "cancelled")
        )
      })
      const done = daemon.store.turns.get(dispatched.dispatchedTurns[0].id)
      expect(done?.status).toBe("completed")

      // dsh-compat -> acp sibling resolution: sessions.fork resolves the
      // fork host without any manual getAcp wiring.
      const forked = await rpc(daemon, "dsh.sessions.fork", {
        sessionId: thread.id,
        atSeq: 1,
      })
      const forkResult = forked.result as {
        id: string
        inheritedEventCount: number
      }
      expect(forkResult.id).not.toBe(thread.id)
      expect(forkResult.inheritedEventCount).toBeGreaterThanOrEqual(1)
    } finally {
      await daemon.stop()
    }
  })
})
