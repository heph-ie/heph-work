import { writeFileSync } from "node:fs"
import path from "node:path"
import { expect, type Page, test } from "@playwright/test"
import {
  type DaemonProcess,
  freePort,
  initGitRepo,
  rmTmp,
  rpcCall,
  type SeedOutput,
  seedWorkbench,
  startDaemon,
  tmpRoot,
  waitFor,
} from "./fixtures/daemon-harness.js"

/**
 * Multi-agent workbench golden flows:
 * - 1v1 DM (reply, tool card, permission gate in Needs you)
 * - Single-Lead Channel routing (bare and @mentioned messages hit Lead only)
 * - Lead delegation (`delegate_task`) spawning concurrent isolated writer
 *   worktrees, inline `DelegationRoster`, `running-subagents-pill`, clean
 *   Sidebar (subagents hidden), bubbled child permission gate, interactive
 *   `SubagentDrawer` (direct message, Diff drawer, Shell PTY)
 * - Mid-thread Lead switching (`lead-switcher`) + Fork `merge-back`
 * - Atomic parent Stop cascading to cancel active delegated children
 * - Browser reload survival of delegated tasks, turns, and PTY
 */

let daemon: DaemonProcess
let root: string
let repoPath: string
let seed: SeedOutput
let page: Page
const errors: string[] = []

const PRESETS = {
  "claude-code": { scenario: "default" },
  codex: { scenario: "permission" },
  opencode: {
    scenario: "slow",
    args: ["--delay", "3500", "--reply-note", "\nslow child done"],
  },
  pi: { scenario: "background" },
  antigravity: {
    scenario: "slow",
    args: ["--delay", "15000"],
  },
}

test.describe.configure({ mode: "serial" })

test.beforeAll(async ({ browser }) => {
  root = tmpRoot("workbench")
  repoPath = path.join(root, "repo")
  await initGitRepo(repoPath)
  daemon = await startDaemon({
    homeDir: path.join(root, "home"),
    port: await freePort(),
    presets: PRESETS,
  })
  seed = await seedWorkbench({
    daemonUrl: daemon.url,
    repoPath,
    agents: [
      { name: "claude", providerId: "claude-code" },
      { name: "codex", providerId: "codex" },
      { name: "runner", providerId: "opencode" },
      { name: "reviewer", providerId: "pi", permissionPolicy: "readonly" },
      { name: "coordinator", providerId: "antigravity" },
    ],
  })
  page = await browser.newPage()
  page.on("pageerror", (e) => errors.push(e.message))
  page.on("console", (m) => {
    if (m.type() === "error")
      errors.push(`${m.text()} ${m.location().url.split("?")[0]}`)
  })
  await page.goto(`${daemon.url}/?token=e2e-daemon-token`)
  await expect(page.getByTestId("sidebar-settings-button")).toBeVisible()
})

test.afterAll(async () => {
  await page?.close()
  await daemon?.stop()
  rmTmp(root)
  expect(errors).toEqual([])
})

async function openDm(name: string): Promise<void> {
  await page.getByTestId(`nav-channel-${seed.dmChannelIds[name]}`).click()
}

async function sendComposer(body: string): Promise<void> {
  await page.getByTestId("composer-input").fill(body)
  await page.getByTestId("composer-send").click()
}

async function threadTurns(
  threadId: string,
): Promise<Array<{ id: string; agentProfileId: string; status: string }>> {
  return await rpcCall(daemon.url, "turn.listByThread", { threadId })
}

interface DelegatedTaskRow {
  id: string
  parentThreadId: string
  parentTurnId?: string
  title: string
  childThreadId: string
  targetAgentProfileId: string
  status: string
  completionWake: string
  isolation: string
  worktreeId?: string
}

async function listDelegations(): Promise<DelegatedTaskRow[]> {
  return await rpcCall(daemon.url, "delegation.list", {
    parentThreadId: seed.channel.threadId,
  })
}

