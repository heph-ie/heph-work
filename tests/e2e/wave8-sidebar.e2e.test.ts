/// <reference lib="dom" />
import { writeFileSync } from "node:fs"
import { join } from "node:path"
import type { Page } from "@playwright/test"
import { controlled, expect, test } from "./fixtures/wave8.js"

const agents = [
  { name: "claude", providerId: "claude-code" },
  { name: "codex", providerId: "codex" },
]

async function choose(page: Page, trigger: string, name: string) {
  await page.getByTestId(trigger).click()
  await page.getByRole("menuitem", { name, exact: true }).click()
}

async function hoverStatus(page: Page, channelId: string, name: string) {
  const row = page.getByTestId(`nav-channel-${channelId}`)
  const mark = row.getByRole("img", { name, exact: true })
  await expect(mark).toBeVisible()
  await row.hover()
  await expect(page.getByTestId(`channel-more-${channelId}`)).toHaveCSS(
    "opacity",
    "1",
  )
  await expect(mark).toBeVisible()
  expect(
    await mark.evaluate((el) => el.checkVisibility({ checkOpacity: true })),
  ).toBe(true)
}

test("an automation surfaces in Active for approval or when pinned", async ({
  boot,
  page,
  root,
}) => {
  const stream = controlled(root)
  const { daemon, seed } = await boot({
    agents,
    presets: { "claude-code": stream.preset, codex: { scenario: "default" } },
  })
  const { id } = await daemon.rpc<{ id: string }>("automations.create", {
    workspaceId: seed.workspaceId,
    name: "Daily audit",
    prompt: "Check the project",
    agentProfileId: seed.agentIds.claude,
    isolation: "shared",
    scheduleKind: "manual",
    enabled: true,
  })
  const { channelId, threadId } = await daemon.rpc<{
    channelId: string
    threadId: string
  }>("automations.runNow", { id })
  expect(await daemon.rpc("thread.list", { channelId })).toMatchObject([
    { id: threadId, origin: { kind: "automation", sourceId: id } },
  ])
  const run = page.getByTestId(`nav-channel-${channelId}`)
  const filter = (name: string) => choose(page, "sidebar-filter", name)
  const filterButton = page.getByTestId("sidebar-filter")
  await expect(filterButton).toHaveText("Active")
  await expect(run).toHaveCount(0)
  await filter("Runs")
  await hoverStatus(page, channelId, "Running")
  await filter("Active")
  await expect(run).toHaveCount(0)

  // A second writer waits on the shared checkout until the automation ends.
  const dm = seed.dmChannelIds.codex
  await page.getByTestId(`nav-channel-${dm}`).click()
  await page.getByTestId("composer-input").fill("Check the same checkout")
  await page.getByTestId("composer-send").click()
  await hoverStatus(page, dm, "Waiting")
  stream.permission()
  await hoverStatus(page, channelId, "Needs you")
  await expect(filterButton).toHaveText("Active")
  await expect(run).toHaveAttribute("data-active", "false")
  await filter("Needs you")
  await expect(page.getByTestId(/^nav-channel-/)).toHaveText([
    "[Auto] Daily audit",
  ])
  await filter("Active")
  await page.getByTestId("nav-needs-you").click()
  await page.getByTestId("needs-you-approve").click()
  await expect(run).toHaveCount(0)
  await page.getByTestId(`nav-channel-${dm}`).click()
  await expect(page.getByText("hello from mock")).toBeVisible()

  await filter("Runs")
  await choose(page, `channel-more-${channelId}`, "Pin")
  await filter("Active")
  await expect(run).toBeVisible()
  await choose(page, `channel-more-${channelId}`, "Unpin")
  await expect(run).toHaveCount(0)
})

test("pin and archive preserve recent order, bulk undo restores finished conversations", async ({
  page,
  boot,
}) => {
  const { daemon, seed } = await boot({
    agents,
    presets: {
      "claude-code": { scenario: "default" },
      codex: { scenario: "default" },
    },
  })
  await page.getByTestId(`nav-channel-${seed.channel.id}`).click()
  for (const threadId of [
    seed.dmThreadIds.claude,
    seed.dmThreadIds.codex,
    seed.channel.threadId,
  ]) {
    await daemon.rpc("channels.postHumanMessage", { threadId, body: "Report" })
  }
  const rows = page.getByTestId(/^nav-channel-/)
  const recent = ["build", "dm:codex", "dm:claude"]
  const menu = `channel-more-${seed.dmChannelIds.claude}`
  await expect(rows).toHaveText(recent)
  await choose(page, menu, "Pin")
  await expect(rows).toHaveText(["dm:claude", "build", "dm:codex"])
  await choose(page, menu, "Unpin")
  await expect(rows).toHaveText(recent)
  await choose(page, menu, "Archive")
  await expect(rows).toHaveText(["build", "dm:codex"])
  await choose(page, "sidebar-filter", "Archived")
  await expect(rows).toHaveText(["dm:claude"])
  await choose(page, menu, "Unarchive")
  await expect(rows).toHaveCount(0)
  await choose(page, "sidebar-filter", "Active")
  await expect(rows).toHaveText(recent)

  await choose(page, `project-more-${seed.workspaceId}`, "Archive finished")
  const dialog = page.getByRole("dialog")
  await expect(dialog).toContainText("Archive finished (2)")
  await dialog.getByRole("button", { name: "Archive" }).click()
  await expect(rows).toHaveText(["build"])
  await page.getByRole("button", { name: "Undo" }).click()
  await expect(rows).toHaveText(recent)
})

