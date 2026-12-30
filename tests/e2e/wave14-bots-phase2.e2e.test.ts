import { existsSync, readFileSync } from "node:fs"
import { join } from "node:path"
import type { Page } from "@playwright/test"
import { initGitRepo } from "./fixtures/daemon-harness.js"
import { expect, test } from "./fixtures/wave8.js"

test.use({ viewport: { width: 1600, height: 1080 } })

async function rememberAndUndoForget(
  page: Page,
  scope: "project" | "bot",
  title: string,
  body: string,
) {
  await page.getByTestId(`memory-${scope}-add`).click()
  await page.getByTestId("memory-title").fill(title)
  await page.getByTestId("memory-body").fill(body)
  await page.getByTestId("memory-save").click()
  const row = page.getByTestId(/^memory-entry-/).filter({ hasText: title })
  await expect(row).toContainText(body)
  await row.getByTestId(/^memory-forget-/).click()
  await expect(row).toBeHidden()
  await page.getByRole("button", { name: "Undo", exact: true }).click()
  await expect(row).toContainText(body)
}

function firstPrompt(path: string): string {
  return JSON.parse(readFileSync(path, "utf8").split("\n")[0])
}

test("a Coordinator shares only project memory with its selected project's worker", async ({
  page,
  boot,
  root,
}) => {
  const botLog = join(root, "bot.jsonl")
  const workerLog = join(root, "worker.jsonl")
  const { daemon, seed } = await boot({
    acpConcurrency: 2,
    presets: {
      "claude-code": {
        scenario: "delegate-engine",
        args: ["--prompt-log", botLog],
      },
      codex: { scenario: "config", args: ["--prompt-log", workerLog] },
    },
  })
  const other = join(root, "other")
  await initGitRepo(other)
  await daemon.rpc("workspace.create", { name: "Restricted", rootPath: other })
  await page.getByTestId(`nav-channel-${seed.dmChannelIds.claude}`).click()
  const inspector = page.getByTestId("inspector-toggle-button")
  await inspector.click()
  const convention = "Use pnpm for repository scripts."
  await rememberAndUndoForget(page, "project", "Tooling", convention)
  await inspector.click()

  await page.getByTestId("sidebar-new-bot-button").click()
  const dialog = page.getByRole("dialog", { name: "New Bot" })
  await dialog.getByLabel("Bot name").fill("Scout")
  await dialog.getByRole("combobox", { name: "CLI engine" }).click()
  await page.getByRole("option", { name: "Claude Code", exact: true }).click()
  await dialog.getByTestId("bot-project-access").getByText("Selected").click()
  await dialog.getByTestId("bot-allowed-projects").getByText("e2e").click()
  await dialog.getByTestId("bot-default-project-select").click()
  await expect(page.getByRole("option", { name: "Restricted" })).toHaveCount(0)
  await page.getByRole("option", { name: "e2e" }).click()
  await dialog.getByTestId("bot-memory-toggle").click()
  await dialog.getByTestId("bot-checkins-toggle").click()
  await dialog.getByRole("tab", { name: "Delegate to Work Agent" }).click()
  await dialog.getByTestId("bot-worker-engine-select").click()
  await page.getByRole("option", { name: "Codex", exact: true }).click()
  await dialog.getByRole("button", { name: "Create" }).click()
  await expect(dialog).toBeHidden()
  const [bot] = await daemon.rpc<{ id: string }[]>("agent.list")
  expect(bot).toMatchObject({
    name: "Scout",
    botConfig: {
      projectAccess: "selected",
      allowedWorkspaceIds: [seed.workspaceId],
      defaultWorkspaceId: seed.workspaceId,
      memoryEnabled: true,
      checkIns: { enabled: true },
    },
  })

  await page.getByTestId(`sidebar-bot-row-${bot.id}`).click()
  const target = page.getByTestId("composer-project-target")
  await expect(target).toContainText("e2e")
  await target.click()
  await expect(page.getByRole("option", { name: "Restricted" })).toHaveCount(0)
  await page.getByRole("option", { name: "e2e" }).click()
  await inspector.click()
  const personal = "Send a digest to the owner on Friday."
  await rememberAndUndoForget(page, "bot", "Reporting", personal)
  const memory = join(daemon.homeDir, "bots", bot.id, "MEMORY.md")
  await expect
    .poll(() => existsSync(memory) && readFileSync(memory, "utf8"))
    .toContain(personal)
  expect(readFileSync(memory, "utf8")).not.toContain(convention)

  await page.getByTestId("composer-input").fill("Review README")
  await page.getByTestId("composer-send").click()
  await expect(page.getByTestId("delegated-task-stack")).toContainText("Codex")
  await expect.poll(() => existsSync(workerLog)).toBe(true)
  const botPrompt = firstPrompt(botLog)
  expect(botPrompt).toContain("<bot_memory>")
  expect(botPrompt).toContain(personal)
  expect(botPrompt).toContain("<project_memory")
  expect(botPrompt).toContain(convention)
  const workerPrompt = firstPrompt(workerLog)
  expect(workerPrompt).toContain("<project_memory")
  expect(workerPrompt).toContain(convention)
  expect(workerPrompt).not.toContain("<bot_memory")
  expect(workerPrompt).not.toContain(personal)
})