// Each fixture turn delegates at most two tasks, even when the thread has five.
async function expectTurnRosters(tasks: DelegatedTaskRow[]) {
  const turns = new Set(tasks.map((task) => task.parentTurnId))
  await expect(page.getByTestId("delegated-task-stack")).toHaveCount(turns.size)
  await expect(page.getByTestId("delegation-roster-summary")).toHaveCount(0)
  for (const turn of turns) {
    if (!turn) throw new Error("Expected a parent turn for each delegation")
    const stack = page.locator(
      `[data-testid="delegated-task-stack"][data-parent-turn-id="${turn}"]`,
    )
    const group = tasks.filter((task) => task.parentTurnId === turn)
    await expect(stack.getByTestId(/^delegated-task-row-/)).toHaveCount(
      group.length,
    )
    for (const task of group)
      await expect(
        stack.getByTestId(`delegated-task-row-${task.id}`),
      ).toBeVisible()
  }
}

async function openRootChannelThread(): Promise<void> {
  await page.getByTestId(`nav-channel-${seed.channel.id}`).click()
}

async function checkPendingGateBadge(): Promise<void> {
  const badge = page.getByTestId("global-needs-you-badge")
  await expect(page.getByTestId("nav-needs-you")).toContainText("1")
  await expect(badge).toHaveCount(0)
  await page.getByTestId("sidebar-toggle").click()
  await expect(badge).toBeVisible()
  await expect(badge).toHaveAccessibleName("Needs you (1)")
  // Before the first fork even active delegations must leave the tab bar empty.
  await expect(page.locator('[data-testid^="thread-tab-"]')).toHaveCount(0)
  await page.getByTestId("sidebar-toggle").click()
  await expect(badge).toHaveCount(0)
}

async function waitForThreadQuiet(threadId: string): Promise<void> {
  await waitFor(
    async () =>
      (await threadTurns(threadId)).every(
        (turn) =>
          turn.status !== "queued" &&
          turn.status !== "running" &&
          turn.status !== "waiting_gate",
      ),
    30_000,
    `thread ${threadId} quiet`,
  )
}

async function waitForLead(name: string): Promise<void> {
  const targetId = seed.agentIds[name]
  await waitFor(
    async () => {
      const threads = await rpcCall<
        Array<{ id: string; activeAgentProfileId?: string }>
      >(daemon.url, "thread.list", { channelId: seed.channel.id })
      const root = threads.find((th) => th.id === seed.channel.threadId)
      return root?.activeAgentProfileId === targetId
    },
    15_000,
    `lead switched to ${name}`,
  )
}

async function switchLeadViaRpc(name: string): Promise<void> {
  await rpcCall(daemon.url, "thread.switchAgent", {
    threadId: seed.channel.threadId,
    agentProfileId: seed.agentIds[name],
  })
  await waitForLead(name)
}

async function pickLeadAgent(agentId: string): Promise<void> {
  await page.getByTestId("lead-switcher").click()
  await page
    .locator(`[role="listbox"] [role="option"][data-value="${agentId}"]`)
    .click()
}

async function startCoordinatorTurn(body: string): Promise<void> {
  const beforeIds = new Set(
    (await threadTurns(seed.channel.threadId)).map((t) => t.id),
  )
  // Do not await postHumanMessage: it resolves only after the slow turn finishes.
  void rpcCall(daemon.url, "channels.postHumanMessage", {
    threadId: seed.channel.threadId,
    body,
  }).catch(() => {})
  await waitFor(
    async () => {
      const turns = await threadTurns(seed.channel.threadId)
      return turns.some(
        (t) =>
          !beforeIds.has(t.id) &&
          t.agentProfileId === seed.agentIds.coordinator &&
          t.status === "running",
      )
    },
    30_000,
    "coordinator lead turn running",
  )
}

