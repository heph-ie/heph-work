import {
  mkdirSync,
  mkdtempSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs"
import os from "node:os"
import path from "node:path"
import { pathToFileURL } from "node:url"
import type { HephStore } from "@heph/store"
import { afterEach, beforeEach, expect, it, vi } from "vitest"
import { LogRing } from "./log-ring.js"
import { type DaemonHandle, startDaemon } from "./server.js"
import {
  DEFAULT_DAEMON_SETTINGS,
  loadDaemonSettings,
} from "./settings-store.js"

function createGraph(
  store: HephStore,
  rootPath = "/tmp/demo",
): {
  workspaceId: string
  threadId: string
} {
  const workspace = store.workspaces.create({
    name: "demo",
    rootPath,
  })
  const agent = store.agents.create({
    workspaceId: workspace.id,
    name: "claude",
    providerId: "claude-code",
    permissionPolicy: "ask",
  })
  const channel = store.channels.create({
    workspaceId: workspace.id,
    kind: "channel",
    name: "core",
    leadAgentId: agent.id,
    memberAgentIds: [agent.id],
  })
  const thread = store.threads.create({
    channelId: channel.id,
    workspaceId: workspace.id,
  })
  return { workspaceId: workspace.id, threadId: thread.id }
}
let homeDir: string
let daemon: DaemonHandle
const logger = vi.fn()
function boot() {
  return startDaemon({
    homeDir,
    profilesDir: homeDir,
    profile: "headless",
    token: "test-token",
    dbPath: path.join(homeDir, "test.db"),
    logger,
  })
}
beforeEach(async () => {
  homeDir = mkdtempSync(path.join(os.tmpdir(), "settings-"))
  writeFileSync(
    path.join(homeDir, "headless.cordis.patch.yml"),
    "plugins: {}\n",
  )
  daemon = await boot()
})
afterEach(async () => {
  await daemon.stop()
  rmSync(homeDir, { recursive: true, force: true })
})
async function rpc(method: string, params?: unknown) {
  const response = await fetch(`${daemon.url}/api/rpc`, {
    method: "POST",
    headers: {
      authorization: `Bearer ${daemon.token}`,
      "content-type": "application/json",
    },
    body: JSON.stringify({ id: "1", method, params }),
  })
  const payload = (await response.json()) as {
    result: unknown
    error?: { message: string }
  }
  if (payload.error) throw new Error(payload.error.message)
  return payload.result
}
it("clamps preferences and reloads after restart", async () => {
  expect(await rpc("settings.get")).toEqual(DEFAULT_DAEMON_SETTINGS)
  const patch = {
    idleTimeoutMinutes: 0,
    maxAutoHops: 99,
    gateTimeoutMinutes: 130,
    defaultShell: "zsh",
    worktreeBranchPrefix: "dev/",
    worktreeSetupPolicy: "skip",
  }
  const expected = {
    ...patch,
    idleTimeoutMinutes: 1,
    maxAutoHops: 20,
    gateTimeoutMinutes: 120,
    mcpServers: [],
  }
  expect(await rpc("settings.patch", patch)).toEqual(expected)
  await expect(rpc("settings.patch", { mcpServers: [] })).rejects.toThrow()
  await daemon.stop()
  daemon = await boot()
  expect(await rpc("settings.get")).toEqual(expected)
})
it("normalizes branch prefixes and rejects unsafe patches without changing the saved value", async () => {
  expect(
    await rpc("settings.patch", { worktreeBranchPrefix: " team/feat " }),
  ).toMatchObject({ worktreeBranchPrefix: "team/feat/" })
  for (const worktreeBranchPrefix of [
    "",
    "/",
    "-x",
    "a//b",
    "feat//",
    "/feat",
    "a..b",
    "x/.hidden",
    "test.lock/y",
    "bad name",
    "a@{b",
    "bad\\name",
    "a:",
    "a.",
    "a*",
  ]) {
    await expect(
      rpc("settings.patch", { worktreeBranchPrefix }),
    ).rejects.toThrow()
  }
  expect(loadDaemonSettings(homeDir).worktreeBranchPrefix).toBe("team/feat/")
})
it("falls back to heph/ for invalid persisted prefixes without losing unrelated preferences", () => {
  writeFileSync(
    path.join(homeDir, "settings.json"),
    JSON.stringify({
      worktreeBranchPrefix: "../",
      worktreeSetupPolicy: "skip",
    }),
  )
  expect(loadDaemonSettings(homeDir)).toMatchObject({
    worktreeBranchPrefix: "heph/",
    worktreeSetupPolicy: "skip",
  })
})
it("preserves skipped hooks across unrelated patches and rejects invalid policies", async () => {
  expect(await rpc("settings.get")).toMatchObject({
    worktreeSetupPolicy: "auto",
  })
  await rpc("settings.patch", { worktreeSetupPolicy: "skip" })
  await expect(
    rpc("settings.patch", { worktreeSetupPolicy: "always" }),
  ).rejects.toThrow()
  expect(await rpc("settings.update", { defaultShell: "bash" })).toMatchObject({
    effectiveSettings: { worktreeSetupPolicy: "skip" },
  })
  expect(loadDaemonSettings(homeDir).worktreeSetupPolicy).toBe("skip")
})
it("keeps MCP env private through edits, restart and removal", async () => {
  const env = { TOKEN: "sensitive" }
  const spec = { id: "demo", command: "tool" }
  await expect(rpc("mcp.upsert", { ...spec, command: " " })).rejects.toThrow()
  expect(await rpc("mcp.upsert", { ...spec, env })).toEqual({
    ...spec,
    managed: true,
    envKeys: ["TOKEN"],
  })
  spec.command = "updated"
  await rpc("mcp.upsert", spec)
  const visible = { ...spec, envKeys: ["TOKEN"] }
  expect(await rpc("mcp.list")).toEqual([{ ...visible, managed: true }])
  expect(await rpc("settings.get")).toEqual({
    ...DEFAULT_DAEMON_SETTINGS,
    mcpServers: [visible],
  })
  expect(statSync(path.join(homeDir, "settings.json")).mode & 0o777).toBe(0o600)
  await daemon.stop()
  daemon = await boot()
  expect(daemon.ctx.mcpRegistry.listAll()).toEqual([{ ...spec, env }])
  expect(await rpc("mcp.delete", { id: spec.id })).toEqual({ removed: true })
  expect(await rpc("mcp.list")).toEqual([])
  expect(loadDaemonSettings(homeDir).mcpServers).toEqual([])
})
it("reports bound port and filters forwarded plugin logs", async () => {
  expect(await rpc("daemon.info")).toMatchObject({
    homeDir,
    profile: "headless",
    port: daemon.port,
    host: "127.0.0.1",
    uptimeMs: expect.any(Number),
    startedAt: expect.any(String),
  })
  const log = (
    daemon.ctx as unknown as {
      logger: Record<"warn" | "error", (message: string) => void>
    }
  ).logger
  log.warn("slow")
  log.error("failed")
  expect(logger).toHaveBeenCalledWith("slow", undefined)
  for (const [level, message] of [
    ["warn", "slow"],
    ["error", "failed"],
  ]) {
    expect(await rpc("daemon.logs", { level, limit: 1 })).toEqual({
      entries: [expect.objectContaining({ level, message })],
    })
  }
  const ring = new LogRing(1)
  ring.push("info", "one")
  ring.push("info", "two")
  expect(ring.list().map((entry) => entry.seq)).toEqual([2])
  ring.clear()
  expect(ring.list()).toEqual([])
})
it("counts cache bytes and protects referenced files unless clearing all", async () => {
  const attachments = path.join(homeDir, "attachments")
  const avatars = path.join(homeDir, "avatars")
  mkdirSync(attachments)
  mkdirSync(avatars)
  const file = path.join(attachments, "active image")
  writeFileSync(file, "abc")
  writeFileSync(path.join(attachments, "unused"), "xy")
  writeFileSync(path.join(avatars, "icon"), "a")
  daemon.ctx.artifacts.attach({
    ...createGraph(daemon.store),
    kind: "file",
    label: "active",
    uri: pathToFileURL(file).href,
  })
  const dbBytes = statSync(path.join(homeDir, "test.db")).size
  expect(await rpc("storage.stats")).toEqual({
    dbBytes,
    attachmentsCount: 2,
    attachmentsBytes: 5,
    avatarsCount: 1,
    avatarsBytes: 1,
    totalBytes: dbBytes + 6,
  })
  expect(await rpc("storage.clearAttachments")).toEqual({
    deletedCount: 1,
    freedBytes: 2,
  })
  expect(statSync(file).size).toBe(3)
  expect(await rpc("storage.clearAttachments", { all: true })).toEqual({
    deletedCount: 1,
    freedBytes: 3,
  })
  expect(await rpc("storage.stats")).toMatchObject({
    attachmentsCount: 0,
    avatarsCount: 1,
  })
})
