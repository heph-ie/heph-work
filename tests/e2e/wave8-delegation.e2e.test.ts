import type { Page } from "@playwright/test"
import { type Boot, controlled, expect, test } from "./fixtures/wave8.js"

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

test("mixed subagents switch worktrees, stop one assignment and detach a waiting sibling", async ({
  page,
  boot,
  root,
}) => {
  await page.setViewportSize({ width: 1600, height: 1080 })
  const { stream, threadId, clone, edit, run, turns, parent, dock } =
    await assignments(page, boot, root)
  expect(clone.childThreadId).not.toBe(threadId)
  expect(edit.targetAgentName).toBe("codex")
  expect(
    new Set([clone, edit, run].map((task) => task.worktreePath)).size,
  ).toBe(3)
  stream.update({
    sessionUpdate: "tool_call",
    toolCallId: "review",
    title: "Agent",
    status: "in_progress",
    rawInput: { description: "Provider review" },
  })
  const roster = page.getByTestId("delegated-task-stack")
  const summary = roster.getByTestId("delegation-roster-summary")
  await expect(summary).toHaveText(
    "4 concurrent subagents · 2 need approval · 2 running",
  )
  await expect(summary).toHaveAttribute("aria-expanded", "false")
  await expect(roster.getByRole("listitem")).toHaveCount(3)
  await roster.getByRole("button", { name: "Show all 4" }).click()
  await expect(summary).toHaveAttribute("aria-expanded", "true")
  await expect(roster.getByTestId(/^delegated-task-row-/)).toHaveCount(3)
  const editor = roster.getByTestId(`delegated-task-row-${edit.taskId}`)
  await expect(editor.getByAltText("Codex")).toBeVisible()
  const native = roster.getByTestId(/^provider-subagent-row-/)
  await expect(native).toContainText("Provider review")
  await expect(native.getByRole("button")).toHaveCount(1)
  await native.getByRole("button").click()
  const drawer = page.getByTestId("subagent-drawer")
  await expect(drawer).toContainText("Provider subagent · read-only")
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
  const pin = inspector.getByTestId("subagent-pin-split")
  await expect(inspector).toHaveCSS("position", "fixed")
  await pin.click()
  await expect(pin).toHaveAttribute("aria-pressed", "true")
  await expect(inspector).toHaveCSS("position", "relative")

  const next = drawer.getByTestId("subagent-next-waiting")
  const branch = drawer.getByTestId("composer-branch")
  await expect(next).toHaveAttribute("title", "Edit docs")
  await next.click()
  await expect(branch).toHaveAttribute("title", edit.worktreePath)
  await expect(drawer.getByTestId("subagent-status")).toContainText("Codex")
  const switcher = drawer.getByTestId("inspector-subagent-switcher")
  await switcher.click()
  await page.getByRole("menuitem", { name: /Run tests/ }).click()
  await expect(branch).toHaveAttribute("title", run.worktreePath)
  await expect(drawer.getByTestId("pending-approval-dock")).toContainText(
    "Perform execute",
  )
  await expect(pin).toHaveAttribute("aria-pressed", "true")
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
    name: "claude-reviewer",
    providerId: "claude-code",
    permissionPolicy: "ask",
  })
  await page.reload()
  const threadId = seed.dmThreadIds.antigravity
  await page.getByTestId(`nav-channel-${seed.dmChannelIds.antigravity}`).click()
  const editor = page.getByTestId("composer-input")
  await editor.click()
  await page.keyboard.insertText("让@claude")
  await expect(page.getByText("Global Agents", { exact: true })).toBeVisible()
  await expect(page.getByTestId(`mention-agent-${reviewer.id}`)).toBeVisible()
  await expect(page.getByText("CLI Engines", { exact: true })).toBeVisible()
  await page.getByTestId("mention-engine-claude-code").click()
  await expect(
    editor.locator('[data-chip-kind="engine"][data-chip-id="claude-code"]'),
  ).toContainText("Claude Code")
  await page.keyboard.insertText(" review README")

  const post = page.waitForRequest(
    (request) =>
      request.url().endsWith("/api/rpc") &&
      request.postDataJSON()?.method === "channels.postHumanMessage",
  )
  await page.getByTestId("composer-send").click()
  expect((await post).postDataJSON().params).toMatchObject({
    threadId,
    delegationTargets: [{ kind: "engine", providerId: "claude-code" }],
  })
  const tasks = () =>
    daemon.rpc<
      { childThreadId: string; targetAgentProfileId: string; status: string }[]
    >("delegation.list", { parentThreadId: threadId })
  await expect.poll(tasks).toMatchObject([{ status: "completed" }])
  const [child] = await tasks()
  expect(child.targetAgentProfileId).not.toBe(reviewer.id)
  await expect(
    daemon.rpc("turn.listByThread", { threadId: child.childThreadId }),
  ).resolves.toMatchObject([
    {
      completedReply: expect.stringContaining("Claude reviewed README"),
    },
  ])
})
