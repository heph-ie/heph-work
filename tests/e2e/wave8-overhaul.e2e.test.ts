import type { Page } from "@playwright/test"
import { type Boot, controlled, expect, test } from "./fixtures/wave8.js"

async function streamTurn(boot: Boot, root: string, page: Page) {
  const stream = controlled(root)
  const { seed, daemon } = await boot({
    presets: { "claude-code": stream.preset },
  })
  const channel = page.getByTestId(`nav-channel-${seed.dmChannelIds.claude}`)
  await channel.click()
  await page.getByTestId("composer-input").fill("Check the implementation")
  await page.getByTestId("composer-send").click()
  await expect(page.getByText("working", { exact: true })).toBeVisible()
  return { stream, daemon, seed, channel }
}

test("WorkLog groups exploration, exposes edits and failures, and freezes elapsed time for approval", async ({
  page,
  boot,
  root,
}) => {
  await page.clock.install()
  const { stream } = await streamTurn(boot, root, page)
  function tool(toolCallId: string, title: string, fields: object) {
    stream.update({
      sessionUpdate: "tool_call",
      status: "completed",
      toolCallId,
      title,
      ...fields,
    })
  }
  tool("read1", "Read", { rawInput: { path: "README.md" } })
  tool("read2", "Read", { rawInput: { path: "notes.md" } })
  tool("grep", "Grep", {
    rawInput: { pattern: "function" },
    rawOutput: { hits: 2 },
  })
  tool("glob", "Glob", { rawInput: { glob: "*.ts" }, rawOutput: { hits: 4 } })
  tool("docs", "WebFetch", { rawInput: { url: "https://docs.example/start" } })
  tool("api", "WebFetch", { rawInput: { url: "https://docs.example/api" } })
  tool("missing", "Read", {
    rawInput: { path: "missing.md" },
    status: "in_progress",
  })
  stream.update({
    sessionUpdate: "tool_call_update",
    toolCallId: "missing",
    status: "failed",
    rawOutput: { error: "File not found" },
  })
  tool("edit", "Edit", {
    content: [
      {
        type: "diff",
        path: "README.md",
        oldText: "old\n",
        newText: "new\nnotes\n",
      },
    ],
  })
  tool("shell", "Bash", {
    kind: "execute",
    rawInput: { command: "pnpm test --filter core" },
    rawOutput: { exitCode: 0, stdout: "Checked 4 modules" },
  })
  tool("mcp", "mcp__docs__search", {
    rawInput: { query: "delivery", token: "private-value" },
    rawOutput: { title: "Delivery guide" },
  })
  tool("custom", "ReviewSummary", { rawOutput: "No remaining issues" })
  stream.update({
    sessionUpdate: "agent_thought_chunk",
    content: { type: "text", text: "Confirming the last step" },
  })

  const row = (id: string) => page.getByTestId(`tool-trace-item-${id}`)
  const explore = page.getByRole("button", {
    name: /Read 2 files · Searched 2 times · 6 matches · Fetched 2 pages/,
  })
  await expect(explore).toHaveAttribute("aria-expanded", "false")
  await expect(row("read1")).toHaveCount(0)
  await expect(row("missing")).toBeVisible()
  await expect(row("missing")).toContainText("Failed · File not found")
  await row("missing").getByRole("button").click()
  await expect(row("missing").locator("code")).toHaveText("missing")
  await explore.click()
  for (const [summary, first, second] of [
    ["Read 2 files", "read1", "read2"],
    ["Searched 2 times · 6 matches", "grep", "glob"],
    ["Fetched 2 pages", "docs", "api"],
  ]) {
    const group = page.locator("details").filter({ hasText: summary })
    await expect(group.getByTestId(/^tool-trace-item-/)).toHaveCount(2)
    await expect(row(first)).toBeHidden()
    await group.locator("summary").click()
    await expect(row(first)).toBeVisible()
    await expect(row(second)).toBeVisible()
  }
  await expect(row("grep")).toContainText("function")
  await expect(row("glob")).toContainText("*.ts")
  await expect(row("api")).toContainText("https://docs.example/api")
  const edit = row("edit")
  await edit.getByRole("button", { name: /Edit.*README.md.*\+2 −1/ }).click()
  await expect(edit.locator("pre")).toHaveText("-old\n+new\n+notes")
  const state = page.getByTestId("thinking-state")
  await state.getByRole("button").click()
  await expect(page.getByText("Confirming the last step")).toBeVisible()
  await row("shell")
    .getByRole("button", { name: /pnpm test.*Exit 0/ })
    .click()
  await expect(row("shell")).toContainText("pnpm test --filter core")
  await expect(row("shell")).toContainText("Checked 4 modules")
  await row("mcp")
    .getByRole("button", { name: /docs · search/ })
    .click()
  await expect(row("mcp")).toContainText("Delivery guide")
  await expect(row("mcp")).not.toContainText("private-value")
  await row("custom").getByRole("button").click()
  await expect(row("custom")).toContainText("No remaining issues")

  // Step across several timer ticks without making the daemon wait in real time.
  const elapsed = state.getByTestId("thinking-elapsed")
  await page.clock.fastForward(3000)
  await expect(elapsed).toHaveText(/^[1-9]\d*s$/)
  const ticking = Number.parseInt(await elapsed.innerText(), 10)
  stream.permission()
  await expect(state).toContainText("Waiting for your input")
  const frozen = await elapsed.innerText()
  expect(Number.parseInt(frozen, 10)).toBeGreaterThanOrEqual(ticking)
  await page.clock.fastForward(5000)
  await expect(elapsed).toHaveText(frozen)
  await page.getByTestId("approval-approve").click()
  await expect(page.getByText(/permission:allow/)).toBeVisible()
  await expect(state).toHaveCount(0)
  await expect(row("missing")).toContainText("Failed · File not found")
})

