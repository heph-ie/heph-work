import { execFileSync } from "node:child_process"
import { mkdirSync, readFileSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { expect, test } from "@playwright/test"
import {
  type DaemonProcess,
  freePort,
  initGitRepo,
  REPO_ROOT,
  rmTmp,
  type SeedOutput,
  seedWorkbench,
  startDaemon,
  TEST_TOKEN,
  tmpRoot,
} from "./fixtures/daemon-harness.js"

let root: string
let repo: string
let daemon: DaemonProcess
let seed: SeedOutput
let errors: string[]

test.beforeEach(async ({ page }) => {
  root = tmpRoot("daily")
  repo = join(root, "repo")
  await initGitRepo(repo)
  daemon = await startDaemon({
    homeDir: join(root, "home"),
    port: await freePort(),
    presets: { "claude-code": { scenario: "default" } },
  })
  seed = await seedWorkbench({
    daemonUrl: daemon.url,
    repoPath: repo,
    agents: [{ name: "claude", providerId: "claude-code" }],
  })
  errors = []
  page.on("pageerror", (e) => errors.push(e.message))
  page.on("console", (m) => {
    if (m.type() === "error") errors.push(m.text())
  })
  await page.goto(`${daemon.url}/?token=${TEST_TOKEN}`)
  await expect(page.getByTestId("nav-new-conversation")).toBeVisible()
})
test.afterEach(async ({ page }) => {
  await page.close()
  await daemon?.stop()
  rmTmp(root)
  expect(errors).toEqual([])
})
test("Settings has five pages", async ({ page }) => {
  await page.getByTestId("sidebar-settings-button").click()
  await expect(page.getByTestId(/^nav-settings-/)).toHaveCount(5)
  for (const [key, label] of Object.entries({
    preferences: "General & Appearance",
    "acp-agents": "Agents & Permissions",
    workspaces: "Workspaces & Worktrees",
    plugins: "Plugins & MCP",
    daemon: "System",
  })) {
    const nav = page.getByTestId(`nav-settings-${key}`)
    await expect(nav).toContainText(label)
    await nav.click()
    await expect(page.getByTestId(`settings-${key}-view`)).toBeVisible()
  }
})

test("stage, commit and revert with recoverable safety snapshot", async ({
  page,
}) => {
  const git = (...args: string[]) =>
    execFileSync("git", args, { cwd: repo, encoding: "utf8" }).trim()
  const file = join(repo, "README.md")
  writeFileSync(file, "delivered\n")
  const id = (key: string) => page.getByTestId(key)
  const channel = `nav-channel-${seed.dmChannelIds.claude}`
  await id(channel).click()
  await id("inspector-toggle-button").click()
  await expect(id("inspector-rail-diff")).toHaveAttribute(
    "aria-selected",
    "true",
  )
  await page.getByLabel("Stage README.md", { exact: true }).click()
  await expect(
    page.getByLabel("Unstage README.md", { exact: true }),
  ).toBeVisible()
  expect(git("diff", "--cached", "--name-only")).toBe("README.md")
  await page.getByPlaceholder("Commit message").fill("Deliver daily changes")
  await page.getByRole("button", { name: "Commit", exact: true }).click()
  await expect
    .poll(() => git("log", "-1", "--format=%s"))
    .toBe("Deliver daily changes")
  expect(git("status", "--porcelain")).toBe("")

  // Checkpoint creation is a host service, without a public RPC. Seed
  // through the built writer and artifact repository before rehydrating.
  const { writeCheckpoint } = await import(
    join(REPO_ROOT, "plugins/worktree/dist/checkpoint.js")
  )
  const { openStore } = await import(
    join(REPO_ROOT, "packages/store/dist/index.js")
  )
  const cp = await writeCheckpoint(repo)
  const store = openStore(join(daemon.homeDir, "heph-work.db"))
  try {
    store.artifacts.attach({
      workspaceId: seed.workspaceId,
      threadId: seed.dmThreadIds.claude,
      kind: "git-checkpoint",
      label: cp.checkpointId,
      uri: `git:commit:${cp.commitSha}`,
    })
  } finally {
    store.db.close()
  }
  writeFileSync(file, "recover me\n")
  await page.reload()
  await id(channel).click()
  await id("checkpoint-revert-button").click()
  await id("checkpoint-revert-confirm").click()
  await expect.poll(() => readFileSync(file, "utf8")).toBe("delivered\n")
  const safety = git(
    "for-each-ref",
    "--format=%(refname)",
    "refs/heph-work/checkpoints/cp_pre_revert_*",
  )
  expect(safety).toMatch(/cp_pre_revert_/)
  expect(git("show", `${safety}:README.md`)).toBe("recover me")
})

test("filter files, preview code and mention its path", async ({ page }) => {
  writeFileSync(join(repo, "sample.ts"), "export const uniquePreview = 42")
  await page.getByTestId(`nav-channel-${seed.channel.id}`).click()
  await page.getByTestId("inspector-toggle-button").click()
  await page.getByTestId("inspector-rail-files").click()
  const files = page.getByTestId("inspector-files-panel")
  await expect(files.getByLabel("README.md")).toBeVisible()
  await files.getByPlaceholder("Filter files…").fill("sample")
  await expect(files.getByLabel("README.md")).toHaveCount(0)
  await files.getByLabel("sample.ts").click()
  await expect(files).toContainText("uniquePreview")
  await files.getByLabel("Insert path into chat").click()
  await expect(page.getByTestId("composer-input")).toContainText(/@sample\.ts/)
})

test("import a local transcript and find its thread by message body", async ({
  page,
}) => {
  const dir = join(daemon.homeDir, ".claude/projects/fixture")
  mkdirSync(dir, { recursive: true })
  const body = "Please locate cobaltneedle in the appendix"
  const transcript = [
    ["user", "Draft a report"],
    ["assistant", body],
  ]
    .map(([type, content]) =>
      JSON.stringify({ type, cwd: repo, message: { content } }),
    )
    .join("\n")
  const file = join(dir, "session.jsonl")
  writeFileSync(file, transcript)
  await page.getByTestId("sidebar-import-session").click()
  await expect(page.getByTestId("session-import-modal")).toContainText(
    "Draft a report",
  )
  await page.getByTestId("session-import-action").click()
  await expect(page.getByText(body, { exact: true })).toBeVisible()
  expect(readFileSync(file, "utf8")).toBe(transcript)
  await page.getByTestId(`nav-channel-${seed.channel.id}`).click()
  await expect(page.getByText(body, { exact: true })).toBeHidden()
  await page.getByTestId("header-search-button").click()
  await page.getByTestId("global-search-input").fill("cobaltneedle")
  await page
    .getByTestId("global-search-modal")
    .getByRole("button")
    .filter({ hasText: body })
    .click()
  await expect(page.getByTestId("global-search-modal")).toBeHidden()
  await expect(page.getByText(body, { exact: true })).toBeVisible()
})

test("slash picker inserts a workspace skill", async ({ page }) => {
  const dir = join(repo, ".claude/skills/review-daily")
  mkdirSync(dir, { recursive: true })
  writeFileSync(
    join(dir, "SKILL.md"),
    "---\nname: review-daily\ndescription: Daily review\n---\nReview changes.",
  )
  await page.getByTestId(`nav-channel-${seed.channel.id}`).click()
  const input = page.getByTestId("composer-input")
  await input.fill("/")
  await page
    .getByTestId("slash-menu")
    .getByText(/review-daily/)
    .click()
  await expect(input).toHaveJSProperty("textContent", "/review-daily ")
})
