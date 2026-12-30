import type { HephClientContext } from "@heph/plugin-sdk/client"
import { useAsyncResource } from "@heph/ui"
import type { getCommitFiles } from "./git-history.js"
import type { GitScope } from "./useGitSnapshot.js"

interface Props {
  ctx: HephClientContext
  scope: GitScope
  sha: string
  onOpen: (path: string, sha: string) => void
  zh: boolean
}

export function CommitDetails({ ctx, scope, sha, onOpen, zh }: Props) {
  const summary = useAsyncResource(
    () =>
      ctx.rpc.call<Awaited<ReturnType<typeof getCommitFiles>>>(
        "worktree.commitDiff",
        { ...scope, sha, summaryOnly: true },
      ),
    { key: JSON.stringify([scope, sha]) },
  )
  if (summary.status === "failed")
    return (
      <button type="button" onClick={summary.refresh}>
        {zh ? "文件加载失败，重试" : "Could not load files. Retry"}
      </button>
    )
  if (!summary.data)
    return <span className="hgd-muted">{zh ? "加载中…" : "Loading…"}</span>
  const { files } = summary.data
  const added = files.reduce((n, file) => n + file.added, 0)
  const deleted = files.reduce((n, file) => n + file.deleted, 0)
  return (
    <div className="hgd-history-files">
      <div className="hgd-muted">
        <span>
          {zh
            ? `${files.length} 个文件`
            : `${files.length} file${files.length === 1 ? "" : "s"} changed`}
        </span>
        <span className="hgd-added">+{added}</span>
        <span className="hgd-removed">−{deleted}</span>
      </div>
      {files.map((file) => (
        <button
          type="button"
          key={file.path}
          title={file.path}
          onClick={() => onOpen(file.path, sha)}
        >
          <span className="hgd-truncate">{file.path}</span>
          <span className="hgd-added">+{file.added}</span>
          <span className="hgd-removed">−{file.deleted}</span>
        </button>
      ))}
    </div>
  )
}
