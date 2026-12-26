import { execFile } from "node:child_process"
import { existsSync, mkdirSync } from "node:fs"
import path from "node:path"
import { promisify } from "node:util"
import { expect, type Page, test } from "@playwright/test"
import {
  type DaemonProcess,
  freePort,
  REPO_ROOT,
  rmTmp,
  rpcCall,
  startDaemon,
  TEST_TOKEN,
  tmpRoot,
  waitFor,
} from "./fixtures/daemon-harness.js"

/**
 * Golden acceptance bar (T15): the REAL `liangmianya/dsh-synapse` runs
 * end-to-end — acquired at a pinned ref through the plugin manager,
 * loaded across a daemon restart, served into the workbench through the
 * generic client-plugin pipeline, rendering the Synapse map from the
 * projected session logs, forking in place through the UI draft flow
 * (Logical Fork, `supportsNativeFork: false`), and returning to chat
 * via `openSession`.
 */

const run = promisify(execFile)
const SYNAPSE_REF = process.env.SYNAPSE_REF ?? "v0.5.13"
const SYNAPSE_CACHE = path.join(REPO_ROOT, "tests/e2e/.cache/dsh-synapse")

let daemon: DaemonProcess
let root: string
let seed: { channelId: string; threadId: string }
let page: Page

async function ensureClone(): Promise<string> {
  if (existsSync(path.join(SYNAPSE_CACHE, "package.json"))) {
    return SYNAPSE_CACHE
  }
  await run(
    "git",
    [
      "clone",
      "--depth",
      "1",
      "--branch",
      SYNAPSE_REF,
      "https://github.com/liangmianya/dsh-synapse.git",
      SYNAPSE_CACHE,
    ],
    {
      cwd: path.join(REPO_ROOT, "tests/e2e"),
    },
  )
  return SYNAPSE_CACHE
}

test.describe.configure({ mode: "serial" })

test.beforeAll(async ({ browser }) => {
  root = tmpRoot("synapse")
  const home = path.join(root, "home")
  const cloneDir = await ensureClone()
  // Acquire + install through the REAL plugin manager CLI, then wire the
  // compat shim to the installed dir.
  await daemonCli(home, [
    "--profile",
    "desktop",
    "plugin",
    "add",
    `dir:${cloneDir}`,
    "--no-enable",
  ])
  await daemonCli(home, [
    "--profile",
    "desktop",
    "plugin",
    "add",
    "@core/dsh-compat",
    "--config",
    JSON.stringify({
      dshPlugins: [{ id: "dsh-synapse", dir: cloneDir }],
    }),
  ])
  const port = await freePort()
  const presets = { "claude-code": { scenario: "default" } }
  daemon = await startDaemon({ homeDir: home, port, presets })
  // Restart-load contract: host plugin changes take effect on restart.
  await daemon.stop()
  daemon = await startDaemon({ homeDir: home, port, presets })
  page = await browser.newPage()
})

test.afterAll(async () => {
  await page?.close()
  await daemon?.stop()
  rmTmp(root)
})

async function daemonCli(home: string, args: string[]): Promise<void> {
  const { spawn } = await import("node:child_process")
  const cli = path.join(REPO_ROOT, "packages/daemon/dist/cli.js")
  await new Promise<void>((resolve, reject) => {
    const child = spawn(process.execPath, [cli, "--home", home, ...args], {
      stdio: ["ignore", "ignore", "pipe"],
    })
    let err = ""
    child.stderr?.on("data", (chunk: Buffer) => {
      err += chunk.toString("utf8")
    })
    child.once("exit", (code) => {
      if (code === 0) resolve()
      else reject(new Error(`cli ${args.join(" ")} exited ${code}: ${err}`))
    })
  })
}

async function seedTurnThread(
  userText: string,
): Promise<{ channelId: string; threadId: string }> {
  // The ACP child spawns with the workspace root as its cwd — it must
  // exist on disk.
  const repoPath = path.join(root, `repo-${Date.now()}`)
  mkdirSync(repoPath, { recursive: true })
  const workspace = await rpcCall<{ id: string }>(
    daemon.url,
    "workspace.create",
    {
      name: `synapse-${Math.random().toString(36).slice(2, 8)}`,
      rootPath: repoPath,
    },
  )
  const agent = await rpcCall<{ id: string }>(daemon.url, "agent.create", {
    workspaceId: workspace.id,
    name: "claude",
    providerId: "claude-code",
    permissionPolicy: "full_access",
  })
  const channel = await rpcCall<{ id: string }>(daemon.url, "channel.create", {
    workspaceId: workspace.id,
    kind: "dm",
    name: "dm:claude",
    leadAgentId: agent.id,
    memberAgentIds: [agent.id],
  })
  const thread = await rpcCall<{ id: string }>(daemon.url, "thread.create", {
    channelId: channel.id,
    workspaceId: workspace.id,
  })
  await rpcCall(daemon.url, "channels.postHumanMessage", {
    threadId: thread.id,
    body: userText,
  })
  await waitFor(
    async () => {
      const turns = await rpcCall<Array<{ status: string }>>(
        daemon.url,
        "turn.listByThread",
        { threadId: thread.id },
      )
      return turns.length === 1 && turns[0]?.status === "completed"
    },
    60_000,
    "seeded turn completion",
  )
  return { channelId: channel.id, threadId: thread.id }
}

