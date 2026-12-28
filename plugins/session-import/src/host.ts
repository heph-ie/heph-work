import { defineHostPlugin, type HephHostContext } from "@heph/plugin-sdk/host"
import { z } from "zod"
import { antigravity } from "./scanners/antigravity.js"
import { claude } from "./scanners/claude.js"
import { codex } from "./scanners/codex.js"
import { openCode } from "./scanners/opencode.js"
import { canonical, type ScopeEntry, scopeRoot } from "./scope.js"
import type {
  ImportResult,
  ScanProgress,
  SessionSource,
  Transcript,
  TranscriptCoverage,
} from "./types.js"

const text = z.string().min(1)
const project = z.object({
  workspaceId: text,
  includeWorktrees: z.boolean().optional(),
  claudeDir: text.optional(),
  codexDir: text.optional(),
  antigravityDirs: z.array(text).optional(),
  antigravityDir: text.optional(),
  opencodeDbPath: text.optional(),
})
function homes(input: z.infer<typeof project>) {
  return (
    input.antigravityDirs ??
    (input.antigravityDir ? [input.antigravityDir] : undefined)
  )
}
const scan = project.extend({ limit: z.number().int().positive().optional() })
const selection = project.extend({ items: z.array(z.unknown()).min(1) })
interface SessionScanner {
  source: SessionSource
  read: (
    input: z.infer<typeof project>,
    scope: ScopeEntry[],
    locator?: string,
    progress?: ScanProgress,
  ) => Promise<Transcript[]> | Transcript[]
}

const scanners: SessionScanner[] = [
  {
    source: "claude",
    read: (input, ...args) => claude(input.claudeDir, ...args),
  },
  { source: "codex", read: (input, ...args) => codex(input.codexDir, ...args) },
  {
    source: "opencode",
    read: (input, ...args) => openCode(input.opencodeDbPath, ...args),
  },
  {
    source: "antigravity",
    read: (input, ...args) => antigravity(homes(input), ...args),
  },
]

const selectedItem = z.object({
  source: text,
  locator: text,
  externalSessionId: text.optional(),
})
const storageKey = "imported-sessions"
type Link = { threadId: string; channelId: string }
type Ledger = Record<string, Link & { workspaceId: string }>
type ExternalSession = Link & { providerId: string; externalSessionId: string }

function readLedger(ctx: HephHostContext): Ledger {
  try {
    return ctx.storage.readJson<Ledger>(storageKey) ?? {}
  } catch {
    return {}
  }
}

function saveLedger(ctx: HephHostContext, ledger: Ledger) {
  try {
    ctx.storage.writeJson(storageKey, ledger)
  } catch {
    // The core transaction has committed. SQLite will restore the link.
  }
}

async function resolveProject(
  ctx: HephHostContext,
  input: z.infer<typeof project>,
) {
  const { workspaceId } = input
  const workspaces = (await ctx.rpc.dispatch("workspace.list", {})) as {
    id: string
    name: string
    rootPath: string
  }[]
  const workspace = workspaces.find((w) => w.id === workspaceId)
  if (!workspace) throw new Error("Workspace not found")
  const trees =
    input.includeWorktrees === false
      ? []
      : ((await ctx.rpc.dispatch("worktree.listByWorkspace", {
          workspaceId,
        })) as { id: string; path: string; status: string }[])
  const rootPath = workspace.rootPath
  const scopePaths: ScopeEntry[] = [
    { path: canonical(rootPath) },
    ...trees
      .filter((t) => t.status === "active")
      .map((t) => ({ path: canonical(t.path), worktreeId: t.id })),
  ]
  return { workspaceId, workspaceName: workspace.name, rootPath, scopePaths }
}

async function reconcile(ctx: HephHostContext, workspaceId: string) {
  const sessions = (await ctx.rpc.dispatch("thread.listExternalSessions", {
    workspaceId,
  })) as ExternalSession[]
  const authoritative: Ledger = {}
  for (const {
    providerId,
    externalSessionId,
    threadId,
    channelId,
  } of sessions) {
    const source = providerId === "claude-code" ? "claude" : providerId
    authoritative[
      JSON.stringify([workspaceId, `${source}:${externalSessionId}`])
    ] = { workspaceId, channelId, threadId }
  }
  // Retain links for live threads that later switched ACP sessions.
  const ledger = readLedger(ctx)
  const entries = Object.entries(ledger).filter(
    ([key, link]) => link.workspaceId === workspaceId && !authoritative[key],
  )
  if (!entries.length) return { ...ledger, ...authoritative }
  const channels = (await ctx.rpc.dispatch("channel.list", {
    workspaceId,
  })) as { id: string }[]
  const live = new Set<string>()
  for (const { id: channelId } of channels) {
    if (!entries.some(([, link]) => link.channelId === channelId)) continue
    const threads = (await ctx.rpc.dispatch("thread.list", { channelId })) as {
      id: string
    }[]
    for (const thread of threads) live.add(thread.id)
  }
  // A concurrent scan may finish after an import. Only prune unchanged links.
  const latest = readLedger(ctx)
  let changed = false
  for (const [key, { threadId }] of entries) {
    if (!live.has(threadId) && latest[key]?.threadId === threadId) {
      delete latest[key]
      changed = true
    }
  }
  if (changed) saveLedger(ctx, latest)
  return { ...latest, ...authoritative }
}