test("DM: mock reply renders and the work log reveals its tool", async () => {
  await openDm("claude")
  await sendComposer("say hello")
  await expect(page.getByTestId("composer-input")).toHaveText("")
  await expect(page.getByText("hello from mock")).toBeVisible()
  const prompt = page
    .getByTestId(/^human-msg-/)
    .filter({ hasText: "say hello" })
  const exchangeGap = () =>
    prompt.evaluate((row) => {
      const reply = row.closest("[data-entry-key]")?.nextElementSibling
      const bubble = row.querySelector(".bg-bubble")
      if (!reply || !bubble) throw new Error("Missing DM exchange")
      return (
        reply.getBoundingClientRect().top -
        bubble.getBoundingClientRect().bottom
      )
    })
  expect(await exchangeGap()).toBeCloseTo(22, 0)
  await prompt.hover()
  await prompt.getByRole("button", { name: "Fill composer" }).click()
  await expect(page.getByTestId("composer-input")).toHaveText("say hello")
  await expect(prompt).toHaveCount(1)
  expect(await exchangeGap()).toBeCloseTo(22, 0)
  await page.getByTestId("composer-input").fill("")

  await openDm("reviewer")
  await sendComposer("watch the background")
  const summary = page.getByRole("button", { name: /Ran 1 tool\b/ })
  await expect(summary).toHaveAttribute("aria-expanded", "false")
  await summary.click()
  await expect(page.getByTestId(/^tool-trace-item-/)).toHaveText(
    "Background watcher",
  )
})

test("DM: permission request lands in Needs you and approving unblocks", async () => {
  await openDm("codex")
  await sendComposer("do the guarded edit")
  await expect(
    page.locator('[data-testid^="approval-card-"]').first(),
  ).toBeVisible({ timeout: 30_000 })
  await checkPendingGateBadge()
  await page.getByTestId("approval-approve").click()
  await expect(page.getByText("permission:allow")).toBeVisible({
    timeout: 30_000,
  })
})

test("Channel: bare messages route to Lead and multi-@writer mentions isolate worktrees", async () => {
  await page.getByTestId(`nav-channel-${seed.channel.id}`).click()
  await sendComposer("check the build please")
  await waitFor(
    async () => (await threadTurns(seed.channel.threadId)).length === 1,
    30_000,
    "lead turn dispatch",
  )
  await waitForThreadQuiet(seed.channel.threadId)

  const worktreesBefore = await rpcCall<Array<{ id: string }>>(
    daemon.url,
    "worktree.listByWorkspace",
    { workspaceId: seed.workspaceId },
  )
  await sendComposer("@codex @runner propose fixes")
  await waitFor(
    async () => (await threadTurns(seed.channel.threadId)).length === 2,
    30_000,
    "second lead turn dispatch",
  )
  await waitForThreadQuiet(seed.channel.threadId)

  const turns = await threadTurns(seed.channel.threadId)
  expect(turns.every((t) => t.agentProfileId === seed.agentIds.claude)).toBe(
    true,
  )
  // Red Line #3 (CH-04): mentioning >=2 concurrent writers deterministically
  // isolates each writer in its own sub-thread and Git worktree.
  await waitFor(
    async () =>
      (
        await rpcCall<Array<{ id: string }>>(
          daemon.url,
          "worktree.listByWorkspace",
          { workspaceId: seed.workspaceId },
        )
      ).length ===
      worktreesBefore.length + 2,
    30_000,
    "concurrent multi-writer worktree isolation",
  )
  // Stop fan-out children so subsequent delegation tests start with no stray gates.
  await rpcCall(daemon.url, "channels.stopThread", {
    threadId: seed.channel.threadId,
  })
  await waitFor(
    async () =>
      (await listDelegations()).every(
        (task) =>
          task.status === "completed" ||
          task.status === "failed" ||
          task.status === "cancelled",
      ),
    30_000,
    "multi-writer fan-out tasks settled after stop",
  )
})

