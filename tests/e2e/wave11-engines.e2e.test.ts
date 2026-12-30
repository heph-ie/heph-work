import type { Locator } from "@playwright/test"
import { controlled, expect, test } from "./fixtures/wave8.js"

const presets = {
  "claude-code": { scenario: "config" },
  codex: { scenario: "config" },
}

test("Start launches a canonical engine and one click changes the Lead without creating roles", async ({
  page,
  boot,
}) => {
  const { daemon, seed } = await boot({ presets })
  const picker = page.getByTestId("start-agent-picker")
  await page.getByTestId(`add-thread-${seed.workspaceId}`).click()
  await picker.click()
  const engine = page.getByRole("button", { name: "Claude Code", exact: true })
  await expect(engine.locator("svg title")).toHaveText("Claude Code")
  await expect(
    picker.locator("..").getByRole("button", { name: "claude", exact: true }),
  ).toBeVisible()
  await engine.click()
  const editor = page.getByTestId("composer-input")
  await editor.fill("Check the README")
  const ensure = page.waitForRequest(
    (request) =>
      request.url().endsWith("/api/rpc") &&
      request.postDataJSON().method === "agent.ensureEngine",
  )
  await page.getByTestId("composer-send").click()
  expect((await ensure).postDataJSON().params).toEqual({
    providerId: "claude-code",
  })
  await expect(page.getByText("premium high", { exact: true })).toBeVisible()
  const lead = page.getByTestId("lead-switcher")
  await expect(lead).toHaveAttribute("data-value", "engine:claude-code")
  await lead.click()
  const list = page.getByRole("listbox", { name: "Switch Lead" })
  await expect(page.getByText("Switch Lead", { exact: true })).toHaveCount(0)
  await expect(list).toHaveText(/^CLI Engines/)
  await expect(list.locator("[aria-selected=true]")).toHaveAttribute(
    "data-value",
    "engine:claude-code",
  )
  await expect(list.getByTestId("agent-avatar-badge")).toHaveCount(1)
  const change = page.waitForRequest(
    (request) =>
      request.url().endsWith("/api/rpc") &&
      request.postDataJSON().method === "thread.switchAgent",
  )
  await list.locator('[data-value="engine:codex"]').click()
  const { params } = (await change).postDataJSON()
  expect(params).toEqual({ threadId: expect.any(String), providerId: "codex" })
  await expect(list).toBeHidden()
  await expect(lead).toHaveAttribute("data-value", "engine:codex")
  await expect(
    lead.locator('[data-avatar-kind="engine"] svg title'),
  ).toHaveText("Codex")
  await expect(lead.getByTestId("agent-avatar-badge")).toHaveCount(0)

  await editor.fill("Check the build")
  await page.getByTestId("composer-send").click()
  await expect(page.getByText("premium high", { exact: true })).toHaveCount(2)
  const state = await daemon.rpc<{
    channels: { id: string }[]
    threads: { id: string; channelId: string }[]
    agentProfiles: { id: string }[]
    turns: { agentProfileId: string }[]
  }>("workbench.snapshot")
  const thread = state.threads.find((t) => t.id === params.threadId)
  expect(thread).toMatchObject({ activeAgentProfileId: "engine:codex" })
  expect(state.channels.find((c) => c.id === thread?.channelId)).toMatchObject({
    leadAgentId: "engine:codex",
    memberAgentIds: ["engine:claude-code", "engine:codex"],
  })
  expect(state.agentProfiles.map((p) => p.id).sort()).toEqual(
    [seed.agentIds.claude, "engine:claude-code", "engine:codex"].sort(),
  )
  expect(state.turns.map((turn) => turn.agentProfileId)).toEqual([
    "engine:claude-code",
    "engine:codex",
  ])

  await editor.click()
  await editor.pressSequentially("@")
  const menu = page.getByTestId("mention-menu")
  await expect(menu.getByTestId(/^mention-agent-/)).toHaveCount(1)
  await menu.getByTestId(`mention-agent-${seed.agentIds.claude}`).click()
  await expect(editor.locator('[data-chip-kind="agent"]')).toContainText(
    "@claude",
  )
  await page.keyboard.insertText(" review this")
  const post = page.waitForRequest(
    (request) =>
      request.url().endsWith("/api/rpc") &&
      request.postDataJSON().method === "channels.postHumanMessage",
  )
  await page.getByTestId("composer-send").click()
  expect((await post).postDataJSON().params.delegationTargets).toEqual([
    { kind: "agent", agentProfileId: seed.agentIds.claude, label: "claude" },
  ])
  await expect(
    page
      .getByTestId(/^human-msg-/)
      .last()
      .locator('[data-mention-kind="role"] img[alt="claude"]'),
  ).toBeVisible()
  await expect(lead).toHaveAttribute("data-value", "engine:codex")
  await lead.click()
  await page.getByRole("menuitem", { name: /Manage Bots/i }).click()
  const roles = page.getByTestId("settings-agents-view")
  await expect(
    roles.getByRole("heading", { name: "Bots", exact: true }),
  ).toBeVisible()
  await expect(roles.getByRole("button", { name: /^Edit Bot / })).toHaveCount(1)
  await expect(
    roles.getByRole("button", { name: "Edit Bot claude" }),
  ).toBeVisible()
})

