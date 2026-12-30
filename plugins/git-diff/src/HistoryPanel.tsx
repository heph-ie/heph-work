import type { HephClientContext } from "@heph/plugin-sdk/client"
import { Input, Select, useAsyncResource } from "@heph/ui"
import { ChevronDown, ChevronRight } from "lucide-react"
import { useEffect, useRef, useState, useSyncExternalStore } from "react"
import { CommitDetails } from "./CommitDetails.js"
import type { getGitHistory } from "./git-history.js"
import type { GitScope } from "./useGitSnapshot.js"
import "./history.css"

type Page = Awaited<ReturnType<typeof getGitHistory>>
type Branches = Record<"local" | "remote", { name: string }[]>
interface HistoryProps {
  ctx: HephClientContext
  scope: GitScope
  onOpen: (path: string, sha: string) => void
  refreshKey: number
}

export function HistoryPanel(props: HistoryProps) {
  return <History key={props.scope.worktreePath} {...props} />
}

function History({ ctx, scope, onOpen, refreshKey }: HistoryProps) {
  const { workspaceId, threadId } = scope
  const { locale } = useSyncExternalStore(
    ctx.workbench.subscribe,
    ctx.workbench.getSnapshot,
  )
  const zh = locale === "zh-CN"
  const [ref, setRef] = useState("HEAD")
  const [author, setAuthor] = useState("")
  const [search, setSearch] = useState("")
  const [filters, setFilters] = useState<{ author?: string; search?: string }>(
    {},
  )
  const branches = useAsyncResource(
    () =>
      ctx.rpc.call<Branches>("worktree.branches", { workspaceId, threadId }),
    {
      key: JSON.stringify([workspaceId, threadId, scope.worktreePath]),
      enabled: Boolean(workspaceId),
    },
  )
  useEffect(() => {
    const timer = setTimeout(
      () =>
        setFilters({
          author: author.trim() || undefined,
          search: search.trim() || undefined,
        }),
      250,
    )
    return () => clearTimeout(timer)
  }, [author, search])
  const query = { ...scope, ref, ...filters }
  const first = useAsyncResource(
    () => ctx.rpc.call<Page>("worktree.log", query),
    { key: JSON.stringify(query) },
  )
  // A watcher or fallback poll can fire while browsing older pages. Keep the
  // expanded row, scroll position and pagination if the pinned tip is unchanged.
  const previousRefresh = useRef(refreshKey)
  useEffect(() => {
    if (previousRefresh.current === refreshKey) return
    previousRefresh.current = refreshKey
    void branches.refresh()
    void first.refresh()
  }, [refreshKey, first.refresh, branches.refresh])
  const options = [{ value: "HEAD", label: zh ? "当前分支" : "Current branch" }]
  for (const branch of branches.data?.local ?? [])
    options.push({ value: `refs/heads/${branch.name}`, label: branch.name })
  for (const branch of branches.data?.remote ?? [])
    options.push({ value: `refs/remotes/${branch.name}`, label: branch.name })
  const authorLabel = zh ? "作者" : "Author"
  const searchLabel = zh ? "搜索提交信息" : "Search messages"
  return (
    <section className="hgd-history">
      <div className="hgd-filters">
        <Select
          ariaLabel={zh ? "分支" : "Branch"}
          className="min-w-0"
          value={ref}
          disabled={options.length === 1 && ref === "HEAD"}
          size="sm"
          options={options}
          onChange={setRef}
        />
        <Input
          size="sm"
          aria-label={authorLabel}
          placeholder={authorLabel}
          value={author}
          onChange={(e) => setAuthor(e.target.value)}
        />
        <Input
          size="sm"
          aria-label={searchLabel}
          placeholder={searchLabel}
          type="search"
          value={search}
          onChange={(e) => setSearch(e.target.value)}
        />
      </div>
      {first.data && first.status !== "failed" ? (
        <Timeline
          key={JSON.stringify([query, first.data.pinnedSha])}
          first={first.data}
          ctx={ctx}
          scope={scope}
          query={query}
          onOpen={onOpen}
          locale={locale}
        />
      ) : first.status === "failed" ? (
        <button type="button" onClick={first.refresh}>
          {zh ? "历史记录加载失败，重试" : "Could not load history. Retry"}
        </button>
      ) : (
        <span className="hgd-muted">{zh ? "加载中…" : "Loading…"}</span>
      )}
    </section>
  )
}

function Timeline({
  first,
  ctx,
  scope,
  query,
  onOpen,
  locale,
}: Omit<HistoryProps, "refreshKey"> & {
  first: Page
  query: GitScope & { ref: string }
  locale: "en" | "zh-CN"
}) {
  const zh = locale === "zh-CN"
  const [expanded, setExpanded] = useState<string>()
  const [previous, setPrevious] = useState<Page["commits"]>([])
  const [cursor, setCursor] = useState<string>()
  const result = useAsyncResource(
    () => ctx.rpc.call<Page>("worktree.log", { ...query, cursor }),
    { key: cursor, enabled: Boolean(cursor) },
  )
  const page = cursor ? result.data : first
  const loading = result.status === "loading"
  const commits = [...previous, ...(page?.commits ?? [])]
  const date = new Intl.DateTimeFormat(locale, { dateStyle: "medium" })
  return (
    <div className="hgd-timeline" aria-busy={loading}>
      {commits.map(({ sha, subject, authorName, authorEmail, authoredAt }) => {
        const open = sha === expanded
        return (
          <article key={sha}>
            <button
              className="hgd-history-commit"
              type="button"
              aria-expanded={open}
              onClick={() => setExpanded(open ? undefined : sha)}
            >
              <span className="hgd-truncate" title={subject}>
                {subject || sha.slice(0, 7)}
              </span>
              {open ? <ChevronDown size={14} /> : <ChevronRight size={14} />}
              <span className="hgd-truncate hgd-muted" title={authorEmail}>
                {authorName} ·{" "}
                <time dateTime={authoredAt}>
                  {Number.isFinite(Date.parse(authoredAt))
                    ? date.format(new Date(authoredAt))
                    : authoredAt}
                </time>
              </span>
              <code className="hgd-muted">{sha.slice(0, 7)}</code>
            </button>
            {open && (
              <CommitDetails
                ctx={ctx}
                scope={scope}
                sha={sha}
                onOpen={onOpen}
                zh={zh}
              />
            )}
          </article>
        )
      })}
      {result.status === "failed" ? (
        <button type="button" onClick={result.refresh}>
          {zh ? "历史记录加载失败，重试" : "Could not load history. Retry"}
        </button>
      ) : loading ? (
        <span className="hgd-muted">{zh ? "加载中…" : "Loading…"}</span>
      ) : page?.nextCursor ? (
        <button
          type="button"
          onClick={() => {
            setPrevious(commits)
            setCursor(page.nextCursor ?? undefined)
          }}
        >
          {zh ? "加载更多" : "Load more"}
        </button>
      ) : !commits.length ? (
        <span className="hgd-muted">
          {zh ? "暂无提交" : "No commits found"}
        </span>
      ) : null}
    </div>
  )
}