test("Channel: delegated writers isolate worktrees, stay hidden in sidebar, bubble gates, and open in SubagentDrawer", async () => {
  await openRootChannelThread()
  await waitForThreadQuiet(seed.channel.threadId)

  const beforeWorktrees = await rpcCall<Array<{ id: string }>>(
    daemon.url,
    "worktree.listByWorkspace",
    { workspaceId: seed.workspaceId },
  )

  await switchLeadViaRpc("coordinator")
  await startCoordinatorTurn("coordinate concurrent writers")

  const codexTask = await rpcCall<{
    taskId: string
    childThreadId: string
    worktreePath?: string
  }>(daemon.url, "collab.invoke", {
    tool: "delegate_task",
    threadId: seed.channel.threadId,
    agentProfileId: seed.agentIds.coordinator,
    params: {
      targetAgent: "codex",
      title: "Guarded Codex Patch",
      task: "Apply the guarded patch",
      isolation: "worktree",
      mode: "async",
    },
  })
  const runnerTask = await rpcCall<{
    taskId: string
    childThreadId: string
    worktreePath?: string
  }>(daemon.url, "collab.invoke", {
    tool: "delegate_task",
    threadId: seed.channel.threadId,
    agentProfileId: seed.agentIds.coordinator,
    params: {
      targetAgent: "runner",
      title: "Slow Runner Audit",
      task: "Run the slow audit",
      isolation: "worktree",
      mode: "async",
    },
  })

  await waitFor(
    async () => {
      const worktrees = await rpcCall<Array<{ id: string }>>(
        daemon.url,
        "worktree.listByWorkspace",
        { workspaceId: seed.workspaceId },
      )
      return worktrees.length === beforeWorktrees.length + 2
    },
    30_000,
    "two delegated worktrees",
  )

  await openRootChannelThread()

  // Inline delegated task rows + running subagents pill + sidebar badge.
  await expect(
    page.getByTestId(`delegated-task-row-${codexTask.taskId}`),
  ).toBeVisible({ timeout: 30_000 })
  await expect(
    page.getByTestId(`delegated-task-row-${runnerTask.taskId}`),
  ).toBeVisible({ timeout: 30_000 })
  await expect(page.getByTestId("running-subagents-pill")).toBeVisible()
  await expect(
    page.getByTestId(`sidebar-subagents-${seed.channel.threadId}`),
  ).toBeVisible()

  // Delegated children stay out of the sidebar.
  for (const { childThreadId } of [codexTask, runnerTask]) {
    await expect(page.getByTestId(`nav-thread-${childThreadId}`)).toHaveCount(0)
  }

  // Child permission gate bubbles into the parent stream with subagent pill.
  const bubbledGate = page
    .locator('[data-testid^="bubbled-gate-"]')
    .filter({ has: page.locator('[data-testid^="bubbled-gate-pill-"]') })
    .first()
  await expect(bubbledGate).toBeVisible({ timeout: 30_000 })
  await checkPendingGateBadge()
  await bubbledGate.getByTestId("approval-approve").click()

  await waitFor(
    async () => {
      const tasks = await listDelegations()
      return (
        tasks.find((t) => t.id === codexTask.taskId)?.status === "completed"
      )
    },
    30_000,
    "codex child completed after parent approval",
  )

  // Open the interactive SubagentDrawer, inspect child reply, steer directly.
  await expectTurnRosters(await listDelegations())
  await page.getByTestId(`delegated-task-open-${codexTask.taskId}`).click()
  const drawer = page.getByTestId("subagent-drawer")
  await expect(drawer).toBeVisible()
  const inspector = page.getByTestId("resizable-inspector")
  const inspectorTabs = inspector.getByRole("tab")
  const expectedTabs = ["overview", "diff", "files", "subagent"]
  await expect(inspectorTabs).toHaveCount(expectedTabs.length)
  for (const [index, tab] of expectedTabs.entries()) {
    const item = inspectorTabs.nth(index)
    await expect(item).toHaveAttribute("data-testid", `inspector-rail-${tab}`)
    await expect(item).toBeVisible()
  }
  await expect(drawer.getByText("permission:allow")).toBeVisible({
    timeout: 30_000,
  })

  // Switching siblings replaces the inspector content and retains each draft.
  await drawer.getByTestId("composer-input").fill("Check the guarded patch")
  const tabs = drawer.getByTestId("subagent-tab-item")
  const labels = tabs.locator("span.truncate")
  await drawer.getByTestId("subagent-tab-list").click()
  await drawer
    .getByTestId("subagent-list-row")
    .filter({ hasText: "Slow Runner Audit" })
    .click()
  await expect(drawer).toHaveCount(1)
  const expectedLabels = [
    "Delegated · codex — Guarded Codex Patch",
    "Delegated · runner — Slow Runner Audit",
  ]
  await expect(labels).toHaveText(expectedLabels)
  await expect(drawer.getByTestId("composer-input")).toHaveText("")
  await tabs.first().click()
  await expect(drawer.getByTestId("composer-input")).toHaveText(
    "Check the guarded patch",
  )

  // Write a file into the codex child worktree and verify Diff tab inside inspector.
  const worktrees = await rpcCall<Array<{ id: string; path: string }>>(
    daemon.url,
    "worktree.listByWorkspace",
    { workspaceId: seed.workspaceId },
  )
  const codexTaskRow = (await listDelegations()).find(
    (t) => t.id === codexTask.taskId,
  )
  const childWt = worktrees.find((wt) => wt.id === codexTaskRow?.worktreeId)
  expect(childWt?.path).toBeTruthy()
  writeFileSync(path.join(childWt?.path ?? "", "hello.txt"), "hi\n", "utf8")

  const dockWidth = await inspector.evaluate(
    (el) => (el as HTMLElement).offsetWidth,
  )
  await drawer.getByTestId("subagent-diff").click()
  await expect(page.getByText("hello.txt").first()).toBeVisible({
    timeout: 15_000,
  })
  for (const tab of ["diff", "files", "subagent"]) {
    const rail = page.getByTestId(`inspector-rail-${tab}`)
    if (tab !== "diff") await rail.click()
    await expect(rail).toHaveAttribute("aria-selected", "true")
    await expect(inspector).toHaveCSS("position", "relative")
    await expect(inspector).toHaveJSProperty("offsetWidth", dockWidth)
  }
  await expect(labels).toHaveText(expectedLabels)
  await expect(tabs.first()).toHaveAttribute("aria-pressed", "true")

  // Direct message from the embedded composer inside SubagentDrawer reaches child thread.
  const codexTurnsBefore = (await threadTurns(codexTask.childThreadId)).length
  await drawer.getByTestId("composer-input").fill("follow up directly")
  await drawer.getByTestId("composer-send").click()
  await waitFor(
    async () =>
      (await threadTurns(codexTask.childThreadId)).length > codexTurnsBefore,
    30_000,
    "direct child follow-up turn",
  )
  // The original assignment is finished. A new child turn has its own gate.
  const followUp = page.getByTestId(`delegated-task-row-${codexTask.taskId}`)
  await expect(followUp).toContainText("Perform edit")
  await expect(page.getByTestId("nav-needs-you")).toContainText("1")
  await drawer.getByTestId("approval-approve").click()
  await waitForThreadQuiet(codexTask.childThreadId)
  await expect(followUp).not.toContainText("Perform edit")
  await expect(
    drawer.getByRole("article").getByText("permission:allow", { exact: true }),
  ).toHaveCount(2)
  await page.getByTestId("inspector-close").click()
  await expect(drawer).toHaveCount(0)

  await expect(page.getByTestId("channel-view-toggle")).toHaveCount(0)
  for (const task of [codexTask, runnerTask]) {
    await expect(
      page.getByTestId(`delegated-task-row-${task.taskId}`),
    ).toBeVisible()
  }

  // Settle runner child cleanly before stopping the coordinator turn and restoring Lead.
  await waitFor(
    async () => {
      const tasks = await listDelegations()
      return (
        tasks.find((t) => t.id === runnerTask.taskId)?.status === "completed"
      )
    },
    30_000,
    "runner child completed",
  )
  await expectTurnRosters(await listDelegations())
  await rpcCall(daemon.url, "channels.stopThread", {
    threadId: seed.channel.threadId,
  })
  await waitForThreadQuiet(seed.channel.threadId)
  await switchLeadViaRpc("claude")
})