test("pinning and archiving a sibling affect only that thread", async ({
  page,
  boot,
}) => {
  const { daemon, seed } = await boot()
  const channelId = seed.dmChannelIds.claude
  const create = async (title: string) => {
    const { id } = await daemon.rpc<{ id: string }>("thread.create", {
      workspaceId: seed.workspaceId,
      channelId,
      title,
    })
    await daemon.rpc("channels.postHumanMessage", { threadId: id, body: title })
    return id
  }
  const first = await create("First pass")
  await create("Second pass")
  const root = page.getByTestId(`nav-channel-${channelId}`)
  const siblings = page.getByTestId(/^nav-thread-/)
  const recent = [/Second pass/, /First pass/]
  const menu = `thread-more-${first}`
  await expect(siblings).toHaveText(recent)
  await choose(page, menu, "Pin")
  await expect(siblings).toHaveText([/First pass/, /Second pass/])
  await page.reload()
  await expect(siblings).toHaveText([/First pass/, /Second pass/])
  await choose(page, menu, "Unpin")
  await expect(siblings).toHaveText(recent)
  await choose(page, menu, "Archive")
  await expect(siblings).toHaveText([/Second pass/])
  await expect(root).toBeVisible()
  await choose(page, "sidebar-filter", "Archived")
  await expect(root).toHaveCount(0)
  await expect(siblings).toHaveText([/First pass/])
  await choose(page, menu, "Unarchive")
  await expect(siblings).toHaveCount(0)
  await choose(page, "sidebar-filter", "Active")
  await expect(root).toBeVisible()
  await expect(siblings).toHaveText(recent)
})

test("only an isolated thread shows a branch and a continuous diff during streaming", async ({
  page,
  root,
  boot,
}) => {
  const stream = controlled(root)
  const { daemon, seed, repo } = await boot({
    presets: { "claude-code": stream.preset },
  })
  const sourceThreadId = seed.dmThreadIds.claude
  const { headSha } = await daemon.rpc<{ headSha: string }>(
    "worktree.inspect",
    {
      workspaceId: seed.workspaceId,
      threadId: sourceThreadId,
    },
  )
  const { thread, worktree } = await daemon.rpc<{
    thread: { id: string }
    worktree: { branch: string; path: string }
  }>("worktree.isolate", {
    sourceThreadId,
    baseRef: headSha,
    title: "Diff audit",
  })
  const file = join(worktree.path, "README.md")
  writeFileSync(file, "one\ntwo\n")
  writeFileSync(join(repo, "README.md"), "shared\n")
  await page.reload()
  const shared = page.getByTestId(`nav-channel-${seed.dmChannelIds.claude}`)
  const isolated = page.getByTestId(`nav-thread-${thread.id}`)
  const icon = isolated.locator("svg.lucide-git-branch")
  await expect(icon).toHaveAttribute("aria-label", worktree.branch)
  await expect(icon).toBeVisible()
  expect((await icon.boundingBox())?.width).toBeLessThan(14)
  await expect(shared.locator("svg.lucide-git-branch")).toHaveCount(0)
  await isolated.click()
  await page.getByTestId("composer-input").click()
  await page.getByTestId("composer-input").fill("Inspect this checkout")
  const row = isolated.locator("..")
  await expect(row.getByText("+2 -1", { exact: true })).toBeVisible()
  await expect(shared.locator("..")).not.toContainText(/\+\d+ -\d+/)

  // Check both DOM commits and painted frames across a real Git refresh.
  const monitor = await row.evaluateHandle((el) => {
    let frames = 0
    let blanks = 0
    const check = () => {
      const badge = el.querySelector(".font-mono")
      if (
        !badge?.checkVisibility({
          checkOpacity: true,
          checkVisibilityCSS: true,
        }) ||
        !/^\+[23] -1$/.test(badge.textContent ?? "")
      )
        blanks++
    }
    const observer = new MutationObserver(check)
    observer.observe(el, {
      subtree: true,
      characterData: true,
      childList: true,
      attributes: true,
    })
    let frame = requestAnimationFrame(sample)
    function sample() {
      frames++
      check()
      frame = requestAnimationFrame(sample)
    }
    return () => {
      observer.disconnect()
      cancelAnimationFrame(frame)
      return { frames, blanks }
    }
  })
  writeFileSync(file, "one\ntwo\nthree\n")
  await page.getByTestId("composer-send").click()
  await expect(page.getByText("working", { exact: true })).toBeVisible()
  stream.chunk(" first")
  await expect(page.getByText("working first")).toBeVisible()
  await expect(row.getByText("+3 -1", { exact: true })).toBeVisible()
  stream.chunk(" second")
  await expect(page.getByText("working first second")).toBeVisible()
  const running = isolated.getByRole("img", { name: "Running" })
  await expect(running).toBeVisible()
  stream.finish()
  await expect(running).toHaveCount(0)
  const { frames, blanks } = await monitor.evaluate((stop) => stop())
  expect(frames).toBeGreaterThan(1)
  expect(blanks).toBe(0)
  await expect(shared.locator("..")).not.toContainText(/\+\d+ -\d+/)
})