test("Check now uses a quiet side thread and only Start posts to Bot Home", async ({
  page,
  boot,
}) => {
  const { daemon, seed } = await boot({
    presets: { "claude-code": { scenario: "check-in" } },
  })
  const { id: agentId } = await daemon.rpc<{ id: string }>("agent.create", {
    name: "Scout",
    providerId: "claude-code",
    permissionPolicy: "accept_edits",
    botConfig: {
      defaultWorkspaceId: seed.workspaceId,
      checkIns: { enabled: true },
    },
  })
  await page.getByTestId(`sidebar-bot-row-${agentId}`).click()
  await expect(page.getByTestId("bot-home-header")).toContainText("Scout")
  const { thread } = await daemon.rpc<{ thread: { id: string } }>(
    "bot.openHome",
    { agentId },
  )
  await page.getByTestId("inspector-toggle-button").click()
  await page.getByTestId("bot-checkin-run-now").click()
  const suggestions = () =>
    daemon.rpc<
      {
        id: string
        title: string
        sourceThreadId: string
        checkInRunId: string
        targetWorkspaceId: string
      }[]
    >("bot.suggestions.list", { agentProfileId: agentId })
  await expect(page.getByTestId(/^bot-suggestion-start-/)).toHaveCount(2)
  await expect
    .poll(() => daemon.rpc("bot.checkIn.status", { agentId }))
    .toMatchObject({ lastStatus: "completed" })
  const [one, two] = await suggestions()
  expect(one.sourceThreadId).toBeTruthy()
  expect(one.sourceThreadId).not.toBe(thread.id)
  expect(one.targetWorkspaceId).toBe(seed.workspaceId)
  expect(one.checkInRunId).toBeTruthy()
  expect(two.checkInRunId).toBe(one.checkInRunId)
  const [readme, changelog] =
    one.title === "Review README" ? [one, two] : [two, one]
  await expect(page.getByTestId(`bot-suggestion-${readme.id}`)).toContainText(
    "Review README",
  )
  await page.getByTestId(`bot-suggestion-dismiss-${changelog.id}`).click()
  await expect(page.getByTestId(`bot-suggestion-${changelog.id}`)).toBeHidden()
  await expect(page.getByTestId(/^human-msg-/)).toHaveCount(0)
  await page.getByTestId(`bot-suggestion-start-${readme.id}`).click()
  await expect(page.getByTestId(/^human-msg-/)).toContainText(
    "Check README for missing release instructions.",
  )
  await expect(page.getByText("hello from mock", { exact: true })).toBeVisible()
  expect(await suggestions()).toEqual([])
  expect(
    await daemon.rpc("turn.listByThread", { threadId: thread.id }),
  ).toHaveLength(1)
})
