import { readFileSync } from "node:fs"
import { join } from "node:path"
import { controlled, expect, test } from "./fixtures/wave8.js"

test("native /compact stays silent and restores persona on the same live ACP session", async ({
  page,
  boot,
  root,
}) => {
  const log = join(root, "wire.jsonl")
  const { daemon, seed } = await boot({
    presets: {
      "claude-code": { scenario: "native-compact", args: ["--wire-log", log] },
    },
  })
  const persona = "Use short, actionable review notes."
  await daemon.rpc("agent.update", {
    agentId: seed.agentIds.claude,
    systemPrompt: persona,
  })
  await page.getByTestId(`nav-channel-${seed.dmChannelIds.claude}`).click()
  const input = page.getByTestId("composer-input")
  const send = page.getByTestId("composer-send")
  const replies = page.getByText("hello from mock", { exact: true })
  await input.fill("Start review")
  await send.click()
  await expect(replies).toHaveCount(1)
  await input.fill("Keep reviewing")
  await send.click()
  await expect(replies).toHaveCount(2)

  const ring = page
    .getByTestId(/^(conversation-team-stack|bot-home-header)$/)
    .locator("[data-context-percent]")
  await expect(ring).toBeVisible()
  await expect(ring).toHaveAttribute("data-context-percent", "42")

  await input.fill("/com")
  const command = page.getByTestId("slash-menu").getByRole("option", {
    name: /\/compact/,
  })
  await expect(command).toContainText("Compress this session")
  await expect(command).toContainText("Optional focus")
  await command.click()
  await send.click()
  const notice = page.getByTestId(/^compaction-notice-/)
  await expect(notice).toContainText("Context compacted")
  await expect(notice).toContainText("42.1k → 11.4k")
  const pill = page
    .getByTestId(/^human-msg-/)
    .last()
    .locator('[data-slash-command="compact"]')
  await expect(pill).toBeVisible()
  await expect(pill).toHaveText("/compact")
  await expect(pill).toHaveClass(/bg-accent-soft/)
  await expect(ring).toHaveAttribute("data-context-percent", "11")
  const turns = await daemon.rpc<{ id: string; status: string }[]>(
    "turn.listByThread",
    { threadId: seed.dmThreadIds.claude },
  )
  expect(turns).toHaveLength(3)
  expect(turns[2].status).toBe("completed")
  await expect(page.getByTestId(`turn-${turns[2].id}`)).toHaveCount(0)

  await input.fill("Resume review")
  await send.click()
  await expect(replies).toHaveCount(3)

  const events = readFileSync(log, "utf8")
    .trim()
    .split("\n")
    .map((line) => JSON.parse(line))
  // Metadata discovery can open separate probe processes before the first turn.
  const prompts = events.filter((event) => event.method === "session/prompt")
  expect(prompts).toHaveLength(4)
  const live = events.filter((event) => event.pid === prompts[0].pid)
  expect(live.map((event) => event.method)).toEqual([
    "session/new",
    ...Array(4).fill("session/prompt"),
  ])
  const [first, second, compact, next] = prompts
  expect(first.sessionId).toBe("mock-session-1")
  expect(compact.sessionId).toBe(first.sessionId)
  expect(next.sessionId).toBe(first.sessionId)
  expect(compact.prompt).toEqual([{ type: "text", text: "/compact" }])
  expect(first.prompt[0].text).toContain(persona)
  expect(second.prompt[0].text).not.toContain("<agent_persona")
  expect(next.prompt[0].text).toContain("<agent_persona")
  expect(next.prompt[0].text).toContain(persona)
  expect(next.prompt[0].text).toContain(
    "Heph Work owns persistent workspace orchestration",
  )
  expect(next.prompt[0].text).toContain("Resume review")
})

test("context usage updates during a live turn and survives reload", async ({
  page,
  root,
  boot,
}) => {
  const stream = controlled(root)
  const { seed } = await boot({ presets: { "claude-code": stream.preset } })
  const channel = page.getByTestId(`nav-channel-${seed.dmChannelIds.claude}`)
  await channel.click()
  await page.getByTestId("composer-input").fill("Review the changes")
  await page.getByTestId("composer-send").click()
  await expect(page.getByText("working", { exact: true })).toBeVisible()
  const ring = page
    .getByTestId(/^(conversation-team-stack|bot-home-header)$/)
    .locator("[data-context-percent]")
  for (const percent of [31, 72]) {
    stream.update({
      sessionUpdate: "usage_update",
      used: percent * 2000,
      size: 200000,
    })
    await expect(ring).toHaveAttribute("data-context-percent", String(percent))
  }
  stream.finish()
  await page.reload()
  await channel.click()
  await expect(ring).toHaveAttribute("data-context-percent", "72")
})