export default defineHostPlugin((ctx: HephHostContext) => {
  let importing = false
  ctx.rpc.register({
    method: "sessionImport.scanProject",
    handler: async (raw) => {
      const input = scan.parse(raw)
      const target = await resolveProject(ctx, input)
      const { workspaceId, scopePaths } = target
      const scans = await Promise.all(
        scanners.map(async ({ source, read }) => {
          const progress: ScanProgress = { available: false, skippedCount: 0 }
          const rows = await read(input, scopePaths, undefined, progress)
          const skippedCount = rows.reduce(
            (total, row) => total + row.coverage.skippedCount,
            progress.skippedCount,
          )
          const status: TranscriptCoverage["status"] = !progress.available
            ? "unavailable"
            : skippedCount
              ? "partial"
              : "ok"
          return { rows, provider: { source, status, skippedCount } }
        }),
      )
      const rows = scans.flatMap((scan) => scan.rows)
      const providers = scans.map((scan) => scan.provider)
      const ledger = await reconcile(ctx, workspaceId)
      const seen = new Set<string>()
      const sessions = []
      for (const { messages, ...row } of rows.sort((a, b) =>
        b.updatedAt.localeCompare(a.updatedAt),
      )) {
        const id = `${row.source}:${row.externalSessionId}`
        if (seen.has(id)) continue
        seen.add(id)
        const existing = ledger[JSON.stringify([workspaceId, id])]
        sessions.push({
          ...row,
          id,
          messageCount: row.messageCount ?? messages.length,
          isWorktree: Boolean(scopeRoot(row.cwd, scopePaths)?.worktreeId),
          status: existing ? "imported" : "new",
          existingThreadId: existing?.threadId,
          existingChannelId: existing?.channelId,
        })
        if (sessions.length === input.limit) break
      }
      return { ...target, sessions, providers }
    },
  })
  ctx.rpc.register({
    method: "sessionImport.importSelected",
    handler: async (raw) => {
      if (importing) throw new Error("import_in_progress")
      importing = true
      try {
        const input = selection.parse(raw)
        const { workspaceId, scopePaths } = await resolveProject(ctx, input)
        const ledger = await reconcile(ctx, workspaceId)
        const imported: ImportResult["imported"] = []
        const failed: ImportResult["failed"] = []
        let skipped = 0
        for (const rawItem of input.items) {
          const parsed = selectedItem.safeParse(rawItem)
          const scanner =
            parsed.success &&
            scanners.find((s) => s.source === parsed.data.source)
          if (!parsed.success || !scanner) {
            const invalid = rawItem as Partial<{
              source: string
              locator: string
            }> | null
            failed.push({
              source: typeof invalid?.source === "string" ? invalid.source : "",
              locator:
                typeof invalid?.locator === "string" ? invalid.locator : "",
              reason: "invalid_item",
            })
            continue
          }
          const item = parsed.data
          const { source } = scanner
          const { locator } = item
          try {
            const [row] = await scanner.read(input, scopePaths, locator)
            const scope = row && scopeRoot(row.cwd, scopePaths)
            if (
              !row?.messages.length ||
              !scope ||
              (item.externalSessionId &&
                item.externalSessionId !== row.externalSessionId)
            ) {
              failed.push({ source, locator, reason: "invalid_session" })
              continue
            }
            const { externalSessionId, title, messages } = row
            const key = JSON.stringify([
              workspaceId,
              `${source}:${externalSessionId}`,
            ])
            if (ledger[key]) {
              skipped++
              continue
            }
            const { channelId, threadId, importedMessages, alreadyImported } =
              (await ctx.rpc.dispatch("thread.importTranscript", {
                workspaceId,
                providerId: source === "claude" ? "claude-code" : source,
                title,
                repoPath: row.cwd,
                worktreeId: scope.worktreeId,
                externalSessionId,
                messages,
              })) as Link & {
                importedMessages: number
                alreadyImported?: boolean
              }
            ledger[key] = { workspaceId, channelId, threadId }
            saveLedger(ctx, {
              ...readLedger(ctx),
              [key]: ledger[key],
            })
            if (alreadyImported) {
              skipped++
              continue
            }
            imported.push({
              source,
              externalSessionId,
              title,
              channelId,
              threadId,
              importedMessages,
            })
          } catch {
            failed.push({ source, locator, reason: "import_failed" })
          }
        }
        return { imported, skipped, failed }
      } finally {
        importing = false
      }
    },
  })
})