test("Channel: Lead switcher and Fork merge-back work end-to-end", async () => {
  await openRootChannelThread()
  await waitForThreadQuiet(seed.channel.threadId)

  // Switch active Lead from claude to reviewer (readonly fast background scenario).
  await pickLeadAgent(seed.agentIds.reviewer)
  await waitForLead("reviewer")
  await expect(page.getByTestId("lead-switcher")).toHaveAttribute(
    "data-value",
    seed.agentIds.reviewer,
  )
  const turnsBefore = (await threadTurns(seed.channel.threadId)).length
  await sendComposer("respond as new lead")
  await waitFor(
    async () =>
      (await threadTurns(seed.channel.threadId)).length === turnsBefore + 1,
    30_000,
    "new lead turn",
  )
  const updatedTurns = await threadTurns(seed.channel.threadId)
  expect(updatedTurns.at(-1)?.agentProfileId).toBe(seed.agentIds.reviewer)
  await waitForThreadQuiet(seed.channel.threadId)

  // Switch back to claude so downstream tests use the default Lead.
  await pickLeadAgent(seed.agentIds.claude)
  await waitForLead("claude")
  await expect(page.getByTestId("lead-switcher")).toHaveAttribute(
    "data-value",
    seed.agentIds.claude,
  )

  // Fork and merge back to parent thread.
  await page.getByTestId("fork-thread-button").click()
  await expect(page.getByTestId("merge-back-button")).toBeVisible({
    timeout: 15_000,
  })
  await sendComposer("fork branch insight")
  await waitFor(
    async () => {
      const threads = await rpcCall<
        Array<{ id: string; relationshipToParent?: string }>
      >(daemon.url, "thread.list", { channelId: seed.channel.id })
      const forkThread = threads.find(
        (th) => th.relationshipToParent === "fork",
      )
      if (!forkThread) return false
      return (await threadTurns(forkThread.id)).some(
        (t) => t.status === "completed",
      )
    },
    30_000,
    "fork turn completed",
  )
  await page.getByTestId("merge-back-button").click()
  await expect(page.getByTestId("merge-back-button")).toHaveAccessibleName(
    "Merged back",
    { timeout: 15_000 },
  )
  await waitFor(
    async () => {
      const messages = await rpcCall<
        Array<{
          body: string
          notice?: { kind?: string; hasDelta?: boolean }
        }>
      >(daemon.url, "message.listByThread", { threadId: seed.channel.threadId })
      return messages.some(
        (m) =>
          (m.notice?.kind === "fork_merged" && m.notice.hasDelta) ||
          m.body.includes("Merge-back context"),
      )
    },
    15_000,
    "merge-back summary appended to parent",
  )

  const rootTab = page.getByTestId(`thread-tab-${seed.channel.threadId}`)
  await expect(rootTab).toHaveCount(0)
  await page.getByTestId("sidebar-toggle").click()
  await expect(rootTab).toBeVisible()
  await expect(page.locator('[data-testid^="thread-tab-"]')).toHaveCount(2)
  for (const { childThreadId } of await listDelegations()) {
    await expect(page.getByTestId(`thread-tab-${childThreadId}`)).toHaveCount(0)
  }
  await rootTab.click()
  await expect(page.getByTestId("merge-back-button")).toHaveCount(0)
  await page.getByTestId("sidebar-toggle").click()
  await expect(rootTab).toHaveCount(0)
})

