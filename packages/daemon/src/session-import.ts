import { readdir, stat } from "node:fs/promises"
import { homedir } from "node:os"
import path from "node:path"
import type { HephStore } from "@heph/store"
import { z } from "zod"
import { containedPath, openRegularFile } from "./workspace-files.js"

const dirs = z.object({
  claudeDir: z.string().min(1).optional(),
  codexDir: z.string().min(1).optional(),
})
export const listSchema = dirs
  .extend({ limit: z.number().int().positive().optional() })
  .default({})
export const importSchema = dirs.extend({
  source: z.enum(["claude", "codex"]),
  filePath: z.string().min(1),
  workspaceId: z.string().min(1).optional(),
})
type Source = "claude" | "codex"
type Entry = { role: "user" | "assistant"; body: string }
function root(source: Source, options: z.infer<typeof dirs>) {
  return path.resolve(
    source === "claude"
      ? (options.claudeDir ?? path.join(homedir(), ".claude/projects"))
      : (options.codexDir ?? path.join(homedir(), ".codex/sessions")),
  )
}

function content(value: unknown): string {
  if (typeof value === "string") return value.trim()
  if (!Array.isArray(value)) return ""
  return value
    .filter(
      (block) =>
        ["text", "input_text", "output_text"].includes(block?.type) &&
        typeof block.text === "string",
    )
    .map((block) => block.text)
    .join("\n")
    .trim()
}

async function parse(
  source: Source,
  dir: string,
  filePath: string,
  maxBytes?: number,
) {
  if (path.extname(filePath) !== ".jsonl")
    throw new Error("Expected JSONL transcript")
  const target = containedPath(dir, filePath)
  if (path.extname(target) !== ".jsonl")
    throw new Error("Invalid transcript target")
  const { file, mtimeMs } = await openRegularFile(target)
  let cwd = "",
    latest = 0,
    bytesRead = 0,
    truncated = false
  const messages: Entry[] = []
  let previous = ""
  try {
    for await (const line of file.readLines()) {
      bytesRead += Buffer.byteLength(line) + 1
      if (maxBytes && bytesRead >= maxBytes * 4) {
        truncated = true
        break
      }
      let row: {
        type?: string
        timestamp?: unknown
        cwd?: unknown
        isMeta?: unknown
        isSidechain?: unknown
        message?: { content?: unknown }
        payload?: {
          type?: string
          cwd?: unknown
          role?: unknown
          message?: unknown
          text?: unknown
          content?: unknown
        }
      }
      try {
        row = JSON.parse(line)
      } catch {
        continue
      }
      if (!row || typeof row.type !== "string") continue
      const payload = row.payload
      const location =
        source === "claude"
          ? row.cwd
          : row.type === "session_meta"
            ? payload?.cwd
            : undefined
      if (typeof location === "string" && path.isAbsolute(location))
        cwd = location
      if (typeof row.timestamp === "string")
        latest = Math.max(latest, Date.parse(row.timestamp) || 0)
      let role: unknown,
        body = ""
      if (source === "claude") {
        if (row.isMeta || row.isSidechain) continue
        role = row.type
        body = content(row.message?.content)
      } else if (row.type === "response_item" && payload?.type === "message") {
        role = payload.role
        body = content(payload.content)
      } else if (row.type === "event_msg") {
        if (payload?.type === "user_message") role = "user"
        if (payload?.type === "agent_message") role = "assistant"
        body = content(payload?.message ?? payload?.text ?? payload?.content)
      }
      if (!body || (role !== "user" && role !== "assistant")) continue
      if (
        source === "codex" &&
        role === "user" &&
        (body.startsWith("<environment_context>") ||
          (body.startsWith("# AGENTS.md instructions for ") &&
            body.includes("<INSTRUCTIONS>")))
      )
        continue
      // Codex often records both the response item and its UI event.
      const last = messages.at(-1)
      if (
        source === "codex" &&
        previous &&
        previous !== row.type &&
        last?.role === role &&
        last?.body === body
      ) {
        previous = ""
        continue
      }
      previous = row.type
      messages.push({ role, body })
      if (maxBytes && bytesRead >= maxBytes) {
        truncated = true
        break
      }
    }
  } finally {
    await file.close()
  }
  const title =
    (messages.find((m) => m.role === "user") ?? messages[0])?.body
      .split("\n")[0]
      .slice(0, 100) ?? ""
  const timestamp = truncated ? Math.max(latest, mtimeMs) : latest || mtimeMs
  return {
    messages,
    summary: {
      source,
      filePath,
      cwd,
      title,
      updatedAt: new Date(timestamp).toISOString(),
      messageCount: messages.length,
    },
  }
}

