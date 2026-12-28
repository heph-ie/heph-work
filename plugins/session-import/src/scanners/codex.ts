import { lstat, stat } from "node:fs/promises"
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

async function index(dir: string) {
  const titles = new Map<string, string>()
  try {
    for await (const item of lines(
      dir,
      path.join(dir, "session_index.jsonl"),
      "scan",
    )) {
      if (str(item.thread_name)) titles.set(str(item.id), str(item.thread_name))
    }
  } catch {
    /* Optional session index. */
  }
  return titles
}

function clean(body: string) {
  return body
    .replace(/<environment_context>[\s\S]*?<\/environment_context>/gi, "")
    .replace(
      /# AGENTS\.md instructions for [^\n]*\s*<INSTRUCTIONS>[\s\S]*?<\/INSTRUCTIONS>/gi,
      "",
    )
    .trim()
}

const pattern = /\.jsonl(?:\.zst)?$/
export async function codex(
  dir: string | undefined,
  scope: ScopeEntry[],
  locator?: string,
  progress?: ScanProgress,
) {
  const root = path.resolve(dir ?? path.join(homedir(), ".codex/sessions"))
  const parent = path.dirname(root)
  const titles = await index(parent)
  const result: Transcript[] = []
  for (const base of new Set([root, path.join(parent, "archived_sessions")])) {
    if (!(await lstat(base).catch(() => undefined))?.isDirectory()) continue
    const candidates = locator
      ? [locator]
      : files(base, pattern, 4, undefined, progress)
    for await (const name of candidates) {
      if (!pattern.test(name)) continue
      try {
        let cwd = "",
          id = "",
          updated = 0,
          previous = "",
          kind = ""
        const turns = new Turns(!locator)
        for await (const row of lines(
          base,
          name,
          locator ? "import" : "scan",
          turns,
        )) {
          const payload = record(row.payload)
          if (row.type === "session_meta") {
            cwd = str(payload.cwd)
            if (!matchesScope(cwd, scope)) break
            id = str(payload.id)
          }
          if (!cwd) continue
          updated = Math.max(
            updated,
            timestamp(row.timestamp),
            timestamp(payload.timestamp),
          )
          const event = row.type === "event_msg"
          if (
            !event &&
            (row.type !== "response_item" || payload.type !== "message")
          )
            continue
          const role = event
            ? payload.type === "user_message"
              ? "user"
              : payload.type === "agent_message"
                ? "assistant"
                : null
            : payload.role
          if (role !== "user" && role !== "assistant") continue
          const text = content(event ? payload.message : payload.content)
          const body = role === "user" ? clean(text) : text
          if (!body) continue
          const key = role + body
          if (key === previous && kind !== row.type) {
            previous = ""
            continue
          }
          previous = key
          kind = str(row.type)
          turns.add(role, body)
        }
        if (cwd && !matchesScope(cwd, scope)) continue
        if (!turns.count || !cwd) {
          if (progress) progress.skippedCount++
          continue
        }
        id ||=
          path
            .basename(name)
            .match(/[\da-f]{8}-(?:[\da-f]{4}-){3}[\da-f]{12}/i)?.[0] ?? ""
        if (!id) {
          if (progress) progress.skippedCount++
          continue
        }
        result.push({
          source: "codex",
          locator: name,
          externalSessionId: id,
          cwd,
          title: (titles.get(id) || turns.firstUser || id).slice(0, 200),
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
  }
  return result
}