test("Channel: parent Stop cascades to cancel active delegated child without waking parent", async () => {
  await openRootChannelThread()
  await waitForThreadQuiet(seed.channel.threadId)

  await switchLeadViaRpc("coordinator")
  await startCoordinatorTurn("coordinate cancellable child")
  const parentTurnsBefore = (await threadTurns(seed.channel.threadId)).length

  const slowTask = await rpcCall<{ taskId: string; childThreadId: string }>(
    daemon.url,
    "collab.invoke",
    {
      tool: "delegate_task",
      threadId: seed.channel.threadId,
      agentProfileId: seed.agentIds.coordinator,
      params: {
        targetAgent: "runner",
        title: "Cancellable Slow Child",
        task: "Do slow cancellable work",
        isolation: "worktree",
        mode: "async",
      },
    },
  )

  await waitFor(
    async () =>
      (await threadTurns(slowTask.childThreadId)).some(
        (t) => t.status === "running",
      ),
    30_000,
    "slow child running",
  )
  await expect(
    page.getByTestId(`delegated-task-row-${slowTask.taskId}`),
  ).toBeVisible()
  await page.getByTestId("stop-button").click()

  await waitFor(
    async () => {
      const tasks = await listDelegations()
      const row = tasks.find((t) => t.id === slowTask.taskId)
      return row?.status === "cancelled" && row?.completionWake === "none"
    },
    30_000,
    "delegated child cancelled with completionWake none",
  )
  await new Promise((resolve) => setTimeout(resolve, 4500))
  const settledRow = (await listDelegations()).find(
    (t) => t.id === slowTask.taskId,
  )
  expect(settledRow?.status).toBe("cancelled")
  expect(settledRow?.completionWake).toBe("none")
  expect((await threadTurns(seed.channel.threadId)).length).toBe(
    parentTurnsBefore,
  )

  await waitForThreadQuiet(seed.channel.threadId)
  await switchLeadViaRpc("claude")
})