test("wheel detaches a live stream, counts new replies and restores a daemon-scoped reading position", async ({
  page,
  boot,
  root,
}) => {
  const { stream, daemon, seed, channel } = await streamTurn(boot, root, page)
  const threadId = seed.dmThreadIds.claude
  stream.chunk(
    Array.from({ length: 64 }, (_, i) => `\n\nSection ${i}`).join(""),
  )
  const viewport = page.locator("main .overflow-y-auto").filter({
    has: page.locator("[data-stream-width]"),
  })
  const distance = () =>
    viewport.evaluate((el) => el.scrollHeight - el.scrollTop - el.clientHeight)
  const jump = page.getByTestId("jump-to-bottom")
  await expect(page.getByText("Section 63", { exact: true })).toBeInViewport()
  await page.evaluate(() => document.fonts.ready)
  await expect.poll(distance).toBeLessThanOrEqual(1)
  await viewport.hover()
  await page.mouse.wheel(0, -580)
  await expect(jump).toBeInViewport()
  await expect.poll(distance).toBeGreaterThan(500)
  const reply = page
    .locator("[data-entry-key]")
    .filter({ hasText: "Section 63" })
  const top = () => reply.evaluate((el) => el.getBoundingClientRect().top)
  const reading = await top()
  const stayedPut = () =>
    expect
      .poll(async () => Math.abs((await top()) - reading))
      .toBeLessThanOrEqual(1)

  stream.chunk("\n\nEnd of the report")
  await expect(page.getByText("End of the report")).toBeAttached()
  await expect(jump).toHaveText("New activity")
  await stayedPut()
  stream.finish()
  await expect(page.getByTestId("composer-stop")).toHaveCount(0)
  const followUp = (body: string) =>
    daemon.rpc("channels.postHumanMessage", { threadId, body })
  for (const [body, count] of [
    ["Next steps", "1 new reply"],
    ["More detail", "2 new replies"],
  ]) {
    await followUp(body)
    await expect(jump).toHaveText(count)
    await stayedPut()
  }
  const key = `heph.stream.v1.${JSON.stringify([daemon.url, seed.workspaceId, threadId])}`
  const saved = () => page.evaluate((k) => localStorage.getItem(k), key)
  const entryId = await reply.getAttribute("data-entry-key")
  await page.reload()
  await channel.click()
  await expect(jump).toBeInViewport()
  await stayedPut()
  expect(JSON.parse((await saved()) ?? "null")).toMatchObject({
    entryId,
    following: false,
  })
  // A restored viewport stays detached until an explicit jump.
  await followUp("After reload")
  await expect(jump).toHaveText("1 new reply")
  await stayedPut()
  await jump.click()
  await expect(jump).toHaveCount(0)
  await expect.poll(distance).toBeLessThanOrEqual(1)
  expect(await saved()).toBeNull()
  await followUp("After reattaching")
  const replies = page.getByText("hello from mock", { exact: true })
  await expect(replies).toHaveCount(4)
  await expect(replies.last()).toBeInViewport()
  await expect.poll(distance).toBeLessThanOrEqual(1)
})
