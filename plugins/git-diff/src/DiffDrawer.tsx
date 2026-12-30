import type { HephClientContext } from "@heph/plugin-sdk/client"
import { Button, InspectorTabs } from "@heph/ui"
import { FileDiff, GitBranch, Layers } from "lucide-react"
import { useMemo, useSyncExternalStore } from "react"
import { DiffDocument } from "./DiffDocument.js"
import { GitOverview } from "./GitOverview.js"
import { useGitDocuments } from "./useGitDocuments.js"
import {
  activeGitPath,
  type GitScope,
  useGitSnapshot,
} from "./useGitSnapshot.js"

export function DiffDrawer({
  ctx,
  worktreePath,
  workspaceId,
  threadId,
  embedded,
  onClose,
}: {
  ctx: HephClientContext
  workspaceId?: string
  threadId?: string
  worktreePath: string
  embedded?: boolean
  onClose?: () => void
}) {
  const { activeWorkspaceId, activeThreadId, activeTurns, locale } =
    useSyncExternalStore(ctx.workbench.subscribe, ctx.workbench.getSnapshot)
  const activeWorktreePath = activeGitPath(ctx)
  const scope = useMemo<GitScope>(
    () => ({
      worktreePath,
      ...(workspaceId
        ? { workspaceId, threadId }
        : activeWorkspaceId && activeWorktreePath === worktreePath
          ? {
              workspaceId: activeWorkspaceId,
              threadId: activeThreadId ?? undefined,
            }
          : {}),
    }),
    [
      workspaceId,
      threadId,
      worktreePath,
      activeWorkspaceId,
      activeThreadId,
      activeWorktreePath,
    ],
  )
  return (
    <section
      data-testid="diff-inspector"
      className={embedded ? "hgd-embedded" : "hgd-sheet"}
    >
      <Inspector
        key={worktreePath}
        ctx={ctx}
        scope={scope}
        turns={activeTurns?.map((turn) => turn.id).join(",") ?? ""}
        zh={locale === "zh-CN"}
        onClose={onClose}
      />
    </section>
  )
}

function Inspector({
  ctx,
  scope,
  turns,
  zh,
  onClose,
}: {
  ctx: HephClientContext
  scope: GitScope
  turns: string
  zh: boolean
  onClose?: () => void
}) {
  const { status, readStatus, error, refresh, refreshKey } = useGitSnapshot(
    ctx,
    scope,
    turns,
  )
  const { tabs, active, select, open, close } = useGitDocuments()
  const review = zh ? "全部审阅" : "Review all"
  const closeLabel = zh ? "关闭" : "Close"
  const kinds = {
    staged: zh ? "已暂存" : "Staged",
    unstaged: zh ? "更改" : "Changes",
    untracked: zh ? "未跟踪" : "Untracked",
    review_all: review,
    commit: zh ? "提交" : "Commit",
  }
  return (
    <>
      <InspectorTabs
        overviewIcon={<GitBranch size={14} />}
        overviewLabel="Git"
        overviewTestId="git-overview"
        itemTestId="git-document"
        closeLabel={closeLabel}
        tabs={tabs.map(({ key, path, kind, sha }) => ({
          key,
          title: path ? `${path} · ${sha ?? kinds[kind]}` : review,
          label: path?.split("/").at(-1) ?? review,
          icon: path ? <FileDiff size={13} /> : <Layers size={13} />,
          suffix: sha ? (
            <code className="hgd-sha">{sha.slice(0, 7)}</code>
          ) : kind === "staged" ? (
            <span>+</span>
          ) : undefined,
        }))}
        selected={active?.key}
        onSelect={select}
        onClose={close}
      >
        {onClose && <Button onClick={onClose}>{closeLabel}</Button>}
      </InspectorTabs>
      <div className="hgd-overview-pane" hidden={!!active}>
        {error && (
          <div className="hgd-error" role="alert">
            {error}
            <Button onClick={refresh}>{zh ? "重试" : "Retry"}</Button>
          </div>
        )}
        {status ? (
          <GitOverview
            ctx={ctx}
            scope={scope}
            status={status}
            onOpen={(path, kind) => open({ kind, path })}
            onReview={() => open({ kind: "review_all" })}
            onHistory={(path, sha) => open({ kind: "commit", path, sha })}
            onRefresh={refresh}
            refreshKey={refreshKey}
          />
        ) : (
          !error && <span role="status">…</span>
        )}
      </div>
      {active && (
        <DiffDocument
          key={active.key}
          embedded
          ctx={ctx}
          worktreePath={scope.worktreePath}
          document={active}
          readStatus={active.kind === "review_all" ? readStatus : undefined}
          refreshKey={active.sha ? 0 : refreshKey}
          onRefresh={refresh}
        />
      )}
    </>
  )
}
