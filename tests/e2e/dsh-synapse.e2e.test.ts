import { mkdirSync } from "node:fs"
import path from "node:path"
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
import { ensureSynapse } from "./fixtures/synapse.js"

/**
 * Golden acceptance bar (T15): the REAL `liangmianya/dsh-synapse` runs
 * end-to-end — acquired at a pinned ref through the plugin manager,
 * loaded across a daemon restart, served into the workbench through the
 * generic client-plugin pipeline, rendering the Synapse map from the
 * projected session logs, forking in place through the UI draft flow
 * (Logical Fork, `supportsNativeFork: false`), and returning to chat
 * via `openSession`.
 */

let daemon: DaemonProcess
let root: string
let seed: { channelId: string; threadId: string }
let page: Page
const errors: string[] = []
const liveReplies: string[] = []
const forkedIds: unknown[] = []
const mapFrame = 'iframe[title="会话地图"]'

test.describe.configure({ mode: "serial" })

test.beforeAll(async ({ browser }) => {
  root = tmpRoot("synapse")
  const home = path.join(root, "home")
  const cloneDir = await ensureSynapse()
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
  const presets = {
    "claude-code": {
      scenario: "default",
      args: [
        "--reply-delay",
        "750",
        "--reply-note",
        " **Roll",
        "--reply-note",
        "out** [guide](https://exam",
        "--reply-note",
        "ple.org/plan)",
      ],
    },
  }
  daemon = await startDaemon({ homeDir: home, port, presets })
  // Restart-load contract: host plugin changes take effect on restart.
  await daemon.stop()
  daemon = await startDaemon({ homeDir: home, port, presets })
  page = await browser.newPage()
  await page.exposeFunction(
    "observeBridge",
    (data: {
      type: string
      sessionId: string
      text: string
      running: boolean
      session?: { id: unknown }
      message: string
    }) => {
      if (data.type === "synapse:bridge-error") errors.push(data.message)
      if (data.type === "synapse:forked-session")
        forkedIds.push(data.session?.id)
      if (
        data.type === "synapse:live-reply" &&
        data.running &&
        data.text.includes("hello from mock")
      )
        liveReplies.push(data.sessionId)
    },
  )
  await page.addInitScript(() => {
    if (window === window.top) return
    window.addEventListener("message", ({ data, source }) => {
      if (source === window.parent && data?.source === "dsh-synapse")
        void (
          window as Window &
            typeof globalThis & { observeBridge(data: unknown): Promise<void> }
        ).observeBridge(data)
    })
  })
  page.on("pageerror", (error) => errors.push(error.message))
  page.on("console", (message) => {
    if (message.type() === "error") errors.push(message.text())
  })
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
  expect(entries.map((entry) => entry.id)).not.toContain("@core/dsh-compat")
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
  await expect(page.getByRole("group", { name: "视图切换" })).toBeVisible({
    timeout: 30_000,
  })

  await page.locator('[data-view="map"]').click()
  const frame = page.frameLocator(mapFrame)
  // First-run promo dialog: dismiss so it never intercepts clicks.
  await frame
    .locator('[aria-label="关闭支持提示"]')
    .click({ timeout: 10_000 })
    .catch(() => {})
  const hostSidebar = page.getByTestId("sidebar")
  const toggle = frame.locator('[data-action="toggle-host-sidebar"]')
  const shell = frame.locator(".synapse-shell")
  await expect(hostSidebar).toHaveAttribute("data-collapsed", "false")
  await toggle.click()
  await expect(shell).toHaveClass(/sidebar-collapsed/)
  await expect(hostSidebar).toHaveAttribute("data-collapsed", "true")
  await toggle.click()
  await expect(shell).not.toHaveClass(/sidebar-collapsed/)
  await expect(hostSidebar).toHaveAttribute("data-collapsed", "false")
  // Multi-turn node tree: the card's canvas text carries the projected
  // thread title (derived from the user message) and the assistant reply.
  await waitFor(
    async () => (await frame.locator("article.thread-card").count()) > 0,
    60_000,
    "synapse thread card",
  )
  const card = frame
    .locator("article.thread-card")
    .filter({ hasText: userText })
  await expect(card).toBeVisible()
  await card.locator('[data-action="show-thread"]').click()
  const assistant = frame.locator("article.message-assistant")
  await expect(assistant).toHaveCount(1)
  const body = assistant.locator(".message-body")
  await expect(body).toBeVisible()
  await expect(body.locator("strong")).toHaveText("Rollout")
  // Synapse v0.5.13 leaves Markdown links as literal text.
  await expect(body).toHaveText(
    "hello from mock Rollout [guide](https://example.org/plan)",
  )
  await frame.locator('.canvas-tabs [data-action="show-canvas"]').click()
})

