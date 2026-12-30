import type { HephClientContext } from "@heph/plugin-sdk/client"
import type { GitSyncCode } from "@heph/plugin-sdk/host"
import {
  Button,
  Dialog,
  DropdownMenu,
  formatErrorMessage,
  Select,
} from "@heph/ui"
import { Ellipsis, LoaderCircle } from "lucide-react"
import { useRef, useState } from "react"
import { useCommitDraft } from "./useCommitDraft.js"
import type { GitScope, GitStatus } from "./useGitSnapshot.js"
import "./commit.css"

interface Branch {
  name: string
  sha: string
}
interface Choice {
  value: string
  label: string
  sourceSha: string
}
interface Props {
  ctx: HephClientContext
  scope: GitScope
  status: GitStatus
  disabled?: boolean
  onRefresh: () => void
}

const syncErrors: Record<GitSyncCode, [string, string]> = {
  ACCOUNT_AMBIGUOUS: ["Select a Git account.", "请选择 Git 账户。"],
  ACCOUNT_MISSING: ["Connect a Git account.", "请连接 Git 账户。"],
  AUTH_INVALID: ["Reconnect your Git account.", "请重新连接 Git 账户。"],
  SECRET_UNAVAILABLE: [
    "Check access to your Git credentials.",
    "请检查 Git 凭据的访问权限。",
  ],
  NON_FAST_FORWARD: [
    "Fetch and review diverging branches.",
    "请抓取并检查分叉的分支。",
  ],
  INVALID_REMOTE: ["Check the Git remote address.", "请检查 Git 远端地址。"],
  UNKNOWN_REMOTE: ["Configure a Git remote.", "请配置 Git 远端。"],
  REMOTE_REWRITTEN: [
    "Review Git URL rewrite rules.",
    "请检查 Git 地址重写规则。",
  ],
  TIMEOUT: [
    "Timed out. Check remote state before retrying.",
    "操作超时，请核实远端状态后再重试。",
  ],
  CANCELLED: ["Git operation cancelled.", "Git 操作已取消。"],
  GIT_FAILED: ["Git operation failed.", "Git 操作失败。"],
  STALE_REVIEW: [
    "Changes detected. Review the refreshed snapshot.",
    "内容已变化，请重新检查",
  ],
}

export function useGitActions({
  ctx,
  scope,
  status,
  onRefresh,
  disabled: pending,
}: Props) {
  const zh = ctx.workbench.getSnapshot().locale === "zh-CN"
  const [error, setError] = useState("")
  const [retryBranch, setRetryBranch] = useState<string>()
  const [busy, setBusy] = useState(false)
  const running = useRef(false)
  const mode = status.staged.length ? "staged" : "tracked"
  const count =
    mode === "staged" ? status.staged.length : status.unstaged.length
  const draft = useCommitDraft(ctx, scope, mode, status.snapshotFingerprint)
  const blocked = status.activeWriter
    ? zh
      ? "Agent 正在写入，请等待本轮结束"
      : "Wait for the active writer turn to finish"
    : status.conflicts?.length
      ? zh
        ? "请先解决合并冲突"
        : "Resolve merge conflicts first"
      : !count
        ? zh
          ? "点击 + 暂存未跟踪文件"
          : "Click + to stage untracked files first"
        : ""
  const disabled =
    !!pending || busy || !!status.activeWriter || draft.started !== undefined
  const canCommit = !disabled && !blocked && !!draft.message.trim()
  async function run(action: () => Promise<unknown>) {
    if (disabled || running.current) return
    running.current = true
    setBusy(true)
    setRetryBranch(undefined)
    setError("")
    try {
      await action()
    } catch (error) {
      setError(formatErrorMessage(error))
    } finally {
      running.current = false
      setBusy(false)
      onRefresh()
    }
  }

  async function invoke(method: string, options: object = {}) {
    const result = await ctx.rpc.call<{
      ok: boolean
      sha?: string
      code?: string
      error?: string
    }>(`worktree.${method}`, { ...scope, ...options })
    if (!result.ok) {
      if (result.code && Object.hasOwn(syncErrors, result.code))
        throw Object.assign(
          new Error(syncErrors[result.code as GitSyncCode][zh ? 1 : 0]),
          { code: result.code },
        )
      throw new Error(result.error ?? result.code ?? method)
    }
    return result
  }

  async function push(head = status.headSha ?? undefined) {
    try {
      await invoke("push", {
        branch: status.branch,
        expectedBranch: status.branch,
        expectedHead: head,
      })
    } catch (error) {
      setRetryBranch(status.branch)
      throw error
    }
  }

  function commit(andPush = false) {
    if (!canCommit) return
    void run(async () => {
      const result = await invoke("commit", {
        mode,
        message: draft.message.trim(),
        expectedSnapshot: status.snapshotFingerprint,
      })
      draft.edit("")
      if (andPush) await push(result.sha)
    })
  }

  return {
    ctx,
    scope,
    status,
    zh,
    mode,
    count,
    draft,
    busy,
    disabled,
    blocked,
    canCommit,
    commit,
    run,
    invoke,
    push,
    error,
    retry: !!retryBranch && retryBranch === status.branch,
  }
}

export type GitActions = ReturnType<typeof useGitActions>

export function GitActionFeedback({ actions }: { actions: GitActions }) {
  const { error, retry, run, push, zh, disabled } = actions
  if (!error && !retry) return null
  return (
    <div role="alert" className="hgd-action-error">
      <span>{error || (zh ? "推送失败" : "Push failed")}</span>
      {retry && (
        <Button size="sm" disabled={disabled} onClick={() => void run(push)}>
          {zh ? "重试推送" : "Retry Push"}
        </Button>
      )}
    </div>
  )
}

