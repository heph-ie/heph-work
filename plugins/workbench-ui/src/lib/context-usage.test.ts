import { expect, it } from "vitest"
import { formatContextUsage, resolveContextUsage } from "./context-usage.js"

const session = { threadId: "thread", agentProfileId: "agent" }
const agent = { id: "agent", providerId: "claude-code" }
const turn = {
  ...session,
  createdAt: "2026-01-01",
  tokenUsage: {
    inputTokens: 100,
    outputTokens: 30,
    cacheReadTokens: 200,
    cacheWriteTokens: 50,
    modelId: "gemini-pro",
  },
}
function live(used: number, size?: number) {
  return { ...session, contextUsage: { used, size, updatedAt: "2026-01-01" } }
}

it("prefers live measurements and falls back to model then provider only for missing capacity", () => {
  const exact = resolveContextUsage(live(62400, 200000), [turn], agent)
  expect(exact).toMatchObject({
    used: 62400,
    size: 200000,
    estimated: false,
    modelId: "gemini-pro",
    percent: 31,
  })
  expect(exact && formatContextUsage(exact)).toBe("31% · 62.4k / 200k")
  const partial = resolveContextUsage(live(310000), [turn], agent)
  expect(partial && formatContextUsage(partial)).toBe("≈31% · 310k / 1M")
  expect(resolveContextUsage(live(1), [], agent)?.size).toBe(200000)
  expect(
    resolveContextUsage(live(1), [], {
      ...agent,
      defaultModel: "gpt-5.1-codex",
    })?.size,
  ).toBe(272000)
})

it("counts only the latest member input and both caches within a thread", () => {
  const newer = {
    ...turn,
    createdAt: "2026-02-01",
    tokenUsage: { ...turn.tokenUsage, inputTokens: 500 },
  }
  expect(
    resolveContextUsage(
      session,
      [
        newer,
        turn,
        { ...newer, agentProfileId: "other", tokenUsage: turn.tokenUsage },
        { ...newer, threadId: "other", tokenUsage: turn.tokenUsage },
      ],
      agent,
    ),
  ).toMatchObject({ used: 750, size: 1000000, estimated: true })
})

it("hides missing, zero, reset and unknown-capacity usage", () => {
  expect(resolveContextUsage(session, [], agent)).toBeUndefined()
  expect(resolveContextUsage(live(0, 100), [turn], agent)).toBeUndefined()
  expect(
    resolveContextUsage({ ...session, needsSessionReset: true }, [turn], agent),
  ).toBeUndefined()
  expect(
    resolveContextUsage(live(1), [], { ...agent, providerId: "other" }),
  ).toBeUndefined()
})

it.each([
  [69, "normal"],
  [70, "warn"],
  [89, "warn"],
  [90, "critical"],
  [111, "critical"],
] as const)("clamps and selects the tone at %i%%", (used, tone) => {
  expect(resolveContextUsage(live(used, 100), [])).toMatchObject({
    tone,
    percent: Math.min(used, 100),
    ratio: Math.min(used / 100, 1),
  })
})
