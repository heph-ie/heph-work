import type { HephClientContext } from "@heph/plugin-sdk/client"
import { Button } from "@heph/ui"
import { Eraser, MessageSquarePlus } from "lucide-react"
import { useState } from "react"
import {
  type Annotation,
  type AnnotationsStore,
  formatReviewBatch,
} from "./annotations-store.js"
import type { DiffLabels } from "./diff-labels.js"

export function ReviewActions({
  ctx,
  store,
  notes,
  t,
  single,
}: {
  ctx: HephClientContext
  store: AnnotationsStore
  notes: readonly Annotation[]
  t: DiffLabels
  single: boolean
}) {
  const { toast } = ctx
  const { activeWorkspaceId, activeThreadId } = ctx.workbench.getSnapshot()
  const batch = notes.filter((a) => a.status !== "resolved")
  const hasResolved = batch.length < notes.length
  const clearLabel = hasResolved ? t.clearResolved : t.clearAll
  const [sending, setSending] = useState(false)
  async function deliver(submit: boolean) {
    const text = formatReviewBatch(batch)
    if (!text || sending) return
    setSending(true)
    try {
      const action = "composer.attachContext"
      const available =
        ctx.actions.hasAction?.(action) ?? ctx.hasAction?.(action)
      const target =
        activeWorkspaceId && activeThreadId
          ? { workspaceId: activeWorkspaceId, threadId: activeThreadId }
          : undefined
      const result =
        available === false
          ? undefined
          : await ctx.actions.invoke<{
              attached: boolean
              submitted?: boolean
            }>(action, {
              target,
              title: t.review,
              kind: "generic",
              text,
              submit,
            })
      if (result === undefined) {
        if (
          (ctx.actions.hasAction?.("composer.insertText") ??
            ctx.hasAction?.("composer.insertText")) === false
        )
          throw new Error(t.insert)
        await ctx.actions.invoke("composer.insertText", { text })
        toast.show({ title: t.inserted, tone: "done" })
        return
      }
      if (!result.attached || (submit && result.submitted !== true))
        throw new Error(t.review)
      if (submit)
        store.markSent(
          batch.map((a) => a.id),
          batch,
        )
    } catch (error) {
      toast.show({ title: t.failed, description: String(error), tone: "fail" })
    } finally {
      setSending(false)
    }
  }
  return (
    <>
      {notes.length > 0 && (
        <div className="hgd-note-row">
          {batch.length > 0 && (
            <>
              <Button
                size="sm"
                disabled={sending}
                aria-label={`${t.send} ${batch.length}`}
                onClick={() => void deliver(true)}
              >
                {t.sendToAgent} {batch.length}
              </Button>
              <Button
                size="icon-sm"
                variant="ghost"
                title={t.insert}
                aria-label={t.insert}
                disabled={sending}
                onClick={() => void deliver(false)}
              >
                <MessageSquarePlus size={15} />
              </Button>
            </>
          )}
          {!single && (
            <Button
              size="icon-sm"
              variant="ghost"
              title={clearLabel}
              aria-label={clearLabel}
              disabled={sending}
              onClick={hasResolved ? store.clearResolved : store.clearAll}
            >
              <Eraser size={15} />
            </Button>
          )}
        </div>
      )}
    </>
  )
}
