import { Button, isImeCompositionKey } from "@heph/ui"
import { Check, LoaderCircle, Sparkle, X } from "lucide-react"
import { useEffect, useState } from "react"
import type { GitActions } from "./GitActionsMenu.js"

function Elapsed({ started, zh }: { started: number; zh: boolean }) {
  const [seconds, setSeconds] = useState(0)
  useEffect(() => {
    const id = setInterval(
      () => setSeconds(Math.floor((Date.now() - started) / 1000)),
      1000,
    )
    return () => clearInterval(id)
  }, [started])
  return (
    <>
      <LoaderCircle className="hgd-spin" size={13} />
      {seconds}
      {zh ? "秒" : "s"}
    </>
  )
}

export function QuickCommitBar({ actions }: { actions: GitActions }) {
  const {
    zh,
    count,
    mode,
    status,
    draft,
    canCommit,
    disabled,
    blocked,
    busy,
    commit,
    scope,
  } = actions
  if (!count && !status.untracked.length && !status.conflicts?.length)
    return null

  const placeholder = zh ? "提交信息…" : "Commit message…"
  const generate = zh ? "AI 生成提交信息" : "AI Generate Commit Message"
  const label = !count
    ? zh
      ? "提交"
      : "Commit"
    : mode === "staged"
      ? zh
        ? "提交已暂存"
        : "Commit staged"
      : zh
        ? "提交已跟踪"
        : "Commit tracked"
  return (
    <div className="hgd-quick-commit">
      <div className="hgd-draft">
        <textarea
          aria-label={zh ? "提交信息" : "Commit message"}
          placeholder={placeholder}
          rows={2}
          readOnly={busy}
          value={draft.message}
          onChange={(e) => draft.edit(e.currentTarget.value)}
          onKeyDown={(event) => {
            if (
              isImeCompositionKey(event) ||
              event.key !== "Enter" ||
              event.shiftKey
            )
              return
            event.preventDefault()
            if (!event.repeat) commit()
          }}
        />
        <div className="hgd-draft-tools">
          {draft.started === undefined ? (
            <Button
              size="icon-sm"
              variant="ghost"
              aria-label={generate}
              title={generate}
              disabled={disabled || !!blocked || !scope.workspaceId}
              onClick={() => void draft.generate()}
            >
              <Sparkle size={15} />
            </Button>
          ) : (
            <>
              <Elapsed started={draft.started} zh={zh} />
              <Button
                size="icon-sm"
                variant="ghost"
                aria-label={zh ? "取消生成" : "Cancel generation"}
                onClick={draft.cancel}
              >
                <X size={13} />
              </Button>
            </>
          )}
        </div>
      </div>
      <Button
        variant="ink"
        size="sm"
        disabled={!canCommit}
        onClick={() => commit()}
      >
        <Check size={14} />
        {label}
        {count > 0 ? ` (${count})` : ""}
      </Button>
      {blocked && <span className="hgd-muted">{blocked}</span>}
      {draft.error && (
        <span className="hgd-action-error" role="alert">
          {draft.error}
        </span>
      )}
    </div>
  )
}
