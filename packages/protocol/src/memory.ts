import { z } from "zod"

const required = z.string().min(1)
const title = z.string().trim().min(1).max(160)
const detail = z.string().trim().min(1).max(2000)

export const MemoryScopeSchema = z.enum(["bot", "project"])
export type MemoryScope = z.infer<typeof MemoryScopeSchema>
export const MemoryCategorySchema = z.enum([
  "fact",
  "preference",
  "decision",
  "convention",
])
export type MemoryCategory = z.infer<typeof MemoryCategorySchema>
export const MemoryStatusSchema = z.enum(["active", "forgotten"])
export type MemoryStatus = z.infer<typeof MemoryStatusSchema>

export const MemoryEntrySchema = z.object({
  id: required,
  scope: MemoryScopeSchema,
  agentProfileId: required.optional(),
  workspaceId: required.optional(),
  category: MemoryCategorySchema,
  title,
  body: detail,
  sourceThreadId: required.optional(),
  createdBy: z.enum(["human", "agent"]),
  status: MemoryStatusSchema,
  forgottenAt: required.optional(),
  createdAt: required,
  updatedAt: required,
})
export type MemoryEntry = z.infer<typeof MemoryEntrySchema>

export const BotSuggestionStatusSchema = z.enum([
  "open",
  "started",
  "dismissed",
  "expired",
])
export type BotSuggestionStatus = z.infer<typeof BotSuggestionStatusSchema>

export const BotSuggestionSchema = z.object({
  id: required,
  agentProfileId: required,
  targetWorkspaceId: required.optional(),
  sourceThreadId: required.optional(),
  checkInRunId: required.optional(),
  title,
  why: z.string().trim().min(1).max(500),
  ask: detail,
  dedupKey: required,
  status: BotSuggestionStatusSchema,
  createdAt: required,
  resolvedAt: required.optional(),
})
export type BotSuggestion = z.infer<typeof BotSuggestionSchema>

export const BotCheckInStatusSchema = z.enum([
  "idle",
  "skipped_quiet",
  "skipped_no_signal",
  "skipped_busy",
  "running",
  "completed",
  "failed",
])
export type BotCheckInStatus = z.infer<typeof BotCheckInStatusSchema>
export const BotCheckInStateSchema = z.object({
  agentProfileId: required,
  initialSince: required.optional(),
  lastCheckedAt: required.optional(),
  lastCheckedId: required.optional(),
  lastTriggeredAt: required.optional(),
  lastStatus: BotCheckInStatusSchema,
  lastSummary: z.string().optional(),
  lastError: z.string().optional(),
  updatedAt: required,
})
export type BotCheckInState = z.infer<typeof BotCheckInStateSchema>

const secretPatterns = [
  /-----BEGIN [^\r\n]*PRIVATE KEY-----/i,
  /\b(?:sk-|gh[po]_|github_pat_|xox[bp]-|AIza|AKIA|glpat-)[\w-]{12,}/,
  /\bBearer\s+[\w.~+/-]{12,}/i,
  /\beyJ[\w-]{6,}\.[\w-]{6,}\.[\w-]{8,}/,
]

const assignment =
  /(?:api[ _-]?key|secret|password|token)["']?\s*[:=]\s*["']?([^\s"']{12,})/gi
const placeholder =
  /^(?:<[^>]+>|\$\{[^}]+\}|\$[A-Z_]+|your[_-](?:api[_-])?(?:key|token|password|secret)(?:[_-]here)?|\*+)$/i

export function containsSecretLike(text: string): boolean {
  if (secretPatterns.some((pattern) => pattern.test(text))) return true
  for (const [, value] of text.matchAll(assignment)) {
    if (!placeholder.test(value)) return true
  }
  return false
}

function normalize(text: string): string {
  return text.normalize("NFKC").toLowerCase().trim().replace(/\s+/gu, " ")
}

export function normalizeMemoryKey(title: string, body: string): string {
  return [normalize(title), normalize(body)].filter(Boolean).join("\n")
}

function tokens(text: string): Set<string> {
  return new Set(normalize(text).match(/\p{Script=Han}|[\p{L}\p{N}]+/gu))
}

type MemoryText = Pick<MemoryEntry, "title" | "body">

export function isSimilarForgottenMemory(
  candidate: MemoryText,
  forgottenEntries: readonly (MemoryText & Pick<MemoryEntry, "forgottenAt">)[],
  nowMs: number,
): boolean {
  const cutoff = nowMs - 30 * 86_400_000
  const title = normalize(candidate.title)
  const body = tokens(candidate.body)
  return forgottenEntries.some((entry) => {
    const forgottenAt = Date.parse(entry.forgottenAt ?? "")
    if (!Number.isFinite(forgottenAt) || forgottenAt <= cutoff) return false
    if (normalize(entry.title) === title) return true
    if (!body.size) return normalize(entry.body) === normalize(candidate.body)
    const other = tokens(entry.body)
    let shared = 0
    for (const token of other) {
      if (body.has(token)) shared++
    }
    return shared / Math.max(body.size, other.size) >= 0.8
  })
}