test("CLI defaults sync to an existing engine and apply to a new thread after reload", async ({
  page,
  boot,
}) => {
  const { daemon, seed } = await boot({ presets })
  await daemon.rpc("agent.ensureEngine", { providerId: "codex" })
  await page.getByTestId("sidebar-settings-button").click()
  await page.getByTestId("nav-settings-acp-agents").click()
  const engines = page.getByTestId("settings-acp-agents-view")
  await expect(
    engines.getByRole("heading", { name: "CLI Engines", exact: true }),
  ).toBeVisible()
  await page.getByTestId("acp-agent-toggle-codex").click()
  const row = engines.getByTestId("acp-agent-item-codex")
  for (const [field, value] of [
    ["model-select", "small"],
    ["thought-select", "low"],
    ["permission-policy", "Read-only"],
  ]) {
    await row.getByTestId(`codex-${field}`).click()
    await page.getByRole("option", { name: value, exact: true }).click()
  }
  await row.getByRole("tab", { name: "Host managed" }).click()
  await row.getByRole("button", { name: "Save", exact: true }).click()
  await expect
    .poll(() => daemon.rpc("workbench.snapshot"))
    .toMatchObject({
      agentProfiles: expect.arrayContaining([
        expect.objectContaining({
          id: "engine:codex",
          defaultModel: "small",
          defaultConfigOptions: { effort: "low" },
          permissionPolicy: "readonly",
          hostToolsPolicy: "host",
        }),
      ]),
    })
  await page.getByTestId("sidebar-back-button").click()
  await page.reload()
  await page.getByTestId(`add-thread-${seed.workspaceId}`).click()
  await page.getByTestId("start-agent-picker").click()
  await page.getByRole("button", { name: "Codex", exact: true }).click()
  const options = page.getByTestId("composer-options-trigger")
  await expect(options).toHaveAttribute("title", /small · low/)
  await expect(options).toHaveAttribute("data-access-value", "readonly")
  await page.getByTestId("composer-input").fill("Review the README")
  await page.getByTestId("composer-send").click()
  await expect(page.getByText("small low", { exact: true })).toBeVisible()
})