export async function listSessions(options: z.infer<typeof listSchema>) {
  const limit = options.limit ?? 50
  const candidates: Array<{
    source: Source
    dir: string
    filePath: string
    mtimeMs: number
  }> = []
  for (const source of ["claude", "codex"] as const) {
    const dir = root(source, options)
    const pending = [dir]
    for (const current of pending) {
      const entries = await readdir(current, { withFileTypes: true }).catch(
        () => [],
      )
      const files: string[] = []
      for (const entry of entries) {
        const filePath = path.join(current, entry.name)
        if (entry.isDirectory() && (source === "codex" || current === dir))
          pending.push(filePath)
        if (
          !entry.isFile() ||
          !entry.name.endsWith(".jsonl") ||
          (source === "claude" && current === dir)
        )
          continue
        files.push(filePath)
      }
      const stats = await Promise.all(
        files.map(async (filePath) => {
          try {
            const info = await stat(filePath)
            return info.isFile() ? { filePath, mtimeMs: info.mtimeMs } : null
          } catch {
            return null
          }
        }),
      )
      for (const item of stats) {
        if (item) candidates.push({ source, dir, ...item })
      }
    }
  }
  candidates.sort((a, b) => b.mtimeMs - a.mtimeMs)
  const sessions: Awaited<ReturnType<typeof parse>>["summary"][] = []
  const maxInspect = Math.max(limit * 4, 200)
  for (const candidate of candidates.slice(0, maxInspect)) {
    try {
      const { summary } = await parse(
        candidate.source,
        candidate.dir,
        candidate.filePath,
        512 * 1024,
      )
      if (summary.messageCount) {
        sessions.push(summary)
        if (sessions.length >= limit) break
      }
    } catch {
      /* A session can disappear or be unreadable. */
    }
  }
  return sessions
    .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt))
    .slice(0, limit)
}

export async function importSession(
  store: HephStore,
  options: z.infer<typeof importSchema>,
) {
  const { source, filePath } = options
  const {
    messages,
    summary: { title, cwd },
  } = await parse(source, root(source, options), filePath)
  if (!messages.length) throw new Error("Empty transcript")
  if (!options.workspaceId && !cwd) throw new Error("Missing session cwd")
  const workspace = options.workspaceId
    ? store.workspaces.get(options.workspaceId)
    : (store.workspaces
        .list()
        .find((w) => path.resolve(w.rootPath) === path.resolve(cwd)) ??
      store.workspaces.create({
        rootPath: cwd,
        name: path.basename(cwd) || cwd,
      }))
  if (!workspace) throw new Error("Workspace not found")
  const workspaceId = workspace.id
  const providerId = source === "claude" ? "claude-code" : "codex"
  const agents = store.agents.listByWorkspace(workspaceId)
  const lead =
    agents.find((a) => a.providerId === providerId) ??
    store.agents.create({
      workspaceId,
      name: source,
      providerId,
      permissionPolicy: "ask",
    })
  const channel = store.channels.create({
    workspaceId,
    name: title,
    kind: "channel",
    leadAgentId: lead.id,
    memberAgentIds: [lead.id],
  })
  const channelId = channel.id
  const threadId = store.threads.create({ channelId, workspaceId, title }).id
  for (const { role, body } of messages) {
    const human = role === "user"
    store.messages.append({
      threadId,
      body,
      authorType: human ? "human" : "agent",
      authorLabel: human ? "you" : source,
      agentProfileId: human ? undefined : lead.id,
    })
  }
  return {
    workspaceId,
    channelId,
    threadId,
    title,
    importedMessages: messages.length,
  }
}
