import { lstatSync, realpathSync } from "node:fs"
import { readdir } from "node:fs/promises"
import { homedir } from "node:os"
import { join, resolve } from "node:path"
import { DatabaseSync } from "node:sqlite"
import { fileURLToPath } from "node:url"
import { containedUnder, type ScopeEntry, scopeRoot } from "../scope.js"
import type { ScanProgress, Transcript } from "../types.js"
import { lines, record, str, Turns, timestamp } from "./jsonl.js"

function workspace(uris: unknown, scope: ScopeEntry[]) {
  if (!Array.isArray(uris)) return
  let cwd: string | undefined
  for (const uri of uris) {
    if (typeof uri !== "string" || !/^file:\/\//i.test(uri)) continue
    let path: string
    try {
      path = fileURLToPath(uri)
    } catch {
      continue
    }
    if (path.includes("\0")) continue
    const root = scopeRoot(path, scope)
    if (!root) return
    if (!cwd || root.worktreeId) cwd = path
  }
  return cwd
}

async function* summaries(home: string, selected?: string) {
  const path = join(home, "conversation_summaries.db")
  const stat = lstatSync(path, { throwIfNoEntry: false })
  if (!stat) {
    const file = await containedUnder(
      home,
      join(home, "cache/conversation_metadata.json"),
    )
    let conversations: Record<string, unknown>
    try {
      const limit = 32 * 1024 * 1024
      if ((await file.stat()).size > limit)
        throw new Error("Oversized metadata")
      const chunks: Buffer[] = []
      for await (const chunk of file.createReadStream({
        autoClose: false,
        end: limit,
      }))
        chunks.push(chunk)
      const bytes = Buffer.concat(chunks)
      if (bytes.length > limit) throw new Error("Oversized metadata")
      conversations = record(JSON.parse(bytes.toString()).conversations)
    } finally {
      await file.close()
    }
    for (const id of selected ? [selected] : Object.keys(conversations)) {
      const summary = record(record(conversations[id]).summary)
      if (summary.ParentConversationId || summary.NonTopLevel) continue
      yield {
        conversation_id: id,
        workspace_uris: summary.WorkspaceURIs,
        title: summary.Title,
        last_modified_time: summary.LastModifiedTime,
      }
    }
    return
  }
  if (!stat.isFile()) throw new Error("Invalid summaries file")
  const db = new DatabaseSync(path, { readOnly: true })
  try {
    const columns = new Set(
      db
        .prepare("PRAGMA table_info(conversation_summaries)")
        .all()
        .map((row) => row.name),
    )
    if (
      ![
        "conversation_id",
        "workspace_uris",
        "title",
        "last_modified_time",
        "parent_conversation_id",
        "non_top_level",
      ].every((name) => columns.has(name))
    )
      throw new Error("Unsupported summaries schema")
    const query =
      db.prepare(`SELECT conversation_id, workspace_uris, title, last_modified_time
      FROM conversation_summaries
      WHERE (parent_conversation_id IS NULL OR parent_conversation_id = '')
        AND (non_top_level IS NULL OR non_top_level = 0)
        ${selected ? "AND conversation_id = ?" : ""}
      ORDER BY last_modified_time DESC`)
    yield* query.iterate(...(selected ? [selected] : []))
  } finally {
    db.close()
  }
}

async function transcripts(brain: string, id: string) {
  const logs = join(brain, id, ".system_generated/logs")
  if (realpathSync.native(logs) !== logs) return []
  const names = ["transcript", "transcript_full"]
  for (const name of names) {
    const file = join(logs, `${name}.jsonl`)
    if (lstatSync(file, { throwIfNoEntry: false })?.isFile()) return [file]
  }
  for (const name of names) {
    const dir = join(logs, "chunks", name)
    if (
      !lstatSync(dir, { throwIfNoEntry: false })?.isDirectory() ||
      realpathSync.native(dir) !== dir
    )
      continue
    const files = (await readdir(dir, { withFileTypes: true }))
      .filter((entry) => entry.isFile() && entry.name.endsWith(".jsonl"))
      .map((entry) => join(dir, entry.name))
    if (files.length)
      return files.sort((a, b) => a.localeCompare(b, "en", { numeric: true }))
  }
  return []
}

async function readTurns(brain: string, id: string, scan: boolean) {
  const turns = new Turns(scan)
  let dispatch = false
  let latest = 0
  // Scope comes from metadata. Oversized tool records can safely be skipped.
  const budget = { remaining: 64 * 1024 * 1024, mtimeMs: 0 }
  for (const path of await transcripts(brain, id)) {
    if (budget.remaining <= 0) {
      turns.skip()
      break
    }
    for await (const step of lines(brain, path, budget, turns)) {
      const { source, type } = step
      latest = Math.max(latest, timestamp(step.created_at))
      if (
        step.step_index === 0 &&
        source === "SYSTEM" &&
        type === "SYSTEM_MESSAGE"
      )
        dispatch = true
      if (
        (source === "USER_EXPLICIT" || source === "USER") &&
        (type === "USER_INPUT" || type === "REQUEST")
      ) {
        const body = str(step.content)
        turns.add(
          "user",
          /<USER_REQUEST>([\s\S]*?)<\/USER_REQUEST>/.exec(body)?.[1].trim() ??
            body,
        )
      } else if (source === "MODEL" && type === "PLANNER_RESPONSE")
        turns.add("assistant", str(step.content))
    }
  }
  if (!turns.count || (dispatch && !turns.firstUser)) return
  return { turns, updated: latest || budget.mtimeMs }
}

export async function antigravity(
  homes = [
    join(homedir(), ".gemini/antigravity-cli"),
    join(homedir(), ".gemini/antigravity"),
  ],
  scope: ScopeEntry[],
  locator?: string,
  progress?: ScanProgress,
): Promise<Transcript[]> {
  const selected = locator?.slice("antigravity:".length)
  if (
    locator !== undefined &&
    (!selected || !locator.startsWith("antigravity:"))
  )
    return []
  const results = new Map<string, Transcript>()
  for (const home of new Set(homes.map((dir) => resolve(dir)))) {
    try {
      const brain = join(realpathSync.native(home), "brain")
      if (!lstatSync(brain).isDirectory()) continue
      for await (const row of summaries(home, selected)) {
        const id = row.conversation_id
        if (
          typeof id !== "string" ||
          !id.trim() ||
          id === "." ||
          id.includes("..") ||
          /[/\\\0]/.test(id) ||
          (selected && id !== selected)
        )
          continue
        try {
          const uris = row.workspace_uris
          const cwd = workspace(
            typeof uris === "string" ? JSON.parse(uris) : uris,
            scope,
          )
          if (!cwd) continue
          const data = await readTurns(brain, id, !selected)
          if (!data) {
            if (progress) progress.skippedCount++
            continue
          }
          const { turns, updated } = data
          const modified = str(row.last_modified_time)
            .replace(" ", "T")
            .replace(/(\.\d{3})\d+/, "$1")
          const updatedAt = new Date(
            timestamp(modified) || updated,
          ).toISOString()
          if ((results.get(id)?.updatedAt ?? "") >= updatedAt) continue
          results.set(id, {
            source: "antigravity",
            locator: `antigravity:${id}`,
            externalSessionId: id,
            cwd,
            title: str(row.title) || turns.firstUser || id,
            updatedAt,
            coverage: turns.coverage,
            messageCount: turns.count,
            messages: turns.messages,
          })
        } catch {
          if (progress) progress.skippedCount++
        }
      }
      if (progress) progress.available = true
    } catch (error) {
      if (progress && (error as NodeJS.ErrnoException).code !== "ENOENT")
        progress.skippedCount++
    }
  }
  return [...results.values()]
}
