import { execFileSync } from "node:child_process"
import { readFileSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import type { Page } from "@playwright/test"
import { expect, test } from "./fixtures/wave8.js"

interface Snapshot {
  channels: { id: string; name: string }[]
  threads: {
    id: string
    channelId: string
    worktreeId?: string
    repoPath?: string
  }[]
  worktrees: { id: string; path: string; branch: string; baseRef: string }[]
}

function git(cwd: string, ...args: string[]) {
  return execFileSync("git", args, {
    cwd,
    encoding: "utf8",
    stdio: "pipe",
  }).trim()
}

function rpcResponse(page: Page, method: string) {
  return page.waitForResponse(
    (response) =>
      response.url().endsWith("/api/rpc") &&
      response.request().postDataJSON()?.method === method,
  )
}

const branch = { name: "Branch and worktree" }

test("Start uses the selected base ref and header rename waits for IME confirmation", async ({
  boot,
  page,
}) => {
  const { daemon, repo } = await boot()
  const base = git(repo, "rev-parse", "HEAD")
  git(repo, "branch", "review-base")
  git(repo, "commit", "--allow-empty", "-m", "advance main")
  await page.getByTestId("nav-new-conversation").click()
  await page.getByTestId("start-worktree-toggle").click()
  await page.getByLabel("Base Ref").fill("review-base")
  await page.getByTestId("composer-input").fill("Review baseline")
  await page.getByTestId("composer-send").click()
  await expect(page.getByText("hello from mock")).toBeVisible()
  const snapshot = () => daemon.rpc<Snapshot>("workbench.snapshot")
  const { threads, worktrees } = await snapshot()
  expect(worktrees).toHaveLength(1)
  const [tree] = worktrees
  expect(tree.baseRef).toBe(base)
  expect(git(tree.path, "rev-parse", "HEAD")).toBe(base)
  await expect(page.getByRole("button", branch)).toHaveText(tree.branch)
  const thread = threads.find((th) => th.worktreeId === tree.id)
  expect(thread?.repoPath).toBe(tree.path)
  const channel = async () =>
    (await snapshot()).channels.find((c) => c.id === thread?.channelId)
  const rename = { name: "Rename conversation" }
  const title = page.getByRole("button", rename)
  await title.click()
  const input = page.getByRole("textbox", rename)
  // Drive Chromium's own compositionstart and key events. Filling an input
  // alone would bypass the IME and only exercise ordinary text editing.
  const cdp = await page.context().newCDPSession(page)
  await cdp.send("Input.imeSetComposition", {
    text: "审阅",
    selectionStart: 2,
    selectionEnd: 2,
  })
  await expect(input).toHaveValue("审阅")
  await input.press("Enter")
  await expect(input).toBeFocused()
  expect((await channel())?.name).toBe("Review baseline")
  await cdp.send("Input.insertText", { text: "审阅结果" })
  await cdp.detach()
  await expect(input).toHaveValue("审阅结果")
  await input.press("Enter")
  await expect(title).toHaveText("审阅结果")
  expect((await channel())?.name).toBe("审阅结果")
})

test("inspection and branch creation recover without publishing an unbound sibling", async ({
  boot,
  page,
}) => {
  const { daemon, seed, repo } = await boot()
  git(repo, "switch", "-c", "upstream")
  git(repo, "commit", "--allow-empty", "-m", "remote 1")
  git(repo, "commit", "--allow-empty", "-m", "remote 2")
  git(repo, "switch", "main")
  git(repo, "branch", "--set-upstream-to=upstream")
  git(repo, "commit", "--allow-empty", "-m", "local")
  const head = git(repo, "rev-parse", "HEAD")
  writeFileSync(join(repo, "README.md"), "local only\n")
  git(repo, "config", "status.showUntrackedFiles", "invalid")
  await page.getByTestId(`nav-channel-${seed.dmChannelIds.claude}`).click()
  const trigger = page.getByRole("button", branch)
  await trigger.click()
  const dialog = page.getByRole("dialog", branch)
  const isolate = dialog.getByRole("button", {
    name: "New isolated thread from here",
  })
  await expect(dialog.getByRole("alert")).toContainText("git status")
  await expect(isolate).toBeDisabled()
  git(repo, "config", "--unset", "status.showUntrackedFiles")
  await dialog.getByRole("button", { name: "Retry" }).click()
  await expect(dialog).toContainText(`HEAD · main ${head.slice(0, 8)}`)
  await expect(dialog).toContainText("Base Ref · upstream · Ahead 1 · Behind 2")
  await expect(dialog).toContainText("Modified 1 · Untracked 0")

  // A real ref collision prevents Git creating heph/<id>.
  git(repo, "branch", "heph")
  const snapshot = () => daemon.rpc<Snapshot>("workbench.snapshot")
  const before = await snapshot()
  await isolate.click()
  await expect(page.getByText(/git worktree add .* failed/)).toBeVisible()
  const failed = await snapshot()
  expect(failed.threads).toEqual(before.threads)
  expect(failed.worktrees).toEqual([])
  await expect(trigger).toHaveText("Local")

  git(repo, "branch", "-m", "heph", "moved")
  git(repo, "commit", "--allow-empty", "-m", "advance after inspection")
  await isolate.click()
  await expect(trigger).toContainText("heph/")
  const { threads, worktrees } = await snapshot()
  expect(worktrees).toHaveLength(1)
  expect(threads).toHaveLength(before.threads.length + 1)
  const [tree] = worktrees
  expect(tree.baseRef).toBe(head)
  const siblings = threads.filter(
    (thread) =>
      thread.channelId === seed.dmChannelIds.claude &&
      thread.id !== seed.dmThreadIds.claude,
  )
  expect(siblings).toMatchObject([{ worktreeId: tree.id, repoPath: tree.path }])
  await trigger.click()
  await expect(dialog).toContainText(`Recorded branch · ${tree.branch}`)
  await expect(dialog).toContainText(
    `HEAD · ${tree.branch} ${head.slice(0, 8)}`,
  )
  await expect(dialog).toContainText("Modified 0 · Untracked 0")
  expect(git(tree.path, "rev-parse", "HEAD")).toBe(head)
  expect(git(tree.path, "status", "--porcelain")).toBe("")
  expect(readFileSync(join(repo, "README.md"), "utf8")).toBe("local only\n")
})

test("P0-01 removal lists exact blockers and deleting the thread retains both files", async ({
  boot,
  page,
}) => {
  const { daemon, seed, repo } = await boot()
  const { thread, worktree } = await daemon.rpc<{
    thread: { id: string }
    worktree: { id: string; path: string }
  }>("worktree.isolate", {
    sourceThreadId: seed.dmThreadIds.claude,
    baseRef: git(repo, "rev-parse", "HEAD"),
    title: "Keep these files",
  })
  const tracked = join(worktree.path, "README.md")
  const untracked = join(worktree.path, "draft.txt")
  writeFileSync(tracked, "dirty\n")
  writeFileSync(untracked, "new\n")
  await page.reload()
  const row = page.getByTestId(`nav-thread-${thread.id}`)
  await row.click()
  await page.getByRole("button", branch).click()
  const popover = page.getByRole("dialog", branch)
  await expect(popover).toContainText("Modified 1 · Untracked 1")
  await popover.getByRole("button", { name: "Remove worktree…" }).click()
  const dialog = page.getByRole("dialog", { name: "Remove worktree" })
  const impact = dialog.getByTestId(`worktree-confirm-${worktree.id}`)
  await expect(impact).toContainText(thread.id)
  await expect(impact.getByRole("alert")).toHaveText(
    "Removal blocked · Modified files · Untracked files",
  )
  for (const [label, file] of [
    ["Modified files", "README.md"],
    ["Untracked files", "draft.txt"],
  ]) {
    await impact.getByText(`${label} · 1/1`).click()
    await expect(impact.getByText(file, { exact: true })).toBeVisible()
  }
  await expect(
    dialog.getByRole("button", { name: "Confirm remove" }),
  ).toBeDisabled()
  await dialog.getByRole("button", { name: "Cancel" }).click()
  await page.getByTestId(`thread-more-${thread.id}`).click()
  await page.getByText("Delete thread", { exact: true }).click()
  const deletion = rpcResponse(page, "thread.delete")
  await page
    .getByRole("dialog")
    .getByRole("button", { name: "Delete thread" })
    .click()
  expect(await (await deletion).json()).toMatchObject({
    result: { retainedWorktreeIds: [worktree.id] },
  })
  await expect(page.getByText("Worktrees kept for review · 1")).toBeVisible()
  await expect(row).toHaveCount(0)
  expect(
    await daemon.rpc("worktree.inspectRemoval", { worktreeId: worktree.id }),
  ).toMatchObject({
    threadIds: [],
    dirtyCount: 1,
    untrackedCount: 1,
    unpushedCount: 0,
    modifiedPaths: ["README.md"],
    untrackedPaths: ["draft.txt"],
    blockers: ["dirty", "untracked"],
    canRemove: false,
  })
  expect(readFileSync(tracked, "utf8")).toBe("dirty\n")
  expect(readFileSync(untracked, "utf8")).toBe("new\n")
})

test("P0-02 discard rejects a stale review and refreshes the visible diff", async ({
  boot,
  page,
}) => {
  const { seed, repo } = await boot()
  const file = join(repo, "README.md")
  writeFileSync(file, "revision one\n")
  await page.getByTestId(`nav-channel-${seed.dmChannelIds.claude}`).click()
  const review = rpcResponse(page, "worktree.diff")
  await page.getByTestId("inspector-toggle-button").click()
  if (
    (await page
      .getByTestId("inspector-rail-overview")
      .getAttribute("aria-selected")) === "true"
  )
    await page.getByTestId("inspector-rail-diff").click()
  await page.getByTestId("git-review-all").click()
  const diff = page.getByTestId("diff-drawer")
  await expect(diff.getByText("revision one", { exact: true })).toBeVisible()
  await diff.getByLabel("Discard changes README.md").click()
  const confirm = page.getByRole("dialog", { name: "Discard changes?" })
  await expect(confirm).toContainText("README.md")
  writeFileSync(file, "revision two\n")
  const discard = rpcResponse(page, "worktree.discard")
  await confirm.getByRole("button", { name: "Discard changes" }).click()
  const response = await discard
  const { result } = await (await review).json()
  expect(result.discardReviews).toEqual([
    { path: "README.md", reviewToken: expect.stringMatching(/\S/) },
  ])
  expect(response.request().postDataJSON().params.files).toEqual(
    result.discardReviews,
  )
  expect(await response.json()).toMatchObject({
    result: { ok: false, code: "STALE_REVIEW" },
  })
  await expect(
    page.getByText(/The file changed. Review the refreshed diff/),
  ).toBeVisible()
  await expect(diff.getByText("revision two", { exact: true })).toBeVisible()
  expect(readFileSync(file, "utf8")).toBe("revision two\n")
})