test("Synapse composer submits a prompt and renders the ACP reply in both chats", async () => {
  const frame = page.frameLocator(mapFrame)
  await frame
    .locator("article.thread-card")
    .filter({ hasText: "plan the migration rollout" })
    .first()
    .locator('[data-action="show-thread"]')
    .click()
  const prompt = "verify the rollout timeline"
  await frame.getByLabel("继续当前会话").fill(prompt)
  await frame.getByRole("button", { name: "发送", exact: true }).click()
  await expect(
    frame.getByText("Cannot read properties of undefined (reading 'session')"),
  ).toHaveCount(0)
  await expect(frame.locator(".message-user .message-body").last()).toHaveText(
    prompt,
  )
  const replies = frame.locator(
    "article.message-assistant:not(.message-pending) .message-body",
  )
  await expect(replies).toHaveCount(2)
  await expect(replies.last()).toHaveText(
    "hello from mock Rollout [guide](https://example.org/plan)",
  )
  expect(liveReplies).toContain(seed.threadId)
  const turns = await rpcCall<Array<{ id: string; status: string }>>(
    daemon.url,
    "turn.listByThread",
    { threadId: seed.threadId },
  )
  expect(turns.map((t) => t.status)).toEqual(["completed", "completed"])
  await frame.locator('.detail-head [data-action="open-dsh"]').click()
  await expect(
    page.getByTestId(/^human-msg-/).filter({ hasText: prompt }),
  ).toBeVisible()
  const reply = page.getByTestId(`turn-${turns[1]?.id}`)
  await expect(reply).toContainText("hello from mock Rollout guide")
  await expect(reply.getByRole("link", { name: "guide" })).toHaveAttribute(
    "href",
    "https://example.org/plan",
  )
  expect(errors).toEqual([])
})

test("in-place fork creates a Logical Fork branch rendered in the map", async () => {
  const frame = page.frameLocator(mapFrame)
  await page.locator('[data-view="map"]').click()
  await frame
    .locator("article.thread-card")
    .filter({ hasText: "plan the migration rollout" })
    .first()
    .locator('[data-action="show-thread"]')
    .click()
  await frame
    .locator("article.message-assistant .message-branch")
    .first()
    .click()
  // Synapse renders the new branch draft on the canvas.
  await frame.locator('.canvas-tabs [data-action="show-canvas"]').click()
  const draft = frame.locator("[data-draft]")
  await draft.locator("textarea").fill("branch: what about rollback")
  await draft.getByRole("button", { name: "发送" }).click()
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
  expect(forkedIds).toEqual([childId])
  await expect
    .poll(async () => {
      const turns = await rpcCall<Array<{ status: string }>>(
        daemon.url,
        "turn.listByThread",
        { threadId: childId },
      )
      return turns.at(-1)?.status
    })
    .toBe("completed")

  await expect(
    frame
      .locator("article.thread-card")
      .filter({ hasText: "branch: what about rollback" }),
  ).toBeVisible()
})

test("openSession returns the workbench to the forked chat", async () => {
  const frame = page.frameLocator(mapFrame)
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
  await expect(
    page
      .getByTestId(/^human-msg-/)
      .filter({ hasText: "branch: what about rollback" }),
  ).toBeVisible()
})

test("macOS chrome clears the map and the visible host toggle controls both sidebars", async () => {
  await page.addInitScript(() => {
    Object.assign(window, {
      __HEPH_DESKTOP__: { platform: "darwin", isDesktop: true },
    })
  })
  await page.goto(`${daemon.url}/?token=${TEST_TOKEN}`)
  await page.getByTestId(`nav-channel-${seed.channelId}`).click()
  const controls = [
    "fork-thread-button",
    "stop-button",
    "inspector-terminal-button",
    "inspector-toggle-button",
  ]
  for (const id of controls) await expect(page.getByTestId(id)).toBeVisible()
  await page.locator('[data-view="map"]').click()
  for (const id of controls) await expect(page.getByTestId(id)).toBeHidden()
  const overlay = page.locator(`section:has(> ${mapFrame})`)
  await expect(overlay).toBeVisible()
  await expect(overlay).toHaveCSS("top", "54px")
  await expect(page.getByRole("group", { name: "视图切换" })).toHaveCSS(
    "top",
    "66px",
  )
  const frame = page.frameLocator(mapFrame)
  const shell = frame.locator(".synapse-shell")
  await expect(shell).toBeVisible()
  const toggle = page.getByTestId("sidebar-toggle")
  for (const collapsed of [true, false]) {
    await toggle.click()
    await expect(page.getByTestId("sidebar")).toHaveAttribute(
      "data-collapsed",
      String(collapsed),
    )
    if (collapsed) await expect(shell).toHaveClass(/sidebar-collapsed/)
    else await expect(shell).not.toHaveClass(/sidebar-collapsed/)
    await expect(
      frame.locator('[data-action="toggle-host-sidebar"]'),
    ).toHaveCount(0)
  }
  const settings = page.getByTestId("sidebar-settings-button")
  await expect(settings).toBeVisible()
  await settings.click()
  await expect(settings).toHaveAttribute("data-active", "true")
  expect(errors).toEqual([])
})
