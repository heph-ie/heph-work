import type { Locator, Page } from "@playwright/test"
import { type Boot, controlled, expect, test } from "./fixtures/wave8.js"

async function expectEngineRun(row: Locator, name: string) {
  await expect(row).toContainText(`Delegated · ${name}`)
  const avatar = row.locator('[data-avatar-kind="engine"]')
  await expect(avatar.locator("svg")).toBeVisible()
  await expect(avatar.locator("svg title")).toHaveText(name)
  await expect(avatar.locator("img")).toHaveCount(0)
  await expect(avatar.getByTestId("agent-avatar-badge")).toHaveCount(0)
}

interface Assignment {
  taskId: string
  childThreadId: string
  targetAgentProfileId: string
  targetAgentName: string
  worktreePath: string
}

async function assignments(page: Page, boot: Boot, root: string) {
  const stream = controlled(root, "slow")
  const { daemon, seed } = await boot({
    // The parent, its clone and both gated writers need live ACP prompts.
    acpConcurrency: 4,
    presets: {
      "claude-code": stream.preset,
      codex: { scenario: "permission" },
      opencode: {
        scenario: "permission",
        args: ["--permission-intent", "execute"],
      },
    },
    agents: [
      { name: "claude", providerId: "claude-code" },
      { name: "runner", providerId: "opencode" },
    ],
  })
  const { id, threadId } = seed.channel
  const agentProfileId = seed.agentIds.claude
  const parent = page.getByTestId(`nav-channel-${id}`)
  await parent.click()
  await page.getByTestId("composer-input").fill("Coordinate the review")
  await page.getByTestId("composer-send").click()
  await expect(page.getByText("working", { exact: true })).toBeVisible()

  const delegate = (
    title: string,
    target: { targetAgent: string } | { targetEngine: string },
  ) =>
    daemon.rpc<Assignment>("collab.invoke", {
      threadId,
      agentProfileId,
      tool: "delegate_task",
      params: { ...target, title, task: title, isolation: "worktree" },
    })
  const clone = await delegate("Review docs", { targetAgent: "self" })
  const edit = await delegate("Edit docs", { targetEngine: "codex" })
  const dock = page.getByTestId("pending-approval-dock")
  // Establish gate order using the first real permission request.
  await expect(dock).toContainText("Perform edit")
  const run = await delegate("Run tests", { targetAgent: "runner" })
  await expect(dock).toContainText("2 remaining")
  const turns = (threadId: string) =>
    daemon.rpc("turn.listByThread", { threadId })
  await expect
    .poll(() => turns(clone.childThreadId))
    .toMatchObject([{ status: "running", agentProfileId }])
  return { daemon, stream, threadId, clone, edit, run, dock, turns, parent }
}

