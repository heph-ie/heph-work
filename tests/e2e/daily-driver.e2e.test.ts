import { execFileSync } from "node:child_process"
import { createHash } from "node:crypto"
import {
  mkdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  writeFileSync,
} from "node:fs"
import { join } from "node:path"
import { test as base, expect } from "@playwright/test"
import { seedLocalSessions } from "../session-fixtures.js"
import {
  type DaemonProcess,
  freePort,
  initGitRepo,
  REPO_ROOT,
  rmTmp,
  rpcCall,
  type SeedOutput,
  seedWorkbench,
  startDaemon,
  TEST_TOKEN,
  tmpRoot,
} from "./fixtures/daemon-harness.js"

const test = base.extend<{ profile: "web" | "desktop" }>({
  profile: ["web", { option: true }],
})

let root: string
let repo: string
let daemon: DaemonProcess
let seed: SeedOutput
let errors: string[]

test.beforeEach(async ({ page, profile }) => {
  root = tmpRoot("daily")
  repo = join(root, "repo")
  await initGitRepo(repo)
  daemon = await startDaemon({
    profile,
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
test("Settings has six pages", async ({ page }) => {
  await page.getByTestId("sidebar-settings-button").click()
  await expect(page.getByTestId(/^nav-settings-/)).toHaveCount(6)
  for (const [key, label] of Object.entries({
    preferences: "Preferences",
    agents: "Agent Profiles",
    "acp-agents": "CLI Engines",
    workspaces: "Projects & Worktrees",
    plugins: "Plugins & MCP",
    daemon: "System",
  })) {
    const nav = page.getByTestId(`nav-settings-${key}`)
    await expect(nav).toContainText(label)
    await nav.click()
    await expect(nav).toHaveAttribute("aria-current", "page")
    await expect(page.getByTestId(`settings-${key}-view`)).toBeVisible()
  }
})

test("branch isolation opens a bound sibling at the inspected commit and survives reload", async ({
  page,
}) => {
  await page.getByTestId("sidebar-settings-button").click()
  await page.getByTestId("nav-settings-workspaces").click()
  const prefix = page.getByRole("textbox", { name: "Default branch prefix" })
  await expect(prefix).toHaveValue("heph/")
  await prefix.fill("feat")
  await prefix.press("Enter")
  await expect
    .poll(() => rpcCall(daemon.url, "settings.get"))
    .toMatchObject({ worktreeBranchPrefix: "feat/" })
  await page.getByTestId("sidebar-back-button").click()
  const head = execFileSync("git", ["rev-parse", "HEAD"], {
    cwd: repo,
    encoding: "utf8",
  }).trim()
  const channelId = seed.dmChannelIds.claude
  await page.getByTestId(`nav-channel-${channelId}`).click()
  const branch = page.getByRole("button", { name: "Branch and worktree" })
  await branch.click()
  const popover = page.getByRole("dialog", { name: "Branch and worktree" })
  await expect(popover).toContainText(head.slice(0, 8))
  await popover
    .getByRole("button", { name: "New isolated thread from here" })
    .click()
  await expect(branch).toContainText("feat/")
  const { threads, worktrees } = await rpcCall<{
    threads: {
      id: string
      channelId: string
      worktreeId?: string
      repoPath?: string
    }[]
    worktrees: { id: string; path: string; branch: string; baseRef: string }[]
  }>(daemon.url, "workbench.snapshot")
  const siblings = threads.filter(
    (thread) =>
      thread.channelId === channelId && thread.id !== seed.dmThreadIds.claude,
  )
  expect(siblings).toHaveLength(1)
  expect(worktrees).toHaveLength(1)
  const [tree] = worktrees
  const hash = createHash("sha256")
    .update(realpathSync(repo))
    .digest("hex")
    .slice(0, 12)
  expect(tree.path).toBe(
    join(
      realpathSync(daemon.homeDir),
      "worktrees",
      `repo-${hash}`,
      siblings[0].id,
    ),
  )
  expect(tree.branch).toBe(`feat/${siblings[0].id}`)
  expect(tree.baseRef).toBe(head)
  expect(siblings[0]).toMatchObject({
    worktreeId: tree.id,
    repoPath: tree.path,
  })
  await page.reload()
  await page.getByTestId(`nav-thread-${siblings[0].id}`).click()
  await expect(branch).toContainText(tree.branch)
  await branch.click()
  await expect(popover).toContainText(tree.path)
  await expect(popover).toContainText(head.slice(0, 8))
})

test("review, discard and revert with recoverable safety snapshot", async ({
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
  if (
    (await page
      .getByTestId("inspector-rail-overview")
      .getAttribute("aria-selected")) === "true"
  )
    await page.getByTestId("inspector-rail-diff").click()
  await expect(id("inspector-rail-diff")).toHaveAttribute(
    "aria-selected",
    "true",
  )
  const inspector = id("diff-inspector")
  await expect(inspector.getByLabel("AI Generate Commit Message")).toBeEnabled()
  await inspector.getByTitle("README.md", { exact: true }).click()
  await expect(id("git-document")).toContainText("README.md")
  await expect(id("diff-drawer").locator("pre[data-diff]")).toHaveAttribute(
    "data-overflow",
    "wrap",
  )
  await id("git-overview").click()
  await page.getByTestId("git-review-all").click()
  const review = id("diff-drawer")
  await expect(review).toContainText("README.md")
  const addition = review.getByText("delivered", { exact: true })
  await expect(addition).toBeVisible()
  const diff = review.locator("pre[data-diff]")
  for (const theme of ["dark", "light"]) {
    await page.evaluate((mode) => {
      document.documentElement.dataset.theme = mode
    }, theme)
    await expect(review.locator("diffs-container")).toHaveCSS(
      "color-scheme",
      theme,
    )
  }
  await id("diff-layout-split").click()
  await expect(diff).toHaveAttribute("data-diff-type", "split")
  await id("diff-wrap-toggle").click()
  await expect(diff).toHaveAttribute("data-overflow", "wrap")
  await id("diff-layout-unified").click()
  await expect(diff).toHaveAttribute("data-diff-type", "single")
  await review
    .locator('[data-column-number][data-line-type="change-addition"]')
    .click()
  const comment = review.getByPlaceholder("What should the agent change?")
  await comment.fill("Clarify the delivery date")
  await comment.press("Enter")
  await expect(review).toContainText("Clarify the delivery date")
  await expect(review.getByRole("button", { name: "Send 1" })).toBeVisible()
  await review
    .getByRole("button", { name: "Insert batch into composer" })
    .click()
  await expect(
    page.getByRole("button", { name: "Preview context Diff review" }),
  ).toBeVisible()
  await review.getByLabel("Open in Files README.md").click()
  await expect(id("inspector-files-panel")).toContainText("delivered")
  await id("inspector-rail-diff").click()
  await id("git-review-all").click()
  await review.getByLabel("Discard changes README.md").click()
  await page
    .getByRole("dialog")
    .getByRole("button", { name: "Discard changes" })
    .click()
  await expect(review).toContainText("Working tree is clean")
  expect(git("status", "--porcelain")).toBe("")

  writeFileSync(file, "delivered\n")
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
  await id("inspector-toggle-button").click()
  await id("checkpoint-revert-button").click()
  await page
    .getByRole("dialog")
    .getByRole("button", { name: "Revert checkpoint" })
    .click()
  await expect.poll(() => readFileSync(file, "utf8")).toBe("delivered\n")
  const safety = git(
    "for-each-ref",
    "--format=%(refname)",
    "refs/heph-work/checkpoints/cp_pre_revert_*",
  )
  expect(safety).toMatch(/cp_pre_revert_/)
  expect(git("show", `${safety}:README.md`)).toBe("recover me")
})

test.describe("desktop", () => {
  test.use({ profile: "desktop" })

  test("import a local transcript and find its thread by message body", async ({
    page,
  }) => {
    const { file, body, transcript } = seedLocalSessions(daemon.homeDir, repo)
    const modal = page.getByTestId("session-import-modal")
    const openImport = async () => {
      await page.getByTestId(`project-more-${seed.workspaceId}`).click()
      await page.getByText("Import local sessions…", { exact: true }).click()
      await expect(modal).toBeVisible()
    }
    await openImport()
    const otherTitles = ["Codex notes", "OpenCode notes", "Antigravity notes"]
    for (const title of ["Draft a report", ...otherTitles])
      await expect(modal.getByText(title, { exact: true })).toBeVisible()
    await expect(modal.getByText("Sibling decoy")).toHaveCount(0)
    const row = modal
      .locator(".session-import-row")
      .filter({ hasText: "Draft a report" })
    await row.getByTestId("session-import-action").click()
    await expect(modal).toBeHidden()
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
    // Lose the plugin cache between imports while retaining the daemon DB.
    renameSync(
      join(daemon.homeDir, "plugin-data", "heph.session-import"),
      join(root, "old-import-cache"),
    )
    await expect(
      daemon.rpc("sessionImport.importSelected", {
        workspaceId: seed.workspaceId,
        items: [
          { source: "claude", locator: file, externalSessionId: "claude-id" },
        ],
      }),
    ).resolves.toMatchObject({ imported: [], skipped: 1, failed: [] })
    await openImport()
    await expect(row.getByText("Imported", { exact: true })).toBeVisible()
    for (const name of otherTitles)
      await modal.getByRole("checkbox", { name, exact: true }).check()
    await page.getByTestId("session-import-batch").click()
    await expect(modal).toBeHidden()
    await openImport()
    await expect(modal.getByText("Imported", { exact: true })).toHaveCount(4)
  })

  test("Files lists external applications", async ({ page }) => {
    await page.getByTestId(`nav-channel-${seed.channel.id}`).click()
    await page.getByTestId("inspector-toggle-button").click()
    await page.getByTestId("inspector-rail-files").click()
    const files = page.getByTestId("inspector-files-panel")
    const openIn = files.getByTestId("files-open-in-menu")
    await expect(openIn).toBeVisible()
    await openIn.click()
    await expect(
      page.getByRole("menuitem", { name: /^(Finder|Explorer|Files)$/ }),
    ).toBeVisible()
    if (process.platform === "darwin") {
      await expect(
        page.getByRole("menuitem", { name: "Terminal", exact: true }),
      ).toBeVisible()
    }
  })
})

test("web project menu omits local session import", async ({ page }) => {
  await page.getByTestId(`project-more-${seed.workspaceId}`).click()
  await expect(page.getByText("Rename project", { exact: true })).toBeVisible()
  await expect(
    page.getByText("Import local sessions…", { exact: true }),
  ).toHaveCount(0)
})

test("filter files, preview code and mention its path", async ({ page }) => {
  mkdirSync(join(repo, "src"))
  writeFileSync(
    join(repo, "src", "sample.ts"),
    "export const uniquePreview = 42",
  )
  await page.getByTestId(`nav-channel-${seed.channel.id}`).click()
  await page.getByTestId("inspector-toggle-button").click()
  await page.getByTestId("inspector-rail-files").click()
  const files = page.getByTestId("inspector-files-panel")
  await expect(files.getByLabel("README.md")).toBeVisible()
  await expect(files.getByTestId("files-open-in-menu")).toHaveCount(0)
  const folder = files.getByRole("treeitem", { name: "src", exact: true })
  const child = files.getByRole("treeitem", { name: "src/sample.ts" })
  await expect(child).toHaveCount(0)
  await folder.click()
  await expect(child).toBeVisible()
  await files.getByPlaceholder("Filter files…").fill("sample")
  await expect(files.getByLabel("README.md")).toHaveCount(0)
  await files.getByLabel("src/sample.ts", { exact: true }).click()
  await expect(files).toContainText("uniquePreview")
  await files.getByTestId("files-tab-tree").click()
  await files.getByPlaceholder("Filter files…").clear()
  await expect(child).toBeVisible()
  await files.getByLabel("README.md").click()
  await expect(files.getByTestId("files-tab-item")).toHaveCount(2)
  await page.getByTestId("inspector-rail-diff").click()
  await page.getByTestId("inspector-rail-files").click()
  await files
    .getByTestId("files-tab-item")
    .filter({ hasText: "sample.ts" })
    .click()
  await expect(files).toContainText("uniquePreview")
  await files.getByLabel("Insert path into chat").click()
  await expect(page.getByTestId("composer-input")).toContainText(
    /@src\/sample\.ts/,
  )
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