export function GitActionsMenu({ actions }: { actions: GitActions }) {
  const {
    ctx,
    scope,
    status,
    zh,
    canCommit,
    commit,
    busy,
    disabled,
    run,
    invoke,
    push,
  } = actions
  const [choices, setChoices] = useState<Choice[]>([])
  const [selected, setSelected] = useState("")
  const [target, setTarget] = useState<{ branch: string; targetSha: string }>()
  const source = choices.find((choice) => choice.value === selected)
  const noMerge =
    status.dirty || status.unborn || status.detached || !scope.workspaceId

  async function prepareMerge(preferred?: string) {
    const { workspaceId, threadId } = scope
    const { local, remote, current } = await ctx.rpc.call<{
      current: string | null
      local: Branch[]
      remote: Branch[]
    }>("worktree.branches", { workspaceId, threadId })
    const destination = local.find((b) => b.name === current)
    if (!destination) throw new Error(syncErrors.STALE_REVIEW[zh ? 1 : 0])
    const choices = [
      ...local
        .filter((b) => b.name !== destination.name)
        .map((b) => ({
          value: `refs/heads/${b.name}`,
          label: b.name,
          sourceSha: b.sha,
        })),
      ...remote.map((b) => ({
        value: `refs/remotes/${b.name}`,
        label: b.name,
        sourceSha: b.sha,
      })),
    ]
    if (!choices.length)
      throw new Error(
        zh ? "没有可合并的分支" : "No branches available to merge",
      )
    setChoices(choices)
    setSelected(
      choices.find((choice) => choice.value === preferred)?.value ??
        choices[0].value,
    )
    setTarget({ branch: destination.name, targetSha: destination.sha })
  }

  async function applyStash() {
    const [latest] = await ctx.rpc.call<{ stashOid: string }[]>(
      "worktree.stashList",
      scope,
    )
    if (!latest)
      throw new Error(zh ? "没有可应用的贮藏" : "No stashes available")
    await invoke("unstash", { mode: "apply", stashOid: latest.stashOid })
  }

  return (
    <>
      <DropdownMenu
        ariaLabel={zh ? "Git 操作" : "Git actions"}
        align="right"
        triggerClassName="hgd-action-trigger"
        trigger={
          busy ? (
            <LoaderCircle className="hgd-spin" size={15} />
          ) : (
            <Ellipsis size={16} />
          )
        }
        items={[
          {
            id: "commitPush",
            label: zh ? "提交并推送" : "Commit & Push",
            disabled: !canCommit || status.detached,
            onSelect: () => commit(true),
          },
          {
            id: "pull",
            label: zh ? "拉取（仅快进）" : "Pull (ff-only)",
            disabled: disabled || status.detached,
            separatorBefore: true,
            onSelect: () =>
              void run(() =>
                invoke("pull", {
                  strategy: "ff-only",
                  expectedBranch: status.branch,
                  expectedHead: status.headSha ?? undefined,
                }),
              ),
          },
          {
            id: "push",
            label: zh ? "推送" : "Push",
            disabled: disabled || status.detached || status.unborn,
            onSelect: () => void run(push),
          },
          {
            id: "fetch",
            label: zh ? "获取" : "Fetch",
            disabled,
            onSelect: () => void run(() => invoke("fetch")),
          },
          {
            id: "stash",
            label: zh ? "贮藏" : "Stash",
            separatorBefore: true,
            disabled: disabled || !actions.count || status.unborn,
            onSelect: () => void run(() => invoke("stash")),
          },
          {
            id: "unstash",
            label: zh ? "应用最近的贮藏" : "Unstash (Apply)",
            disabled,
            onSelect: () => void run(applyStash),
          },
          {
            id: "merge",
            label: zh ? "合并" : "Merge",
            disabled: disabled || noMerge,
            onSelect: () => void run(prepareMerge),
          },
        ]}
      />
      {source && target && (
        <Dialog
          open
          size="sm"
          title={zh ? `合并到 ${target.branch}` : `Merge into ${target.branch}`}
          closeLabel={zh ? "关闭" : "Close"}
          onClose={() => setChoices([])}
          footer={
            <>
              <Button onClick={() => setChoices([])}>
                {zh ? "取消" : "Cancel"}
              </Button>
              <Button
                variant="ink"
                disabled={
                  disabled || noMerge || status.branch !== target.branch
                }
                onClick={() => {
                  setChoices([])
                  void run(async () => {
                    try {
                      await invoke("mergeBranch", {
                        sourceRef: source.value,
                        expectedSourceSha: source.sourceSha,
                        expectedTargetBranch: target.branch,
                        expectedTargetSha: target.targetSha,
                        strategy: "merge",
                      })
                    } catch (error) {
                      if (
                        error instanceof Error &&
                        "code" in error &&
                        error.code === "STALE_REVIEW"
                      )
                        await prepareMerge(source.value)
                      throw error
                    }
                  })
                }}
              >
                {zh ? "确认合并" : "Confirm merge"}
              </Button>
            </>
          }
        >
          <Select
            ariaLabel={zh ? "来源分支" : "Source branch"}
            value={selected}
            options={choices}
            onChange={setSelected}
          />
          <code className="hgd-muted">
            {source.sourceSha.slice(0, 8)} → {target.targetSha.slice(0, 8)}
          </code>
          {actions.error && (
            <div role="alert" className="hgd-action-error">
              {actions.error}
            </div>
          )}
        </Dialog>
      )}
    </>
  )
}
