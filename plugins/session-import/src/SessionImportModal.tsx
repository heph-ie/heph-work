import type { HephClientContext } from "@heph/plugin-sdk/client"
import { Button, Dialog, isImeCompositionKey } from "@heph/ui"
import { useEffect, useState, useSyncExternalStore } from "react"

import type { ImportResult, SessionSource } from "./types.js"

function errorCopy(
  error: unknown,
  fallback: "scan_failed" | "import_failed",
  zh: boolean,
) {
  const code =
    typeof error === "object" && error && "code" in error
      ? error.code
      : undefined
  const message = String(error)
  const copy = {
    import_in_progress: zh
      ? "正在导入会话，请稍后重试。"
      : "An import is already in progress. Try again shortly.",
    scan_failed: zh
      ? "扫描会话失败，请重试。"
      : "Couldn’t scan sessions. Try again.",
    import_failed: zh
      ? "导入会话失败，请重试。"
      : "Couldn’t import sessions. Try again.",
  }
  for (const key of Object.keys(copy) as (keyof typeof copy)[]) {
    if (code === key || message.includes(key)) return copy[key]
  }
  return copy[fallback]
}

const sources = {
  claude: "Claude Code",
  codex: "Codex",
  opencode: "OpenCode",
  antigravity: "Antigravity",
} satisfies Record<SessionSource, string>
interface Session {
  id: string
  source: SessionSource
  locator: string
  externalSessionId: string
  title: string
  cwd: string
  isWorktree: boolean
  messageCount: number
  updatedAt: string
  status: "new" | "imported"
}
interface Project {
  workspaceName: string
  rootPath: string
  sessions: Session[]
}

type Stage =
  | { phase: "scanning" | "selecting" | "importing" }
  | {
      phase:
        | "imported"
        | "partial"
        | "refreshing"
        | "complete"
        | "refresh_failed"
      result: ImportResult
    }

