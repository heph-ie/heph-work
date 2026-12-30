import type { HephClientContext } from "@heph/plugin-sdk/client"
import { Button, SegmentedControl } from "@heph/ui"
import { ArrowRight, GitBranch, RefreshCw } from "lucide-react"
import { useState } from "react"
import { ChangesPanel } from "./ChangesPanel.js"
import { labels } from "./diff-labels.js"
import {
  GitActionFeedback,
  GitActionsMenu,
  useGitActions,
} from "./GitActionsMenu.js"
import { HistoryPanel } from "./HistoryPanel.js"
import { QuickCommitBar } from "./QuickCommitBar.js"
import type { GitScope, GitStatus } from "./useGitSnapshot.js"
import "./overview.css"

export interface OverviewProps {
  ctx: HephClientContext
  scope: GitScope
  status: GitStatus
  onOpen: (path: string, kind: "staged" | "unstaged" | "untracked") => void
  onHistory: (path: string, sha: string) => void
  onReview: () => void
  onRefresh: () => void
  refreshKey: number
}

export function GitOverview(props: OverviewProps) {
  const { ctx, scope, status, onRefresh, onHistory, refreshKey } = props
  const zh = ctx.workbench.getSnapshot().locale === "zh-CN"
  const [view, setView] = useState<"changes" | "history">("changes")
  const [mutating, setMutating] = useState(false)
  const actions = useGitActions({
    ctx,
    scope,
    status,
    onRefresh,
    disabled: mutating,
  })
  const t = labels[zh ? "zh-CN" : "en"]
  const count =
    status.changedFiles ??
    new Set([
      ...status.staged.map((f) => f.path),
      ...status.unstaged.map((f) => f.path),
      ...status.untracked,
    ]).size
  const tracked = [...status.staged, ...status.unstaged]
  const branch = status.detached ? status.headSha?.slice(0, 8) : status.branch
  return (
    <div className="hgd-overview">
      <header className="hgd-overview-header">
        <SegmentedControl
          ariaLabel="Git"
          value={view}
          onChange={setView}
          options={[
            {
              value: "changes",
              label: `${zh ? "变更" : "Changes"} (${count})`,
            },
            { value: "history", label: zh ? "历史" : "History" },
          ]}
        />
        <div className="hgd-actions">
          <Button
            variant="ghost"
            size="icon-sm"
            aria-label={t.refresh}
            title={t.refresh}
            onClick={onRefresh}
          >
            <RefreshCw size={14} />
          </Button>
          <GitActionsMenu actions={actions} />
        </div>
      </header>
      <div className="hgd-overview-branch">
        <GitBranch size={14} className="hgd-fixed" />
        <span className="hgd-truncate" title={branch}>
          {branch}
        </span>
        {status.upstream && (
          <span className="hgd-muted hgd-fixed" title={status.upstream}>
            ↑{status.ahead} ↓{status.behind}
          </span>
        )}
      </div>
      <GitActionFeedback actions={actions} />
      {view === "history" ? (
        <HistoryPanel
          ctx={ctx}
          scope={scope}
          onOpen={onHistory}
          refreshKey={refreshKey}
        />
      ) : (
        <>
          <div className="hgd-changes-scroll">
            <QuickCommitBar actions={actions} />
            <ChangesPanel
              zh={zh}
              {...props}
              disabled={actions.disabled}
              setMutating={setMutating}
            />
          </div>
          <footer className="hgd-overview-footer">
            {count > 0 && (
              <>
                <span>{t.filesChanged(count)}</span>
                <span className="hgd-added">
                  +{tracked.reduce((n, file) => n + file.added, 0)}
                </span>
                <span className="hgd-removed">
                  −{tracked.reduce((n, file) => n + file.deleted, 0)}
                </span>
              </>
            )}
            <Button
              variant="ghost"
              size="sm"
              data-testid="git-review-all"
              onClick={props.onReview}
            >
              {zh ? "全部审阅" : "Review all"} <ArrowRight size={13} />
            </Button>
          </footer>
        </>
      )}
    </div>
  )
}
