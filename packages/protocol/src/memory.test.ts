import { expect, it } from "vitest"
import {
  BotSuggestionSchema,
  containsSecretLike,
  isSimilarForgottenMemory,
  MemoryEntrySchema,
  normalizeMemoryKey,
} from "./index.js"

it("rejects credential-like values in prose and assignments", () => {
  for (const prefix of [
    "sk-",
    "ghp_",
    "gho_",
    "github_pat_",
    "xoxb-",
    "xoxp-",
    "AIza",
    "AKIA",
    "glpat-",
    "Bearer ",
  ]) {
    expect(containsSecretLike(`Saved ${prefix}A23B56C89D12e45f.`)).toBe(true)
  }
  for (const credential of [
    "-----BEGIN PRIVATE KEY-----",
    "-----BEGIN RSA PRIVATE KEY-----",
    "eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjMifQ.madeUpSignature",
    "OPENAI_API_KEY=AbCdEF1234567890",
    "secret: 'm@ny!symbols1#2'",
    '{"password":"mypassword123"}',
    "token = <placeholder> token = U8910TrEn7Gq",
  ]) {
    expect(containsSecretLike(credential)).toBe(true)
  }
  for (const safe of [
    "Use short summaries in our task-orchestration document.",
    "Keep passwords in a credential manager.",
    "token = <placeholder>",
    "api_key=YOUR_API_KEY_HERE",
    `secret="\${WORKSPACE_SECRET}"`,
  ]) {
    expect(containsSecretLike(safe)).toBe(false)
  }
})

it("compares normalized titles and body tokens for 30 days", () => {
  const now = Date.parse("2026-12-30T00:00:00Z")
  const forgottenAt = "2026-12-01T00:00:00Z"
  const previous = {
    title: "Summary Format",
    body: "Use bullet points for summaries",
    forgottenAt,
  }
  const similar = (title: string, body: string) =>
    isSimilarForgottenMemory({ title, body }, [previous], now)
  expect(normalizeMemoryKey(" Ａ  B ", "C\nD")).toBe("a b\nc d")
  expect(similar(" SUMMARY   FORMAT ", "different")).toBe(true)
  expect(similar("Output", "Use bullet points for everything.")).toBe(true)
  expect(similar("Output", "Use bullet points everywhere.")).toBe(false)
  expect(isSimilarForgottenMemory(previous, [previous], now + 86_400_000)).toBe(
    false,
  )
  expect(
    isSimilarForgottenMemory(
      { title: "写作", body: "请用中文回复。" },
      [{ title: "输出", body: "请用中文回复", forgottenAt }],
      now,
    ),
  ).toBe(true)
})

it("bounds fields and refuses whitespace-only memory and suggestions", () => {
  for (const [field, limit] of [
    [MemoryEntrySchema.shape.title, 160],
    [MemoryEntrySchema.shape.body, 2000],
    [BotSuggestionSchema.shape.title, 160],
    [BotSuggestionSchema.shape.why, 500],
    [BotSuggestionSchema.shape.ask, 2000],
  ] as const) {
    expect(field.safeParse(" ").success).toBe(false)
    expect(field.safeParse("a".repeat(limit)).success).toBe(true)
    expect(field.safeParse("a".repeat(limit + 1)).success).toBe(false)
  }
})