test("Reload: delegated tasks, turns, and terminal drawer survive reload", async () => {
  const before = await listDelegations()
  await page.reload()
  await expect(page.getByTestId("sidebar-settings-button")).toBeVisible()
  await openRootChannelThread()

  await expectTurnRosters(before)

  // Opening rows from different turns switches tabs in the same inspector.
  const drawer = page.getByTestId("subagent-drawer")
  const tabs = drawer.getByTestId("subagent-tab-item")
  for (const title of ["Slow Runner Audit", "Cancellable Slow Child"]) {
    const task = before.find((row) => row.title === title)
    if (!task) throw new Error(`Expected task ${title}`)
    await page.getByTestId(`delegated-task-open-${task.id}`).click()
    await expect(tabs.filter({ hasText: title })).toHaveAttribute(
      "aria-pressed",
      "true",
    )
  }
  await expect(tabs).toHaveCount(2)
  await page.getByTestId("inspector-close").click()

  // Bottom terminal drawer attaches cleanly to daemon-owned PTY on the parent thread.
  await page.getByTestId("inspector-terminal-button").click()
  await expect(page.getByTestId("bottom-terminal-drawer")).toBeVisible()
  await expect(page.getByTestId("terminal-drawer")).toBeVisible()
  await expect(page.locator(".xterm-rows").first()).toBeVisible()
  await page.locator(".xterm-screen").first().click()
  await page.keyboard.type("echo marker-pty-reload")
  await page.keyboard.press("Enter")
  await expect
    .poll(async () => (await page.locator(".xterm-rows").textContent()) ?? "")
    .toContain("marker-pty-reload")
  await page.getByTestId("bottom-terminal-close").click()
  await expect(page.getByTestId("bottom-terminal-drawer")).toHaveAttribute(
    "data-open",
    "false",
  )

  await page.getByTestId("inspector-terminal-button").click()
  await expect(page.getByTestId("bottom-terminal-drawer")).toHaveAttribute(
    "data-open",
    "true",
  )
  await expect
    .poll(async () => (await page.locator(".xterm-rows").textContent()) ?? "")
    .toContain("marker-pty-reload")

  await page.locator('[data-testid^="terminal-tab-close-"]').first().click()
  await expect(page.getByTestId("bottom-terminal-drawer")).toHaveCount(0)
})

test("Detach promotes the selected child in the sidebar and removes it from the roster", async () => {
  const tasks = await listDelegations()
  const child = tasks.find((task) => task.status === "completed")
  if (!child) throw new Error("Expected a completed child")
  const sidebar = page.getByTestId(`nav-thread-${child.childThreadId}`)
  await expect(sidebar).toHaveCount(0)
  await page.getByTestId(`delegated-task-open-${child.id}`).click()
  const drawer = page.getByTestId("subagent-drawer")
  await drawer.getByTestId("composer-input").fill("Draft for the new thread")
  await drawer.getByTestId("subagent-detach").click()
  await expect(drawer).toHaveCount(0)
  await expect(sidebar).toBeVisible()
  await expect(page.getByTestId("composer-input")).toHaveText(
    "Draft for the new thread",
  )
  await expect
    .poll(async () => (await listDelegations()).map((t) => t.id))
    .toEqual(tasks.filter((t) => t.id !== child.id).map((t) => t.id))
  await openRootChannelThread()
  await expectTurnRosters(tasks.filter((task) => task.id !== child.id))
  await expect(page.getByTestId(`delegated-task-row-${child.id}`)).toHaveCount(
    0,
  )
})