test("delegations and subagents switch worktrees, stop one assignment and detach a waiting sibling", async ({
  page,
  boot,
  root,
}) => {
  await page.setViewportSize({ width: 1600, height: 1080 })
  const { stream, threadId, clone, edit, run, turns, parent, dock } =
    await assignments(page, boot, root)
  expect(clone.childThreadId).not.toBe(threadId)
  expect(edit.targetAgentName).toBe("Codex")
  expect(
    new Set([clone, edit, run].map((task) => task.worktreePath)).size,
  ).toBe(3)
  stream.update({
    sessionUpdate: "tool_call",
    toolCallId: "review",
    title: "Agent: Provider review",
    status: "in_progress",
    rawInput: { description: "Provider review" },
  })
  const roster = page.getByTestId("delegated-task-stack")
  const summary = roster.getByTestId("delegation-roster-summary")
  await expect(summary).toHaveText("4 runs · 2 need approval · 2 running")
  await expect(summary).toHaveAttribute("aria-expanded", "false")
  await expect(roster.getByRole("listitem")).toHaveCount(3)
  await roster.getByRole("button", { name: "Show all 4" }).click()
  await expect(summary).toHaveAttribute("aria-expanded", "true")
  await expect(roster.getByTestId(/^delegated-task-row-/)).toHaveCount(3)
  const editor = roster.getByTestId(`delegated-task-row-${edit.taskId}`)
  await expect(editor).toHaveAttribute("data-run-kind", "delegation")
  await expectEngineRun(editor, "Codex")
  const role = roster.getByTestId(`delegated-task-row-${run.taskId}`)
  await expect(role).toContainText("Delegated · runner")
  await expect(role.getByAltText("runner")).toBeVisible()
  const self = roster.getByTestId(`delegated-task-row-${clone.taskId}`)
  await expect(self).toHaveAttribute("data-run-kind", "subagent")
  await expect(self.getByText("Subagent", { exact: true })).toBeVisible()
  const native = roster.getByTestId(/^provider-subagent-row-/)
  await expect(native).toContainText("Provider review")
  await expect(native).toHaveAttribute("data-run-kind", "subagent")
  await expect(native).toContainText("Subagent · Native")
  await expect(native.getByRole("button", { name: "Inspect" })).toBeVisible()
  await native.getByRole("button", { name: "Agent: Provider review" }).click()
  const drawer = page.getByTestId("subagent-drawer")
  await expect(drawer).toContainText("Subagent · Native")
  await expect(drawer).toContainText(/read-only/i)
  await expect(
    drawer.getByTestId(
      /^(composer-input|pending-approval-dock|subagent-(stop|detach|open-main))$/,
    ),
  ).toHaveCount(0)
  stream.update({
    sessionUpdate: "tool_call_update",
    toolCallId: "review",
    status: "completed",
    rawOutput: "No broken links",
  })
  await expect(drawer).toContainText("No broken links")
  const inspector = page.getByTestId("resizable-inspector")
  await expect(inspector).toHaveCSS("position", "relative")
  await expect(inspector.getByTestId("inspector-resize-handle")).toBeVisible()
  await expect(inspector.getByTestId("subagent-pin-split")).toHaveCount(0)
  const tabs = drawer.getByTestId("subagent-tab-item")
  const labels = tabs.locator("span.truncate")
  const list = drawer.getByTestId("subagent-tab-list")
  const rows = drawer.getByTestId("subagent-list-row")
  const nativeTab = "Subagent · Native — Agent: Provider review"
  const engineTab = "Delegated · Codex — Edit docs"
  const roleTab = "Delegated · runner — Run tests"
  await expect(labels).toHaveText([nativeTab])

  const next = drawer.getByTestId("subagent-next-waiting")
  const branch = drawer.getByTestId("composer-branch")
  await expect(next).toHaveAttribute("title", "Edit docs")
  await next.click()
  await expect(branch).toHaveAttribute("title", edit.worktreePath)
  await expect(drawer.getByTestId("subagent-status")).toContainText(
    "Delegated · Codex",
  )
  await expect(drawer.getByTestId("subagent-open-main")).toHaveCount(0)
  await expect(labels).toHaveText([nativeTab, engineTab])
  await expectEngineRun(tabs.last(), "Codex")
  await list.click()
  await expect(list).toHaveAttribute("aria-pressed", "true")
  await expect(rows).toHaveCount(4)
  await rows.filter({ hasText: "Run tests" }).click()
  await expect(labels).toHaveText([nativeTab, engineTab, roleTab])
  await expect(branch).toHaveAttribute("title", run.worktreePath)
  await tabs.first().click()
  await expect(drawer).toContainText("No broken links")
  await tabs.filter({ hasText: "Edit docs" }).click()
  await expect(branch).toHaveAttribute("title", edit.worktreePath)
  await drawer.getByRole("button", { name: /Close.*Edit docs/ }).click()
  await expect(branch).toHaveAttribute("title", run.worktreePath)
  await drawer.getByRole("button", { name: /Close.*Run tests/ }).click()
  await expect(drawer).toContainText("No broken links")
  await drawer.getByRole("button", { name: /Close.*Provider review/ }).click()
  await expect(tabs).toHaveCount(0)
  await expect(list).toHaveAttribute("aria-pressed", "true")
  await expect(rows).toHaveCount(4)

  await roster.getByTestId(`delegated-task-open-${run.taskId}`).click()
  await expect(labels).toHaveText([roleTab])
  await drawer.getByRole("button", { name: /Close.*Run tests/ }).click()
  await expect(tabs).toHaveCount(0)
  await inspector.getByTestId("inspector-rail-overview").click()
  const overview = inspector.getByTestId("thread-overview")
  await expect(overview.getByTestId("overview-turn-1")).toContainText(
    "Coordinate the review",
  )
  const runs = overview.getByTestId("overview-subagent")
  await expectEngineRun(runs.filter({ hasText: "Edit docs" }), "Codex")
  await expect(runs.filter({ hasText: "Provider review" })).toContainText(
    "Subagent · Native",
  )
  const runner = runs.filter({ hasText: "Run tests" })
  await expect(runner).toContainText("Delegated · runner")
  await runner.click()
  await expect(labels).toHaveText([roleTab])
  await expect(drawer.getByTestId("pending-approval-dock")).toContainText(
    "Perform execute",
  )
  const stop = drawer.getByTestId("subagent-stop")
  await expect(stop).toHaveAccessibleDescription(/Parent and siblings continue/)
  await stop.click()
  await expect(drawer.getByTestId("subagent-status")).toContainText("Cancelled")
  await expect
    .poll(() => turns(run.childThreadId))
    .toMatchObject([{ status: "cancelled" }])
  for (const id of [threadId, clone.childThreadId])
    await expect(turns(id)).resolves.toMatchObject([{ status: "running" }])
  await expect(summary).toContainText("1 needs approval")

  const standalone = page.getByTestId(`nav-thread-${edit.childThreadId}`)
  await expect(standalone).toHaveCount(0)
  await next.click()
  await expect(branch).toHaveAttribute("title", edit.worktreePath)
  await drawer.getByTestId("subagent-detach").click()
  await expect(standalone).toBeVisible()
  await expect(drawer).toHaveCount(0)
  await expect(dock).toContainText(edit.worktreePath)
  await parent.click()
  await expect(roster.getByRole("listitem")).toHaveCount(3)
  await expect(editor).toHaveCount(0)
  await expect(dock).toHaveCount(0)
  await page.getByTestId("stop-button").click()
  await expect(page.getByTestId("stop-button")).toHaveCount(0)

  // The detached writer and its approval survive both parent Stop and reload.
  await page.reload()
  await page.getByTestId("nav-needs-you").click()
  await expect(page.getByTestId(/^needs-you-item-/)).toContainText("Codex")
  await standalone.click()
  await expect(dock).toContainText("Codex")
  await page.getByTestId("approval-approve").click()
  await expect(page.getByRole("article", { name: /Codex/ })).toContainText(
    "permission:allow",
  )
})

