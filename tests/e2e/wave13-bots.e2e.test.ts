import { execFileSync } from "node:child_process"
import { mkdirSync, readFileSync, realpathSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import type { Page } from "@playwright/test"
import {
  type DaemonProcess,
  freePort,
  initGitRepo,
  startDaemon,
  TEST_TOKEN,
} from "./fixtures/daemon-harness.js"
import { test as base, expect } from "./fixtures/wave8.js"

// Start with an empty daemon to prove that even the first Bot needs no project.
const test = base.extend<{ daemon: DaemonProcess }>({
  daemon: async ({ page, root }, use) => {
    const daemon = await startDaemon({
      homeDir: join(root, "home"),
      port: await freePort(),
      acpConcurrency: 2,
      presets: {
        "claude-code": {
          scenario: "delegate-engine",
          args: ["--prompt-log", join(root, "bot-prompts.jsonl")],
        },
        codex: { scenario: "config" },
      },
    })
    const errors: string[] = []
    page.on("pageerror", (error) => errors.push(error.message))
    page.on("console", (message) => {
      if (message.type() === "error") errors.push(message.text())
    })
    try {
      await page.setViewportSize({ width: 1600, height: 1080 })
      await page.goto(`${daemon.url}/?token=${TEST_TOKEN}`)
      await page.getByTestId("onboarding-skip").click()
      await expect(page.getByTestId("sidebar-new-bot-button")).toBeVisible()
      await use(daemon)
    } finally {
      await page.close()
      await daemon.stop()
      expect(errors).toEqual([])
    }
  },
})

async function project(daemon: DaemonProcess, root: string) {
  const rootPath = join(root, "project")
  await initGitRepo(rootPath)
  return daemon.rpc<{ id: string; rootPath: string }>("workspace.create", {
    name: "Sample repo",
    rootPath,
  })
}

async function send(page: Page, message: string) {
  await page.getByTestId("composer-input").fill(message)
  await page.getByTestId("composer-send").click()
}

test("create a Coordinator before any project, reload Home, switch chats and pin Bots", async ({
  page,
  daemon,
}, info) => {
  const rows = page.getByTestId(/^sidebar-bot-row-/)
  const projects = page.getByTestId(/^project-toggle-/)
  await expect(rows).toHaveCount(0)
  await expect(projects).toHaveCount(0)
  await page.getByTestId("sidebar-new-bot-button").click()
  const dialog = page.getByRole("dialog", { name: "New Bot" })
  await dialog.getByLabel("Bot name").fill("Scout")
  await dialog.getByRole("combobox", { name: "CLI engine" }).click()
  await page.getByRole("option", { name: "Claude Code", exact: true }).click()
  await dialog.getByRole("tab", { name: "Delegate to Work Agent" }).click()
  await dialog.getByTestId("bot-worker-engine-select").click()
  await page.getByRole("option", { name: "Codex", exact: true }).click()
  for (const [field, value] of [
    ["worker-model-select", "small"],
    ["worker-thought-select", "low"],
  ]) {
    await dialog.getByTestId(field).click()
    await page.getByRole("option", { name: value, exact: true }).click()
  }
  await page.screenshot({
    path: info.outputPath("bot-editor.png"),
    animations: "disabled",
  })
  await dialog.getByRole("button", { name: "Create" }).click()
  await expect(dialog).toBeHidden()
  await expect(rows).toContainText("Scout")
  const bots = await daemon.rpc<{ id: string }[]>("agent.list")
  expect(bots).toMatchObject([
    {
      name: "Scout",
      providerId: "claude-code",
      botConfig: {
        codeWork: "workers",
        worker: {
          providerId: "codex",
          model: "small",
          configOptions: { effort: "low" },
        },
      },
    },
  ])
  const scout = page.getByTestId(`sidebar-bot-row-${bots[0].id}`)
  await scout.click()
  const header = page.getByTestId("bot-home-header")
  await expect(header).toContainText("Scout")
  await expect(header).toContainText("Codex")
  await send(page, "Plan the release")
  const response = page.getByText("hello from mock", { exact: true })
  await expect(response).toBeVisible()
  await page.reload()
  await expect(header).toContainText("Scout")
  await expect(response).toBeVisible()
  await expect(projects).toHaveCount(0)
  await page.getByTestId("inspector-toggle-button").click()
  await expect(page.getByTestId("thread-overview")).toContainText("Scout")
  await page.screenshot({
    path: info.outputPath("bot-home.png"),
    animations: "disabled",
  })

  async function action(name: string) {
    await scout.hover()
    await page.getByTestId(`sidebar-bot-menu-${bots[0].id}`).click()
    await page.getByRole("menuitem", { name, exact: true }).click()
  }
  await action("New chat")
  await expect(response).toBeHidden()
  await send(page, "Review the schedule")
  await expect(response).toBeVisible()
  const switcher = page.getByTestId("bot-chat-switcher")
  await switcher.click()
  await page.getByRole("menuitem", { name: "Bot Home" }).click()
  const message = page.getByTestId(/^human-msg-/)
  await expect(message).toContainText("Plan the release")
  await switcher.click()
  await page.getByRole("menuitem", { name: "Scout · 2" }).click()
  await expect(message).toContainText("Review the schedule")

  await daemon.rpc("agent.create", { name: "Atlas", providerId: "codex" })
  await expect(rows).toContainText(["Atlas", "Scout"])
  await action("Pin")
  await expect(rows).toContainText(["Scout", "Atlas"])
  await page.reload()
  await expect(rows).toContainText(["Scout", "Atlas"])
  await action("Unpin")
  await expect(rows).toContainText(["Atlas", "Scout"])
  await expect(projects).toHaveCount(0)
})

test("a Bot saves its default project and workspace skills, with a clearable composer target", async ({
  page,
  daemon,
  root,
}) => {
  const workspace = await project(daemon, root)
  const skill = join(workspace.rootPath, ".agents", "skills", "review-readme")
  mkdirSync(skill, { recursive: true })
  writeFileSync(join(skill, "SKILL.md"), "# Check the setup steps\n")

  await page.getByTestId("sidebar-new-bot-button").click()
  const dialog = page.getByRole("dialog", { name: "New Bot" })
  await dialog.getByLabel("Bot name").fill("Reviewer")
  await dialog.getByRole("combobox", { name: "CLI engine" }).click()
  await page.getByRole("option", { name: "Claude Code", exact: true }).click()
  await dialog.getByTestId("bot-default-project-select").click()
  await page.getByRole("option", { name: /Sample repo/ }).click()
  const pill = dialog
    .getByTestId("bot-skills-picker")
    .getByRole("button", { name: "review-readme" })
  await expect(pill).toHaveAttribute("aria-pressed", "false")
  await pill.click()
  await expect(pill).toHaveAttribute("aria-pressed", "true")
  await dialog.getByRole("button", { name: "Create" }).click()
  await expect(dialog).toBeHidden()
  expect(await daemon.rpc("agent.list")).toMatchObject([
    {
      name: "Reviewer",
      botConfig: {
        defaultWorkspaceId: workspace.id,
        skillNames: ["review-readme"],
      },
    },
  ])

  await page.getByTestId(/^sidebar-bot-row-/).click()
  const target = page.getByTestId("composer-project-target")
  await expect(target).toContainText("Sample repo")
  await page.getByTestId("inspector-toggle-button").click()
  const overview = page.getByTestId("bot-overview")
  await expect(overview).toContainText("Sample repo")
  await expect(overview).toContainText("review-readme")
  await target.click()
  await page.getByRole("option", { name: "No project" }).click()
  await page.getByTestId("composer-input").fill("Check the docs")
  await expect(target).toContainText("No project")
  await page.getByTestId("composer-send").click()
  await expect(page.getByText("hello from mock", { exact: true })).toBeVisible()
  const prompt: string = JSON.parse(
    readFileSync(join(root, "bot-prompts.jsonl"), "utf8").split("\n")[0],
  )
  expect(prompt).toContain("Default project:")
  expect(prompt).not.toMatch(/^Project target:/m)
  expect(prompt).toContain("# Check the setup steps")
})

async function startTargetedRun(
  page: Page,
  daemon: DaemonProcess,
  root: string,
) {
  const workspace = await project(daemon, root)
  const bot = await daemon.rpc<{ id: string }>("agent.create", {
    name: "Coordinator",
    providerId: "claude-code",
    botConfig: { codeWork: "workers", worker: { providerId: "codex" } },
  })
  await page.getByTestId(`sidebar-bot-row-${bot.id}`).click()
  const target = page.getByTestId("composer-project-target")
  await expect(target).toContainText("All projects")
  await target.click()
  await expect(page.getByRole("option")).toHaveCount(2)
  await page.getByRole("option", { name: /Sample repo/ }).click()
  await send(page, "Review README")
  return workspace
}

test("deleting a finished Bot run removes it from the sidebar and roster across reload", async ({
  page,
  daemon,
  root,
}) => {
  const workspace = await startTargetedRun(page, daemon, root)
  const toggle = page.getByTestId(`project-bot-runs-toggle-${workspace.id}`)
  const roster = page.getByTestId("delegated-task-stack")
  await expect(roster.getByTestId(/^delegated-task-delete-/)).toBeVisible()
  const projectToggle = page.getByTestId(`project-toggle-${workspace.id}`)
  await expect(projectToggle).toHaveAttribute("aria-expanded", "true")
  await toggle.click()
  const list = page.getByTestId(`project-bot-runs-list-${workspace.id}`)
  await list.getByTestId(/^project-bot-run-(?!delete-)/).hover()
  await list.getByTestId(/^project-bot-run-delete-/).click()
  await page.getByRole("dialog").getByRole("button", { name: "Delete" }).click()

  async function expectRunRemoved() {
    await expect(page.getByTestId("bot-home-header")).toContainText(
      "Coordinator",
    )
    await expect(page.getByTestId(/^human-msg-/)).toContainText("Review README")
    await expect(projectToggle).toHaveAttribute("aria-expanded", "true")
    await expect(toggle).toHaveCount(0)
    await expect(roster).toHaveCount(0)
  }
  await expectRunRemoved()
  await page.reload()
  await expectRunRemoved()
  expect(await daemon.rpc("workbench.snapshot")).toMatchObject({
    delegatedTasks: [],
  })
})

test("a targeted Bot Home run opens from the project sidebar and detaches into that repo", async ({
  page,
  daemon,
  root,
}) => {
  const workspace = await startTargetedRun(page, daemon, root)
  const bubble = page
    .getByTestId(/^human-msg-/)
    .locator(":scope > div")
    .first()
  await expect(bubble).toBeVisible()
  await expect(bubble).toHaveText("Review README")
  await expect(bubble).not.toContainText("targetWorkspaceId")
  const roster = page.getByTestId("delegated-task-stack")
  const badge = roster.getByText("Delegated · Codex", { exact: true })
  await expect(badge).toHaveClass(/\bshrink-0\b/)
  expect(await badge.evaluate((el) => el.scrollWidth <= el.clientWidth)).toBe(
    true,
  )
  await expect(roster.getByText("Sample repo", { exact: true })).toHaveClass(
    /\bshrink-0\b/,
  )
  const [firstPrompt] = readFileSync(
    join(root, "bot-prompts.jsonl"),
    "utf8",
  ).split("\n")
  const prompt: string = JSON.parse(firstPrompt)
  const directive = /^Project target: (.+)$/m.exec(prompt)
  expect(JSON.parse(directive?.[1] ?? "null")).toEqual({
    targetWorkspaceId: workspace.id,
    name: "Sample repo",
    rootPath: workspace.rootPath,
  })
  await roster.getByTestId(/^delegated-task-open-/).click()
  const drawer = page.getByTestId("subagent-drawer")
  await expect(drawer.getByTestId("subagent-status")).toContainText(
    "Delegated · Codex",
  )
  await expect(drawer).toContainText("premium high")
  const branch = drawer.getByTestId("composer-branch")
  const path = await branch.getAttribute("title")
  expect(path).toBeTruthy()
  expect(realpathSync(path ?? "")).not.toBe(realpathSync(join(root, "project")))
  const commonDir = execFileSync(
    "git",
    [
      "-C",
      path ?? "",
      "rev-parse",
      "--path-format=absolute",
      "--git-common-dir",
    ],
    { encoding: "utf8" },
  ).trim()
  expect(realpathSync(commonDir)).toBe(
    realpathSync(join(root, "project", ".git")),
  )
  expect(readFileSync(join(path ?? "", "README.md"), "utf8")).toBe("# e2e\n")
  await expect(page.getByTestId(/^project-toggle-/)).toHaveCount(1)
  const {
    delegatedTasks: [task],
  } = await daemon.rpc<{
    delegatedTasks: { id: string; childThreadId: string }[]
  }>("workbench.snapshot")
  expect(task).toMatchObject({ targetWorkspaceId: workspace.id })
  await page.getByTestId(`add-thread-${workspace.id}`).click()
  await expect(drawer).toBeHidden()
  await expect(page.getByTestId("bot-home-header")).toBeHidden()
  const toggle = page.getByTestId(`project-bot-runs-toggle-${workspace.id}`)
  await expect(toggle).toHaveAttribute("aria-expanded", "false")
  await expect(toggle).toContainText("Bot runs")
  await toggle.click()
  const row = page
    .getByTestId(`project-bot-runs-list-${workspace.id}`)
    .getByTestId(`project-bot-run-${task.id}`)
  await expect(row).toContainText("Review README")
  await expect(row).toContainText("Coordinator")
  await row.click()
  await expect(page.getByTestId("bot-home-header")).toContainText("Coordinator")
  await expect(bubble).toHaveText("Review README")
  await expect(drawer).toContainText("premium high")
  await expect(branch).toHaveAttribute("title", path ?? "")

  // Catch a route rendered before its new channel or thread arrives.
  const monitor = await page.evaluateHandle(() => {
    let blank = false
    const observer = new MutationObserver(() => {
      if (!document.querySelector('[data-testid="composer-input"]'))
        blank = true
    })
    observer.observe(document.body, { subtree: true, childList: true })
    return () => {
      observer.disconnect()
      return blank
    }
  })
  await drawer.getByTestId("subagent-detach").click()
  await expect(drawer).toBeHidden()
  await expect(page.getByTestId("bot-home-header")).toBeHidden()
  await expect(toggle).toHaveCount(0)
  await expect(page.getByTestId("lead-switcher")).toHaveAttribute(
    "data-value",
    "engine:codex",
  )
  await expect(page.getByTestId("composer-branch")).toHaveAttribute(
    "title",
    path ?? "",
  )
  expect(await monitor.evaluate((stop) => stop())).toBe(false)
  const channels = await daemon.rpc<{ id: string }[]>("channel.list", {
    workspaceId: workspace.id,
  })
  expect(channels).toMatchObject([{ kind: "dm", leadAgentId: "engine:codex" }])
  await expect(page.getByTestId(`nav-channel-${channels[0].id}`)).toBeVisible()
  const threads = await daemon.rpc<{ parentThreadId?: string }[]>(
    "thread.list",
    { channelId: channels[0].id },
  )
  expect(threads).toMatchObject([
    {
      id: task.childThreadId,
      rootThreadId: task.childThreadId,
      workspaceId: workspace.id,
    },
  ])
  expect(threads[0].parentThreadId).toBeUndefined()
})

test("a project launches a CLI with no Bots, then supports a Bot mention and one-click Lead switch", async ({
  page,
  daemon,
  root,
}) => {
  const workspace = await project(daemon, root)
  await page.getByTestId(`add-thread-${workspace.id}`).click()
  await page.getByTestId("start-agent-picker").click()
  await page.getByRole("button", { name: "Codex", exact: true }).click()
  await send(page, "Check repository")
  await expect(page.getByText("premium high", { exact: true })).toBeVisible()
  const lead = page.getByTestId("lead-switcher")
  await expect(lead).toHaveAttribute("data-value", "engine:codex")
  await expect(page.getByTestId(/^sidebar-bot-row-/)).toHaveCount(0)
  const bot = await daemon.rpc<{ id: string }>("agent.create", {
    name: "Scout",
    providerId: "claude-code",
  })
  await expect(page.getByTestId(`sidebar-bot-row-${bot.id}`)).toBeVisible()
  await page.getByTestId("composer-input").pressSequentially("@")
  const menu = page.getByTestId("mention-menu")
  await expect(menu.getByText("Bots", { exact: true })).toBeVisible()
  await menu.getByTestId(`mention-agent-${bot.id}`).click()
  await page.keyboard.insertText(" review docs")
  await page.getByTestId("composer-send").click()
  await expect(
    page
      .getByTestId(/^human-msg-/)
      .last()
      .locator('[data-mention-kind="role"]'),
  ).toContainText("Scout")
  await expect(page.getByText("premium high", { exact: true })).toHaveCount(2)
  await expect(lead).toHaveAttribute("data-value", "engine:codex")
  await lead.click()
  await page
    .getByRole("listbox", { name: "Switch Lead" })
    .locator(`[data-value="${bot.id}"]`)
    .click()
  await expect(lead).toHaveAttribute("data-value", bot.id)
  await send(page, "Summarize")
  await expect(page.getByText("hello from mock", { exact: true })).toBeVisible()
})