export function SessionImportModal({
  ctx,
  workspaceId,
  close,
}: {
  ctx: HephClientContext
  workspaceId: string
  close: () => void
}) {
  const locale = useSyncExternalStore(
    ctx.workbench.subscribe,
    () => ctx.workbench.getSnapshot().locale,
  )
  const zh = locale === "zh-CN"
  const [project, setProject] = useState<Project>()
  const [error, setError] = useState<{
    reason: unknown
    fallback: "scan_failed" | "import_failed"
  }>()
  const [stage, setStage] = useState<Stage>({ phase: "scanning" })
  const failedCount = "result" in stage ? stage.result.failed.length : 0
  const busy = ["importing", "imported", "partial", "refreshing"].includes(
    stage.phase,
  )
  const locked = busy || stage.phase === "refresh_failed"
  const [source, setSource] = useState("all")
  const [query, setQuery] = useState("")
  const [onlyNew, setOnlyNew] = useState(false)
  const [selected, setSelected] = useState<string[]>([])
  useEffect(() => {
    let current = true
    ctx.rpc.call<Project>("sessionImport.scanProject", { workspaceId }).then(
      (result) => {
        if (current) {
          setProject(result)
          setStage({ phase: "selecting" })
        }
      },
      (reason) => {
        if (current) setError({ reason, fallback: "scan_failed" })
      },
    )
    return () => {
      current = false
    }
  }, [ctx, workspaceId])

  async function importSessions(rows: Session[]) {
    setStage({ phase: "importing" })
    setError(undefined)
    let result: ImportResult
    try {
      const items = rows.map(({ source, locator, externalSessionId }) => ({
        source,
        locator,
        externalSessionId,
      }))
      result = await ctx.rpc.call<ImportResult>(
        "sessionImport.importSelected",
        { workspaceId, items },
      )
    } catch (reason) {
      setError({ reason, fallback: "import_failed" })
      setStage({ phase: "selecting" })
      return
    }
    setStage({ phase: result.failed.length ? "partial" : "imported", result })
    const completed = new Set(
      rows
        .filter(
          (row) =>
            !result.failed.some(
              (item) =>
                item.source === row.source && item.locator === row.locator,
            ),
        )
        .map((row) => row.id),
    )
    setSelected((ids) => ids.filter((id) => !completed.has(id)))
    setProject(
      (current) =>
        current && {
          ...current,
          sessions: current.sessions.map((row) =>
            completed.has(row.id) ? { ...row, status: "imported" } : row,
          ),
        },
    )
    await refresh(result)
  }

  async function refresh(result: ImportResult) {
    setStage({ phase: "refreshing", result })
    const { imported, failed } = result
    const first = imported[0]
    try {
      if (first) await ctx.actions.invoke("workbench.hydrate")
      if (failed.length || !first) {
        setProject(
          await ctx.rpc.call<Project>("sessionImport.scanProject", {
            workspaceId,
          }),
        )
      }
    } catch {
      setStage({ phase: "refresh_failed", result })
      return
    }
    setStage({ phase: "complete", result })
    if (failed.length) return
    ctx.toast.show({
      tone: first ? "done" : "info",
      title: zh
        ? `已导入 ${imported.length} 个会话`
        : `Imported ${imported.length} session${imported.length === 1 ? "" : "s"}`,
    })
    if (first) {
      close()
      ctx.nav.openThread(first.channelId, first.threadId)
    }
  }

  const needle = query.trim().toLowerCase()
  const rows = project?.sessions.filter(
    (row) =>
      (source === "all" || row.source === source) &&
      (!onlyNew || row.status === "new") &&
      [row.title, row.cwd, row.externalSessionId].some((value) =>
        value.toLowerCase().includes(needle),
      ),
  )
  const batch =
    project?.sessions.filter((row) => selected.includes(row.id)) ?? []
  const search = zh ? "搜索会话" : "Search sessions"
  const dates = new Intl.DateTimeFormat(locale, {
    dateStyle: "medium",
    timeStyle: "short",
  })
  return (
    <Dialog
      open
      size={560}
      onClose={() => {
        if (!busy) close()
      }}
      closeLabel={zh ? "关闭" : "Close"}
      title={zh ? "导入本地会话" : "Import local sessions"}
      description={
        project && (
          <div className="session-import-project">
            {project.workspaceName}
            <div title={project.rootPath}>{project.rootPath}</div>
          </div>
        )
      }
      footer={
        stage.phase !== "refresh_failed" &&
        batch.length > 0 && (
          <Button
            variant="ink"
            loading={busy}
            data-testid="session-import-batch"
            onClick={() => importSessions(batch)}
          >
            {zh ? "导入所选" : "Import selected"} ({batch.length})
          </Button>
        )
      }
    >
      <div
        className="session-import"
        data-testid="session-import-modal"
        data-phase={stage.phase}
        aria-busy={busy || (!project && !error)}
      >
        <div className="session-import-filters">
          {Object.entries({ all: zh ? "全部" : "All", ...sources }).map(
            ([id, name]) => (
              <button
                type="button"
                key={id}
                aria-pressed={source === id}
                onClick={() => setSource(id)}
              >
                {name}
              </button>
            ),
          )}
        </div>
        <div className="session-import-search">
          <input
            type="search"
            aria-label={search}
            placeholder={search}
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            onKeyDown={(e) => {
              if (isImeCompositionKey(e)) e.stopPropagation()
            }}
          />
          <label>
            <input
              type="checkbox"
              checked={onlyNew}
              onChange={(e) => setOnlyNew(e.target.checked)}
            />
            {zh ? "仅看未导入" : "Only new"}
          </label>
        </div>
        {(error || failedCount > 0 || stage.phase === "refresh_failed") && (
          <div role="alert">
            {failedCount > 0 &&
              (zh
                ? `有 ${failedCount} 个会话导入失败。`
                : `Failed to import ${failedCount} session${failedCount === 1 ? "" : "s"}.`)}
            {stage.phase === "refresh_failed" && (
              <>
                {zh
                  ? `已导入 ${stage.result.imported.length} 个会话，刷新失败。`
                  : `Imported ${stage.result.imported.length}. Couldn’t refresh sessions.`}
                <Button size="sm" onClick={() => refresh(stage.result)}>
                  {zh ? "刷新" : "Refresh"}
                </Button>
              </>
            )}
            {error && errorCopy(error.reason, error.fallback, zh)}
          </div>
        )}
        {!project && !error && <p>{zh ? "正在扫描…" : "Scanning…"}</p>}
        {rows?.length === 0 && (
          <p>{zh ? "没有匹配的会话" : "No matching sessions"}</p>
        )}
        {rows?.map((row) => (
          <div key={row.id} className="session-import-row">
            {row.status === "new" && (
              <input
                type="checkbox"
                aria-label={row.title}
                disabled={locked}
                checked={selected.includes(row.id)}
                onChange={() =>
                  setSelected((ids) =>
                    ids.includes(row.id)
                      ? ids.filter((id) => id !== row.id)
                      : [...ids, row.id],
                  )
                }
              />
            )}
            <div className="session-import-summary">
              <div title={row.title}>{row.title}</div>
              <div className="session-import-meta">
                <span>{sources[row.source]}</span>
                {row.isWorktree && (
                  <span title={row.cwd}>{zh ? "工作树" : "Worktree"}</span>
                )}
                {zh
                  ? `${row.messageCount} 条消息`
                  : `${row.messageCount} message${row.messageCount === 1 ? "" : "s"}`}
                <time dateTime={row.updatedAt}>
                  {dates.format(new Date(row.updatedAt))}
                </time>
              </div>
            </div>
            {row.status === "imported" ? (
              <span className="session-import-status">
                {zh ? "已导入" : "Imported"}
              </span>
            ) : (
              <Button
                data-testid="session-import-action"
                size="sm"
                disabled={locked}
                onClick={() => importSessions([row])}
              >
                {zh ? "导入" : "Import"}
              </Button>
            )}
          </div>
        ))}
      </div>
    </Dialog>
  )
}