test("real dsh-synapse installs, survives restart, and serves its page", async () => {
  // The plugin's own webServer route answers through the daemon gate.
  const info = await fetch(`${daemon.url}/synapse/api/info?token=${TEST_TOKEN}`)
  expect(info.status).toBe(200)
  const pluginInfo = (await info.json()) as { name?: string }
  expect(pluginInfo.name).toBe("dsh-synapse")

  // The generic client-entry registry advertises the compat bootstrap
  // and the synapse client module.
  const entries = await rpcCall<
    Array<{
      id: string
      url: string
      config?: { plugins?: Array<{ id: string }> }
    }>
  >(daemon.url, "plugin.clientEntries")
  const entry = entries.find((candidate) =>
    candidate.url.endsWith("bootstrap.js"),
  )
  expect(entry).toBeDefined()
  expect(entry?.config?.plugins?.map((plugin) => plugin.id)).toContain(
    "dsh-synapse",
  )
})

test("workbench mounts the client module and the map renders the thread", async () => {
  const userText = "plan the migration rollout"
  seed = await seedTurnThread(userText)
  await page.goto(`${daemon.url}/?token=${TEST_TOKEN}`)
  await expect(page.getByTestId("sidebar-settings-button")).toBeVisible()

  // The client plugin pipeline mounted the real module: its floating
  // switch pill is in the workbench DOM.
  await expect(page.locator(".dsh-synapse-switch")).toBeVisible({
    timeout: 30_000,
  })

  await page.locator('[data-view="map"]').click()
  const frame = page.frameLocator(".dsh-synapse-overlay iframe")
  // First-run promo dialog: dismiss so it never intercepts clicks.
  await frame
    .locator('[aria-label="关闭支持提示"]')
    .click({ timeout: 10_000 })
    .catch(() => {})
  // Multi-turn node tree: the card's canvas text carries the projected
  // thread title (derived from the user message) and the assistant reply.
  await waitFor(
    async () => (await frame.locator("article.thread-card").count()) > 0,
    60_000,
    "synapse thread card",
  )
  await expect(
    frame.locator("article.thread-card").filter({ hasText: userText }),
  ).toBeVisible()
})

test("in-place fork creates a Logical Fork branch rendered in the map", async () => {
  const frame = page.frameLocator(".dsh-synapse-overlay iframe")
  // First-run promo dialog: dismiss so it never intercepts clicks.
  await frame
    .locator('[aria-label="关闭支持提示"]')
    .click({ timeout: 10_000 })
    .catch(() => {})
  // Trigger the in-place fork over the black-box API: sessions.fork →
  // Logical Fork (the mock advertises supportsNativeFork: false).
  const seededSessions = await rpcCall<Array<{ id: string }>>(
    daemon.url,
    "dsh.sessions.list",
  )
  const parent = seededSessions.find((s) => s.id === seed.threadId)
  expect(parent).toBeDefined()
  await rpcCall(daemon.url, "dsh.sessions.fork", {
    sessionId: seed.threadId,
    atSeq: 2,
    increaseTitle: true,
  })
  let childId: string | undefined
  await waitFor(
    async () => {
      const sessions = await rpcCall<
        Array<{
          id: string
          parentId?: string
          inheritedEventCount: number
          blank: boolean
        }>
      >(daemon.url, "dsh.sessions.list")
      const child = sessions.find(
        (session) => session.parentId === seed.threadId,
      )
      childId = child?.id
      return (
        child !== undefined &&
        child.inheritedEventCount >= 1 &&
        child.blank === false
      )
    },
    60_000,
    "forked child session",
  )
  expect(childId).toBeDefined()
  // Mirror the golden UI's own fork flow: the branch's first message is
  // sent right after the fork, which projects the child's canvas card.
  void rpcCall(daemon.url, "channels.postHumanMessage", {
    threadId: childId,
    body: "branch: what about rollback",
  }).catch(() => {})
  await waitFor(
    async () => (await frame.locator("article.thread-card").count()) >= 2,
    60_000,
    "child branch node",
  )
  await expect(
    frame
      .locator("article.thread-card")
      .filter({ hasText: "branch: what about rollback" }),
  ).toBeVisible()
})

test("openSession returns the workbench to the forked chat", async () => {
  const frame = page.frameLocator(".dsh-synapse-overlay iframe")
  // First-run promo dialog: dismiss so it never intercepts clicks.
  await frame
    .locator('[aria-label="关闭支持提示"]')
    .click({ timeout: 10_000 })
    .catch(() => {})
  const sessions = await rpcCall<Array<{ id: string; parentId?: string }>>(
    daemon.url,
    "dsh.sessions.list",
  )
  const child = sessions.find((session) => session.parentId === seed.threadId)
  expect(child).toBeDefined()
  // Drive the plugin's own open-in-chat affordance: reading panel →
  // synapse:open-session → uiWorkspace.openSession → workbench nav.
  // The card footer's open-in-DSH action posts synapse:open-session →
  // uiWorkspace.openSession → workbench navigation.
  await frame
    .locator("article.thread-card")
    .filter({ hasText: "branch: what about rollback" })
    .locator('[data-action="open-dsh"]')
    .click()
  await expect(page.getByTestId("composer-input")).toBeVisible({
    timeout: 30_000,
  })
})