test("@Claude Code remains one engine mention alongside the claude role", async ({
  page,
  boot,
}) => {
  const { seed } = await boot({
    presets,
    agents: [
      { name: "lead", providerId: "codex" },
      { name: "claude", providerId: "claude-code" },
    ],
  })
  await page.getByTestId(`nav-channel-${seed.dmChannelIds.lead}`).click()
  const editor = page.getByTestId("composer-input")
  await editor.click()
  await page.keyboard.insertText("让 ")
  await editor.pressSequentially("@")
  await expect(
    page.getByTestId(`mention-agent-${seed.agentIds.claude}`),
  ).toBeVisible()
  await page.getByTestId("mention-engine-claude-code").click()
  await page.keyboard.insertText("对代码进行分析")
  const post = page.waitForRequest(
    (request) =>
      request.url().endsWith("/api/rpc") &&
      request.postDataJSON().method === "channels.postHumanMessage",
  )
  await page.getByTestId("composer-send").click()
  const { params } = (await post).postDataJSON()
  expect(params.body).toBe("让 @Claude Code 对代码进行分析")
  expect(params.delegationTargets).toEqual([
    { kind: "engine", providerId: "claude-code", label: "Claude Code" },
  ])
  const bubble = page
    .getByTestId(/^human-msg-/)
    .filter({ hasText: "对代码进行分析" })
  const chip = bubble.locator(
    '[data-mention-kind="engine"][data-provider-id="claude-code"]',
  )
  await expect(chip).toHaveText("Claude Code", { useInnerText: true })
  await expect(bubble.locator('[data-mention-kind="role"]')).toHaveCount(0)
  await expect(bubble).toContainText("让 Claude Code 对代码进行分析", {
    useInnerText: true,
  })
  await expect(page.getByText("premium high", { exact: true })).toBeVisible()
})

async function expectDistinctRuns(surface: Locator) {
  const delegated = surface.locator('[data-run-kind="delegation"]')
  await expect(delegated).toContainText("Review README")
  await expect(delegated).toContainText("Delegated · Claude Code")
  const icon = delegated.locator('[data-avatar-kind="engine"] svg')
  await expect(icon).toBeVisible()
  await expect(icon.locator("title")).toHaveText("Claude Code")
  await expect(delegated.locator("img")).toHaveCount(0)
  await expect(delegated.getByTestId("agent-avatar-badge")).toHaveCount(0)
  const clone = surface.locator('[data-run-kind="subagent"]')
  await expect(clone).toContainText("Review tests")
  await expect(clone).toContainText("Subagent")
}

test("Claude Code delegation and a Codex self-clone stay distinct in roster, drawer and overview", async ({
  page,
  boot,
  root,
}) => {
  await page.setViewportSize({ width: 1600, height: 1080 })
  const stream = controlled(root, "slow")
  const { daemon, seed } = await boot({
    acpConcurrency: 3,
    presets: { ...presets, codex: stream.preset },
    agents: [{ name: "lead", providerId: "codex" }],
  })
  await page.getByTestId(`nav-channel-${seed.channel.id}`).click()
  await page.getByTestId("composer-input").fill("Coordinate reviews")
  await page.getByTestId("composer-send").click()
  await expect(page.getByText("working", { exact: true })).toBeVisible()
  const delegate = (
    title: string,
    target: { targetEngine: string } | { targetAgent: string },
  ) =>
    daemon.rpc<{ taskId: string }>("collab.invoke", {
      threadId: seed.channel.threadId,
      agentProfileId: seed.agentIds.lead,
      tool: "delegate_task",
      params: { ...target, title, task: title, isolation: "worktree" },
    })
  const review = await delegate("Review README", {
    targetEngine: "claude-code",
  })
  await delegate("Review tests", { targetAgent: "self" })
  const roster = page.getByTestId("delegated-task-stack")
  await expectDistinctRuns(roster)
  await roster.getByTestId(`delegated-task-open-${review.taskId}`).click()
  const drawer = page.getByTestId("subagent-drawer")
  await expect(drawer).toHaveAttribute("data-run-kind", "delegation")
  await expect(drawer.getByTestId("subagent-status")).toContainText(
    "Delegated · Claude Code",
  )
  await drawer.getByTestId("subagent-tab-list").click()
  await expectDistinctRuns(drawer)
  await page.getByTestId("inspector-rail-overview").click()
  await expectDistinctRuns(page.getByTestId("thread-overview"))
  await page.getByTestId("stop-button").click()
  await expect(page.getByTestId("stop-button")).toHaveCount(0)
})
