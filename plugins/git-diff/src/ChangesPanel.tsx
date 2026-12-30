import { Button } from "@heph/ui"
import { ChevronDown, ChevronRight, Minus, Plus, Undo2 } from "lucide-react"
import { memo, useState } from "react"
import { ChangedFilesTree } from "./ChangedFilesTree.js"
import { DiscardDialog } from "./DiscardDialog.js"
import { labels } from "./diff-labels.js"
import type { OverviewProps } from "./GitOverview.js"
import type { DiscardReview } from "./git-actions.js"

type Group = "staged" | "unstaged" | "untracked"

export const ChangesPanel = memo(function ChangesPanel({
  zh,
  ctx,
  scope,
  status,
  onOpen,
  onRefresh,
  disabled,
  setMutating,
}: Pick<OverviewProps, "ctx" | "scope" | "status" | "onOpen" | "onRefresh"> & {
  zh: boolean
  disabled: boolean
  setMutating: (busy: boolean) => void
}) {
  const t = labels[zh ? "zh-CN" : "en"]
  const [discard, setDiscard] = useState<DiscardReview | null>(null)
  const [collapsed, setCollapsed] = useState<Partial<Record<Group, boolean>>>(
    {},
  )

  const renames = new Map(
    status.entries
      ?.filter((entry) => entry.status[0] === "R")
      .map((entry) => [entry.path, entry.originalPath]),
  )

  // Pin the version at confirmation time without materializing every patch
  // and image in the repository on each status notification.
  async function prepareDiscard(path: string, kind: Group) {
    if (disabled || kind === "staged") return
    setMutating(true)
    try {
      const { discardReviews } = await ctx.rpc.call<{
        discardReviews: DiscardReview[]
      }>("worktree.diff", { ...scope, kind, path })
      const review = discardReviews.find((file) => file.path === path)
      if (!review) throw new Error(t.diffUnavailable)
      setDiscard(review)
    } catch (error) {
      ctx.toast.show({
        title: t.discard,
        description: String(error),
        tone: "fail",
      })
      onRefresh()
    } finally {
      setMutating(false)
    }
  }

  async function mutate(
    method: "stage" | "unstage" | "discard",
    selection: { paths: string[] } | { files: DiscardReview[] },
  ) {
    if (disabled) return
    setMutating(true)
    setDiscard(null)
    try {
      const result = await ctx.rpc.call<{ ok: boolean; code?: string }>(
        `worktree.${method}`,
        { ...scope, ...selection },
      )
      if (!result.ok) {
        if (result.code === "STALE_REVIEW") throw new Error(t.staleDiscard)
        throw new Error(zh ? "Git 操作失败" : "Git action failed")
      }
    } catch (error) {
      ctx.toast.show({
        title: zh ? "Git 操作失败" : "Git action failed",
        description: error instanceof Error ? error.message : String(error),
        tone: "fail",
      })
    } finally {
      onRefresh()
      setMutating(false)
    }
  }

  function group(kind: Group, label: string) {
    const files =
      kind === "untracked"
        ? status.untracked.map((path) => ({ path, status: "U" }))
        : status[kind]
    if (!files.length) return null
    const staged = kind === "staged"
    const Icon = staged ? Minus : Plus
    const expanded = !collapsed[kind]
    const Toggle = expanded ? ChevronDown : ChevronRight
    function stageButton(path?: string) {
      const title = path
        ? `${staged ? (zh ? "取消暂存" : "Unstage") : zh ? "暂存" : "Stage"} ${path}`
        : staged
          ? zh
            ? "全部取消暂存"
            : "Unstage all"
          : zh
            ? "暂存全部已跟踪更改"
            : "Stage all tracked changes"
      return (
        <Button
          size="icon-sm"
          variant="ghost"
          aria-label={title}
          title={title}
          disabled={disabled}
          onClick={() => {
            // Always send an explicit selection. An empty selection stages the whole tree.
            const paths = path ? [path] : files.map((file) => file.path)
            if (staged)
              for (const name of [...paths]) {
                const original = renames.get(name)
                if (original) paths.push(original)
              }
            if (paths.length)
              void mutate(staged ? "unstage" : "stage", { paths })
          }}
        >
          <Icon size={14} />
        </Button>
      )
    }
    return (
      <section className="hgd-change-group" key={kind}>
        <div className="hgd-group-head">
          <button
            type="button"
            aria-expanded={expanded}
            onClick={() => setCollapsed({ ...collapsed, [kind]: expanded })}
          >
            <Toggle size={13} />
            {label} ({files.length})
          </button>
          {kind !== "untracked" && stageButton()}
        </div>
        {expanded && (
          <ChangedFilesTree
            label={label}
            files={files}
            onJump={(index) => onOpen(files[index].path, kind)}
            actions={(path) => {
              return (
                <>
                  {!staged && (
                    <Button
                      size="icon-sm"
                      variant="ghost"
                      aria-label={`${t.discard} ${path}`}
                      title={t.discard}
                      disabled={disabled}
                      onClick={() => void prepareDiscard(path, kind)}
                    >
                      <Undo2 size={13} />
                    </Button>
                  )}
                  {stageButton(path)}
                </>
              )
            }}
          />
        )}
      </section>
    )
  }

  if (
    !(status.staged.length || status.unstaged.length || status.untracked.length)
  )
    return <p className="hgd-clean">{t.cleanWorkingTree}</p>

  return (
    <>
      {group("staged", zh ? "已暂存" : "Staged")}
      {group("unstaged", zh ? "更改" : "Changes")}
      {group("untracked", zh ? "未跟踪" : "Untracked")}
      <DiscardDialog
        t={t}
        review={discard}
        disabled={disabled}
        onClose={() => setDiscard(null)}
        onConfirm={(file) => void mutate("discard", { files: [file] })}
      />
    </>
  )
})