test("approval dock retries a failed decision, cycles human gates and handles ask_parent separately", async ({
  page,
  boot,
  root,
}) => {
  const { daemon, clone, edit, run, dock, turns } = await assignments(
    page,
    boot,
    root,
  )
  const answer = daemon.rpc("collab.invoke", {
    tool: "ask_parent",
    threadId: clone.childThreadId,
    agentProfileId: clone.targetAgentProfileId,
    params: { question: "Which version?" },
  })
  const questions = dock.getByRole("region", { name: "Questions" })
  await expect(questions).toContainText("Which version?")
  const inbox = page.getByTestId("nav-needs-you")
  await expect(inbox).toHaveText(/^Needs you\s*2$/)
  const card = dock.getByTestId(/^approval-card-/)
  await expect(dock.getByTestId(/^bubbled-gate-pill-/)).toContainText("Codex")
  await expect(card).toHaveCount(1)
  await expect(card).toContainText(edit.worktreePath)
  await expect(card).toContainText(/2 remaining\s*·\s*Next/)
  const next = card.getByTestId("approval-next")
  await next.click()
  await expect(card).toContainText(run.worktreePath)
  await next.click()
  await expect(card).toContainText(edit.worktreePath)

  // Hold just the first decision to observe the in-flight guard and retry.
  const release = Promise.withResolvers<void>()
  let failOnce = true
  await page.route("**/api/rpc", async (route) => {
    const { id, method } = route.request().postDataJSON()
    if (method !== "gate.resolve" || !failOnce) return route.continue()
    failOnce = false
    await release.promise
    await route.fulfill({
      json: { id, error: { code: -32000, message: "Temporary failure" } },
    })
  })
  const approve = card.getByTestId("approval-approve")
  const deny = card.getByTestId("approval-deny")
  await approve.click()
  try {
    for (const button of [approve, deny, next])
      await expect(button).toBeDisabled()
  } finally {
    release.resolve()
  }
  await expect(card.getByRole("alert")).toHaveText("Temporary failure")
  for (const button of [approve, deny, next]) await expect(button).toBeEnabled()
  await approve.click()
  await expect
    .poll(() => turns(edit.childThreadId))
    .toMatchObject([{ completedReply: "permission:allow" }])
  await expect(inbox).toHaveText(/^Needs you\s*1$/)
  await expect(card).toContainText("1 remaining")
  await expect(card).toContainText(run.worktreePath)
  await expect(next).toHaveCount(0)
  await deny.click()
  await expect
    .poll(() => turns(run.childThreadId))
    .toMatchObject([{ completedReply: "permission:reject" }])
  await expect(inbox).toHaveText("Needs you")
  await expect(card).toHaveCount(0)
  await questions.getByRole("textbox").fill("Version 2")
  await questions.getByRole("button", { name: "Answer" }).click()
  await expect(answer).resolves.toMatchObject({
    answer: "Version 2",
    answeredBy: "human",
  })
  await expect(dock).toHaveCount(0)
  await page.getByTestId("stop-button").click()
  await expect(page.getByTestId("stop-button")).toHaveCount(0)
})

