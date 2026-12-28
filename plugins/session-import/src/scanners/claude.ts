import { stat } from "node:fs/promises"
import { homedir } from "node:os"
import path from "node:path"
import { matchesScope, type ScopeEntry } from "../scope.js"
import type { ScanProgress, Transcript } from "../types.js"
import {
  content,
  files,
  lines,
  record,
  str,
  Turns,
  timestamp,
} from "./jsonl.js"

export async function claude(
  dir: string | undefined,
  scope: ScopeEntry[],
  locator?: string,
  progress?: ScanProgress,
) {
  const root = path.resolve(dir ?? path.join(homedir(), ".claude/projects"))
  // Try encoded buckets first. Subdirectories and aliases can have other encodings.
  const buckets = new Set(
    scope.map((p) => p.path.replace(/[^a-zA-Z0-9]/g, "-")),
  )
  const candidates = locator
    ? [locator]
    : files(root, /\.jsonl$/, 1, buckets, progress)
  const result: Transcript[] = []
  candidate: for await (const name of candidates) {
    if (!name.endsWith(".jsonl")) continue
    try {
      let cwd = "",
        id = "",
        custom = "",
        ai = "",
        updated = 0
      const turns = new Turns(!locator)
      // Scope validation must reach EOF, including metadata and sidechains.
      const checked = new Set<string>()
      for await (const row of lines(root, name, "validate", turns)) {
        const directory = typeof row.cwd === "string" ? row.cwd : ""
        if (directory && !checked.has(directory)) {
          if (!matchesScope(directory, scope)) continue candidate
          checked.add(directory)
        }
        if (row.isMeta || row.isSidechain) continue
        cwd ||= directory
        id ||= str(row.sessionId)
        custom = str(row.customTitle) || custom
        ai = str(row.aiTitle) || ai
        updated = Math.max(updated, timestamp(row.timestamp))
        const msg = record(row.message)
        const role = msg.role ?? row.type
        if (role === "user" || role === "assistant")
          turns.add(role, content(msg.content ?? row.content))
      }
      if (!turns.count || !matchesScope(cwd, scope)) {
        if (progress) progress.skippedCount++
        continue
      }
      id ||= path.basename(name, ".jsonl")
      result.push({
        source: "claude",
        locator: name,
        externalSessionId: id,
        cwd,
        title: (custom || ai || turns.firstUser || id).slice(0, 200),
        updatedAt: new Date(
          updated || (await stat(name)).mtimeMs,
        ).toISOString(),
        coverage: turns.coverage,
        messageCount: turns.count,
        messages: turns.messages,
      })
    } catch {
      if (progress) progress.skippedCount++
    }
  }
  return result
}
