export type SessionSource = "claude" | "codex" | "opencode" | "antigravity"
export type Message = { role: "user" | "assistant"; body: string }
export type TranscriptCoverage = {
  status: "ok" | "partial" | "unavailable"
  skippedCount: number
}
export type ScanProgress = { available: boolean; skippedCount: number }
export type Transcript = {
  coverage: TranscriptCoverage
  source: SessionSource
  locator: string
  externalSessionId: string
  cwd: string
  title: string
  updatedAt: string
  messages: Message[]
  messageCount?: number
}

export type Imported = Pick<
  Transcript,
  "source" | "externalSessionId" | "title"
> & {
  threadId: string
  channelId: string
  importedMessages: number
}

export type ImportResult = {
  imported: Imported[]
  skipped: number
  failed: { source: string; locator: string; reason: string }[]
}