test("CJK @Claude Code in a DM routes through the Lead to a real delegated CLI turn", async ({
  page,
  boot,
}) => {
  const { daemon, seed } = await boot({
    presets: {
      antigravity: { scenario: "delegate-engine" },
      "claude-code": {
        scenario: "default",
        args: ["--reply-note", "Claude reviewed README"],
      },
    },
    agents: [{ name: "antigravity", providerId: "antigravity" }],
  })
  const reviewer = await daemon.rpc<{ id: string }>("agent.create", {
    name: "claude",
    providerId: "claude-code",
    permissionPolicy: "ask",
  })
  await page.reload()
  const threadId = seed.dmThreadIds.antigravity
  await page.getByTestId(`nav-channel-${seed.dmChannelIds.antigravity}`).click()
  const editor = page.getByTestId("composer-input")
  await editor.click()
  await page.keyboard.insertText("让@claude")
  await expect(
    page.getByTestId("mention-menu").getByText("Bots", { exact: true }),
  ).toBeVisible()
  await expect(page.getByTestId(`mention-agent-${reviewer.id}`)).toBeVisible()
  await expect(page.getByText("CLI Engines", { exact: true })).toBeVisible()
  await page.getByTestId("mention-engine-claude-code").click()
  const chip = editor.locator(
    '[data-chip-kind="engine"][data-chip-id="claude-code"]',
  )
  await expect(chip).toHaveText("@Claude Code", { useInnerText: true })
  await expect(chip.locator("svg title")).toHaveText("Claude Code")
  await page.keyboard.insertText(" review README")

  const post = page.waitForRequest(
    (request) =>
      request.url().endsWith("/api/rpc") &&
      request.postDataJSON()?.method === "channels.postHumanMessage",
  )
  await page.getByTestId("composer-send").click()
  expect((await post).postDataJSON().params).toMatchObject({
    threadId,
    delegationTargets: [
      { kind: "engine", providerId: "claude-code", label: "Claude Code" },
    ],
  })
  // The conflicting role named "claude" must never consume the first word.
  const sent = page
    .getByTestId(/^human-msg-/)
    .filter({ hasText: "review README" })
  const pill = sent.locator('[data-mention-kind="engine"]')
  await expect(pill).toHaveText("Claude Code", { useInnerText: true })
  await expect(pill.locator("svg title")).toHaveText("Claude Code")
  await expect(sent.getByTestId("agent-avatar")).toHaveCount(0)
  const tasks = () =>
    daemon.rpc<
      { childThreadId: string; targetAgentProfileId: string; status: string }[]
    >("delegation.list", { parentThreadId: threadId })
  await expect.poll(tasks).toMatchObject([{ status: "completed" }])
  const [child] = await tasks()
  expect(child.targetAgentProfileId).not.toBe(reviewer.id)
  const run = page.getByTestId(/^delegated-task-row-/)
  await expectEngineRun(run, "Claude Code")
  await expect(
    daemon.rpc("turn.listByThread", { threadId: child.childThreadId }),
  ).resolves.toMatchObject([
    {
      completedReply: expect.stringContaining("Claude reviewed README"),
    },
  ])
  await page.reload()
  await page.getByTestId(`nav-channel-${seed.dmChannelIds.antigravity}`).click()
  await expect(pill).toHaveText("Claude Code", { useInnerText: true })
  await expectEngineRun(run, "Claude Code")
})
