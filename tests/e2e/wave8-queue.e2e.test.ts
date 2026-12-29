import { existsSync, readFileSync } from "node:fs"
import { join } from "node:path"
import type { Page } from "@playwright/test"
import type { DaemonProcess } from "./fixtures/daemon-harness.js"
import { controlled, expect, test } from "./fixtures/wave8.js"

async function startTurn(page: Page, channelId: string) {
  await page.getByTestId(`nav-channel-${channelId}`).click()
  const input = page.getByTestId("composer-input")
  const send = page.getByTestId("composer-send")
  const stop = page.getByTestId("composer-stop")
  const queue = page.getByRole("region", { name: "Queue" })
  await input.fill("Review the project")
  await send.click()
  return { input, send, stop, queue }
}

async function statuses(daemon: DaemonProcess, threadId: string) {
  const turns = await daemon.rpc<{ status: string }[]>("turn.listByThread", {
    threadId,
  })
  return turns.map((turn) => turn.status)
}

// Match the actual request, excluding any quoted room history.
function requests(file: string) {
  return readFileSync(file, "utf8")
    .trim()
    .split("\n")
    .map((line) => {
      const text: string = JSON.parse(line)
      return text.match(/Human message \[#\d+\]:\n([^\n]+)/)?.[1]
    })
}

test("queue edits, withdrawal and drain keep the composer usable during a turn", async ({
  page,
  boot,
  root,
}) => {
  const stream = controlled(root)
  const { daemon, seed } = await boot({
    presets: { "claude-code": stream.preset },
  })
  const { input, send, stop, queue } = await startTurn(
    page,
    seed.dmChannelIds.claude,
  )
  await expect(page.getByText("working", { exact: true })).toBeVisible()
  await input.fill("Check the docs")
  await expect(stop).toBeVisible()
  await expect(send).toHaveAccessibleName("Queue")
  await send.click()
  await expect(queue).toContainText("Check the docs")
  const edit = queue.getByRole("button", { name: "Edit queued message" })
  const editor = page.getByRole("textbox", { name: "Edit queued message" })
  await edit.click()
  await editor.fill("Scratch edit")
  await queue.getByRole("button", { name: "Cancel" }).click()
  await expect(queue).toContainText("Check the docs")
  await edit.click()
  await editor.fill("Check the tests")
  await queue.getByRole("button", { name: "Save" }).click()
  await expect(queue).toContainText("Check the tests")

  await input.fill("Withdraw this")
  await input.press("Enter")
  await expect(queue).toContainText("Withdraw this")
  await queue.getByRole("button", { name: "Withdraw" }).last().click()
  await expect(queue).not.toContainText("Withdraw this")
  await expect(editor).toHaveCount(0)
  await edit.click()
  await expect(editor).toHaveValue("Check the tests")
  await editor.fill("Unfinished revision")
  stream.finish()
  await expect(queue).toHaveCount(0)
  await expect(editor).toHaveCount(0)
  await expect(input).toHaveText("Unfinished revision")
  await expect
    .poll(() => statuses(daemon, seed.dmThreadIds.claude))
    .toEqual(["completed", "completed"])
  expect(requests(stream.promptLog)).toEqual([
    "Review the project",
    "Check the tests",
  ])
})

test("Stop pauses the queue and expires an unread note, Requeue and Resume preserve order", async ({
  page,
  boot,
  root,
}) => {
  const stream = controlled(root)
  const { daemon, seed } = await boot({
    presets: { "claude-code": stream.preset },
  })
  const { input, send, stop, queue } = await startTurn(
    page,
    seed.dmChannelIds.claude,
  )
  await expect(page.getByText("working", { exact: true })).toBeVisible()
  await input.fill("Add a test")
  await input.press("Enter")
  await expect(queue).toContainText("Add a test")
  await input.fill("Run the suite")
  await page.getByRole("combobox", { name: "Delivery" }).click()
  await page.getByRole("option", { name: /Send note/ }).click()
  await expect(send).toHaveAccessibleName("Send note")
  await send.click()
  await expect(queue).toContainText("Waiting for agent")
  await expect(queue).toContainText("Run the suite")
  // A hover-paused receipt must not trap the pointer over Stop.
  await expect(page.getByTestId("toaster")).toContainText("Waiting for agent")
  expect(
    await stop.evaluate((button) => {
      const { x, y, width, height } = button.getBoundingClientRect()
      return button.contains(
        button.ownerDocument.elementFromPoint(x + width / 2, y + height / 2),
      )
    }),
  ).toBe(true)
  await stop.click()
  await expect(stop).toHaveCount(0)
  await expect(queue).toContainText("Queue paused")
  await expect(queue).toContainText("Expired unread")
  await page.reload()
  await page.getByTestId(`nav-channel-${seed.dmChannelIds.claude}`).click()
  await expect(queue).toContainText("Queue paused")
  await expect(queue).toContainText("Expired unread")
  await queue.getByRole("button", { name: "Requeue" }).click()
  await expect(queue.getByRole("button", { name: "Withdraw" })).toHaveCount(2)
  await expect(queue).toContainText("Queue paused")
  expect(requests(stream.promptLog)).toEqual(["Review the project"])
  await queue.getByRole("button", { name: "Resume" }).click()
  await expect(queue).toHaveCount(0)
  await expect
    .poll(() => statuses(daemon, seed.dmThreadIds.claude))
    .toEqual(["cancelled", "completed", "completed"])
  expect(requests(stream.promptLog)).toEqual([
    "Review the project",
    "Add a test",
    "Run the suite",
  ])
})

test("Stop releases a completed turn's background hold and lets the next writer proceed", async ({
  page,
  boot,
  root,
}) => {
  const log = join(root, "second-writer.jsonl")
  const { daemon, seed } = await boot({
    agents: [
      { name: "claude", providerId: "claude-code" },
      { name: "writer", providerId: "codex" },
    ],
    presets: {
      "claude-code": { scenario: "background" },
      codex: { scenario: "default", args: ["--prompt-log", log] },
    },
  })
  const { stop } = await startTurn(page, seed.dmChannelIds.claude)
  const background = page.getByRole("button", {
    name: /Reply complete.*1 background task/,
  })
  await background.click()
  await expect(page.getByText("Provider background · claude × 1")).toBeVisible()
  await expect
    .poll(() => statuses(daemon, seed.dmThreadIds.claude))
    .toEqual(["completed"])
  await expect(daemon.rpc("acp.listActiveHolds")).resolves.toMatchObject([
    {
      threadId: seed.dmThreadIds.claude,
      agentProfileId: seed.agentIds.claude,
      backgroundTaskCount: 1,
    },
  ])

  // The second writer shares this path. Its turn starts before lock acquisition.
  await startTurn(page, seed.dmChannelIds.writer)
  await expect
    .poll(() => statuses(daemon, seed.dmThreadIds.writer))
    .toEqual(["running"])
  await page.getByTestId(`nav-channel-${seed.dmChannelIds.claude}`).click()
  await expect(background).toBeVisible()
  await expect(
    page
      .getByTestId(`nav-channel-${seed.dmChannelIds.writer}`)
      .getByRole("img", { name: "Waiting" }),
  ).toBeVisible()
  expect(existsSync(log)).toBe(false)
  await stop.click()
  await expect(background).toHaveCount(0)
  await expect(stop).toHaveCount(0)
  await expect(daemon.rpc("acp.listActiveHolds")).resolves.toEqual([])
  await expect
    .poll(() => statuses(daemon, seed.dmThreadIds.writer))
    .toEqual(["completed"])
  expect(requests(log)).toEqual(["Review the project"])
})
